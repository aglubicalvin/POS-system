package com.businessstore.pos

import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.math.BigInteger
import java.sql.SQLException
import java.util.Random
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertNotEquals

/**
 * Hire purchase as the owner decided it (migration 0011): interest, the schedule,
 * payments, waiving, late payment, and who may do what. Amounts are in pesewas.
 */
class HirePurchaseRulesTest {

    private lateinit var office: OfficeDb
    private lateinit var admin: UUID
    private lateinit var esi: UUID

    @BeforeEach
    fun reset() {
        office = OfficeDb.empty()
        admin = office.person("Ama Admin", "admin")
        esi = office.customer("EMP-1", "Esi Customer")
        setRate(250)
    }

    // ------------------------------------------------------------------
    // Interest, tax and the schedule
    // ------------------------------------------------------------------

    @Test
    fun `the owner's two examples come out to the pesewa`() {
        // GHS 3,000.00 TV, 12 months, 2.5% a month, no tax, no deposit: 12 x 325.00.
        val plain = contract(office.product(300_000), total = 390_000)
        assertEquals(listOf("300000", "0", "90000", "390000", "0", "390000"), figures(plain))
        assertEquals(List(12) { 32_500L }, schedule(plain))

        // The same with 20% tax and GHS 500.00 down: 11 x 333.33, then 333.37.
        val taxed = contract(office.product(300_000, taxBp = 2_000), deposit = 50_000, total = 450_000)
        assertEquals(listOf("300000", "60000", "90000", "450000", "50000", "400000"), figures(taxed))
        assertEquals(List(11) { 33_333L } + 33_337L, schedule(taxed))
    }

    @Test
    fun `the preview shows what the contract will hold`() {
        val tv = office.product(299_999, taxBp = 1_250)
        val quote = "SELECT public.admin_quote_hire_purchase(?, 2, 12345, 7, public.shop_today())"
        val total = office.value(admin, "SELECT ($quote)->>'total'", tv)!!.toLong()
        val previewed = office.rows(
            admin, "SELECT s->>'due_date', s->>'amount' FROM jsonb_array_elements(($quote)->'schedule') s", tv,
        )
        val id = contract(tv, quantity = 2, deposit = 12_345, months = 7, total = total)
        assertEquals(
            previewed,
            office.rows("SELECT due_date::text, amount FROM hire_purchase_payments WHERE contract_id = ? ORDER BY due_date", id),
        )
        assertEquals(total - 12_345, schedule(id).sum())
    }

    @Test
    fun `thousands of awkward contracts match exact arithmetic, and every schedule adds up`() {
        fun rounded(n: BigInteger) = (n + 5_000.toBigInteger()) / 10_000.toBigInteger() // half away from zero
        val random = Random(20261222)
        val cases = List(10_000) { i ->
            val price = 1L + random.nextInt(if (i % 2 == 0) 999 else 90_000_000)
            val quantity = 1L + random.nextInt(50)
            val (taxBp, rateBp, months) = Triple(random.nextInt(3_001), random.nextInt(10_001), 1 + random.nextInt(60))
            val net = BigInteger.valueOf(price * quantity)
            val tax = rounded(net * taxBp.toBigInteger())
            val interest = rounded(net * rateBp.toBigInteger() * months.toBigInteger())
            val total = net + tax + interest
            val deposit = if (i % 3 == 0) total * random.nextInt(101).toBigInteger() / 100.toBigInteger() else BigInteger.ZERO
            listOf(price, quantity, taxBp, rateBp, months, deposit) to
                listOf(tax, interest, total, total - deposit, total - deposit).map { it.toString() }
        }
        val actual = office.rows(
            """
            SELECT a.tax, a.interest, a.total, a.financed,
                   (SELECT coalesce(sum(s.amount), 0) FROM public.hp_schedule(a.financed, (v->>4)::int, DATE '2027-01-31') s)
              FROM jsonb_array_elements(?::jsonb) WITH ORDINALITY AS c(v, n)
             CROSS JOIN LATERAL public.hp_amounts((v->>0)::bigint, (v->>1)::bigint, (v->>2)::bigint,
                                                  (v->>3)::int, (v->>4)::int, (v->>5)::bigint) a
             ORDER BY c.n
            """.trimIndent(),
            cases.map { it.first }.toString(),
        )
        assertEquals(cases.size, actual.size)
        cases.forEachIndexed { i, (input, expected) -> assertEquals(expected, actual[i], "contract $input") }
    }

    @Test
    fun `interest is rounded once, half away from zero`() {
        fun interest(price: Long, rateBp: Int, months: Int) =
            office.value("SELECT interest FROM public.hp_amounts(?, 1, 0, ?, ?, 0)", price, rateBp, months)
        assertEquals("1", interest(1, 5_000, 1), "half a pesewa goes up")
        assertEquals("0", interest(1, 4_999, 1))
        // Rounded month by month this would be 0 + 0 + 0.
        assertEquals("1", interest(1, 3_333, 3))
    }

    @Test
    fun `due dates are counted from the start, and tiny amounts leave no empty instalment`() {
        fun schedule(financed: Long, months: Int) = office.rows(
            "SELECT installment_no, due_date::text, amount FROM public.hp_schedule(?, ?, DATE '2027-01-31')", financed, months,
        )
        assertEquals(listOf("2027-02-28", "2027-03-31", "2027-04-30", "2027-05-31"), schedule(400, 4).map { it[1] })
        // 5 pesewas over 12 months: one instalment, in the last month.
        assertEquals(listOf(listOf("12", "2028-01-31", "5")), schedule(5, 12))
    }

    @Test
    fun `changing the rate never touches a contract that exists`() {
        val tv = office.product(300_000)
        val before = contract(tv, total = 390_000)
        setRate(300)
        val after = contract(tv, total = 408_000)
        assertEquals(listOf("300000", "0", "90000", "390000", "0", "390000"), figures(before))
        assertEquals(listOf("250", "300"), listOf(before, after).map { saved("monthly_rate_bp", it) })
    }

    @Test
    fun `two admins who set the first rate at one moment are in the log one after the other`() {
        office.run("DELETE FROM hp_settings") // as on the first day
        val kofi = office.person("Kofi Admin", "admin")
        val thread = Executors.newSingleThreadExecutor()
        try {
            val second = office.signedIn(admin) { conn ->
                conn.autoCommit = false
                conn.createStatement().use { it.execute("SELECT public.admin_set_hp_rate(100)") }
                val asked = thread.submit<Any?> { office.rows(kofi, "SELECT public.admin_set_hp_rate(200)") }
                val patience = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
                while (office.value("SELECT count(*) FROM pg_locks WHERE NOT granted") == "0") {
                    check(System.nanoTime() < patience) { "the second admin never waited" }
                    Thread.sleep(20)
                }
                conn.commit()
                conn.autoCommit = true
                asked
            }
            second.get(30, TimeUnit.SECONDS)
        } finally {
            thread.shutdownNow()
        }
        assertEquals(
            listOf(listOf(admin.toString(), null, "100"), listOf(kofi.toString(), "100", "200")),
            office.rows(
                "SELECT actor_id, details->>'from', details->>'to' FROM audit_log WHERE action = 'hp.rate_set' ORDER BY seq",
            ).takeLast(2),
        )
    }

    // ------------------------------------------------------------------
    // Making a contract
    // ------------------------------------------------------------------

    @Test
    fun `a contract is one sale, one schedule, one deposit and one stock movement`() {
        val tv = office.product(300_000, taxBp = 2_000, stock = 5)
        val id = contract(tv, quantity = 2, deposit = 50_000, method = "mobile_money", reference = " MM-77 ", total = 900_000)

        // The sale holds the goods: price and tax. The interest is on the contract only.
        assertEquals(
            listOf("600000", "120000", "720000", "sale", "completed", "office", "EMP-1"),
            office.row(
                "SELECT subtotal, tax_total, total, kind, status, device_id, staff_number FROM sales WHERE sale_id = ?",
                saved("sale_id", id),
            ),
        )
        assertEquals(
            listOf(listOf("mobile_money", "50000", "confirmed", "MM-77", admin.toString())),
            office.rows(
                """
                SELECT p.method, p.amount, p.status, p.provider_ref, r.recorded_by FROM payments p
                  JOIN hire_purchase_receipts r USING (payment_id) WHERE r.contract_id = ?
                """.trimIndent(),
                id,
            ),
        )
        assertEquals(listOf(listOf("3", "-2", "sale", "false")), stock(tv))
        // Whoever sold it is on the sale, but can never log in to a till.
        assertEquals(
            listOf("Ama Admin", null, "false"),
            office.row(
                "SELECT u.full_name, u.pin_hash, u.is_active FROM sales s JOIN users u ON u.user_id = s.cashier_id WHERE s.sale_id = ?",
                saved("sale_id", id),
            ),
        )
        // No lump-sum deduction any more: the payroll migration makes one per month.
        assertEquals("0", office.value("SELECT count(*) FROM payroll_deductions"))
    }

    @Test
    fun `the list shows the paper form's columns, with the item as it was sold`() {
        val tv = office.product(300_000)
        val soldAs = office.value("SELECT name FROM products WHERE product_id = ?", tv)
        office.run("UPDATE customers SET phone = '0244000000' WHERE customer_id = ?", esi)
        val id = contract(tv, deposit = 30_000, total = 390_000)
        office.run("UPDATE products SET name = 'Something else' WHERE product_id = ?", tv)
        assertEquals(
            listOf("Esi Customer", "EMP-1", "0244000000", soldAs, "STAN", "1", "300000", "90000", "390000", "12", "30000", "ok"),
            office.rows(
                admin,
                """
                SELECT full_name, staff_number, phone, product_name, brand, quantity, retail_price, interest_amount,
                       total_amount, duration_months, next_due_amount, late_state
                  FROM hire_purchase_overview WHERE contract_id = ?
                """.trimIndent(),
                id,
            ).single(),
        )
    }

    @Test
    fun `selling more than the office knows of is marked for a check, not refused`() {
        val tv = office.product(300_000, stock = 1)
        contract(tv, quantity = 2, total = 780_000)
        assertEquals(listOf(listOf("-1", "-2", "sale", "true")), stock(tv))
    }

    @Test
    fun `the total the admin saw must still be right`() {
        val tv = office.product(300_000)
        office.run("UPDATE products SET unit_price = 310000 WHERE product_id = ?", tv)
        refusedContract("the price or the rate has changed", tv, total = 390_000)
        setRate(260)
        refusedContract("the price or the rate has changed", tv, total = 403_000)
        assertNothingSold()
    }

    @Test
    fun `a contract that makes no sense is refused and leaves nothing behind`() {
        val tv = office.product(300_000)
        refusedContract("the deposit cannot be more than the total", tv, deposit = 390_001, total = 390_000)
        refusedContract("the deposit cannot be negative", tv, deposit = -1, total = 390_000)
        refusedContract("the quantity must be 1 or more", tv, quantity = 0, total = 0)
        refusedContract("choose between 1 and 60 months", tv, months = 0, total = 300_000)
        refusedContract("choose between 1 and 60 months", tv, months = 61, total = 757_500)
        refusedContract("the start date must be within a month of today", tv, start = "public.shop_today() - 32", total = 390_000)
        refusedContract("choose how the money came in", tv, deposit = 1_000, method = null, total = 390_000)
        refusedContract("enter the transaction number", tv, deposit = 1_000, method = "mobile_money", total = 390_000)
        refusedContract("the total is too large", office.product(9_000_000_000_000_000), quantity = 2, total = 1)
        office.run("UPDATE products SET is_active = false WHERE product_id = ?", tv)
        refusedContract("this item is not on sale", tv, total = 390_000)
        office.run("UPDATE customers SET is_active = false")
        refusedContract("this customer is not active", tv, total = 390_000)
        office.run("UPDATE customers SET is_active = true")
        office.run("UPDATE products SET is_active = true WHERE product_id = ?", tv)
        office.run("DELETE FROM hp_settings")
        refusedContract("set the monthly interest rate first", tv, total = 390_000)
        assertNothingSold()
    }

    @Test
    fun `sending the same contract twice makes one`() {
        val tv = office.product(300_000, stock = 5)
        val request = UUID.randomUUID()
        val first = contract(tv, deposit = 1_000, total = 390_000, request = request)
        assertEquals(first, contract(tv, deposit = 1_000, total = 390_000, request = request))
        refusedContract("already made a different contract", tv, quantity = 2, deposit = 1_000, total = 780_000, request = request)
        // How the deposit came in is part of it: an admin who corrects that must not think it was saved.
        for ((method, reference) in listOf("mobile_money" to "MM-1", "cash" to "Drawer 2")) {
            refusedContract(
                "already made a different contract", tv, deposit = 1_000, total = 390_000,
                method = method, reference = reference, request = request,
            )
        }
        office.refused(
            admin, "already made a different contract", createSql("public.shop_today()").replace("'STAN'", "'Another brand'"),
            request, esi, tv, 1L, 1_000L, "cash", null, 12, 390_000L,
        )
        assertEquals(
            listOf("1", "1", "1", "1", "4"),
            office.row(
                """
                SELECT (SELECT count(*) FROM hire_purchase_contracts), (SELECT count(*) FROM sales), (SELECT count(*) FROM payments),
                       (SELECT count(*) FROM stock_movements), (SELECT quantity FROM stock_on_hand)
                """.trimIndent(),
            ),
        )
    }

    // ------------------------------------------------------------------
    // Money that came in
    // ------------------------------------------------------------------

    @Test
    fun `money pays the oldest instalment first and can stop part-way`() {
        val id = contract(office.product(300_000), total = 390_000)
        val request = UUID.randomUUID()
        val answer = pay(id, 40_000, request = request)
        assertEquals("350000", answer["remaining_balance"])
        assertEquals(listOf("32500/32500 paid", "7500/32500 pending", "0/32500 pending"), instalments(id).take(3))

        // Pressed twice: the same answer, nothing new.
        assertEquals(answer, pay(id, 40_000, request = request))
        refusedPayment("already recorded a different payment", id, 40_001, request = request)
        assertBooksAgree(id, received = 40_000, waived = 0, balance = 350_000)

        pay(id, 350_000)
        assertBooksAgree(id, received = 390_000, waived = 0, balance = 0)
        assertEquals("completed", saved("status", id))
        refusedPayment("this contract is completed, nothing is owed on it", id, 1)
    }

    @Test
    fun `a payment that can't be right is refused and changes nothing`() {
        val id = contract(office.product(300_000), total = 390_000)
        pay(id, 100, method = "mobile_money", reference = "MM-1")
        refusedPayment("that is more than the GHS 3,899.00 still owed", id, 389_901)
        refusedPayment("enter the amount that came in", id, 0)
        refusedPayment("enter the amount that came in", id, -5)
        refusedPayment("choose how the money came in", id, 100, method = "credit")
        refusedPayment("enter the transaction number", id, 100, method = "bank_transfer", reference = " ")
        // One transaction number counts once, on any contract, however it is typed.
        val other = contract(office.product(300_000), total = 390_000)
        refusedPayment("transaction number mm-1 is already on another payment", other, 100, method = "mobile_money", reference = " mm-1 ")
        refusedPayment("between the start of the contract and today", id, 100, on = "public.shop_today() + 1")
        refusedPayment("between the start of the contract and today", id, 100, on = "public.shop_today() - 1")
        refusedPayment("contract not found", UUID.randomUUID(), 100)
        assertBooksAgree(id, received = 100, waived = 0, balance = 389_900)
        assertBooksAgree(other, received = 0, waived = 0, balance = 390_000)
    }

    @Test
    fun `a contract that doesn't add up is left alone`() {
        val id = contract(office.product(300_000), total = 390_000)
        office.run("UPDATE hire_purchase_contracts SET remaining_balance = 380000 WHERE contract_id = ?", id)
        refusedPayment("the balance is GHS 3,800.00 but the instalments add up to GHS 3,900.00", id, 100)
        office.refused(admin, "nothing was changed", WAIVE, UUID.randomUUID(), instalment(id, 1), "Staff died")
        assertEquals("0", office.value("SELECT count(*) FROM payments"))
    }

    // ------------------------------------------------------------------
    // Waiving
    // ------------------------------------------------------------------

    @Test
    fun `a waived amount is never counted as received`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        pay(id, 107_500 + 500)
        val request = UUID.randomUUID()
        repeat(2) { office.rows(admin, WAIVE, request, instalment(id, 2), " Goods returned damaged ") }
        assertEquals(listOf("107500/107500 paid", "500/107500 waived", "0/107500 pending"), instalments(id))
        assertBooksAgree(id, received = 108_000, waived = 107_000, balance = 107_500)
        assertEquals(
            listOf("Goods returned damaged", admin.toString()),
            office.row("SELECT waived_reason, waived_by FROM hire_purchase_payments WHERE hp_payment_id = ?", instalment(id, 2)),
        )

        office.refused(admin, "say why the instalment is waived", WAIVE, UUID.randomUUID(), instalment(id, 3), "  ")
        office.refused(admin, "nothing is owed on this instalment any more", WAIVE, UUID.randomUUID(), instalment(id, 1), "Again")
        office.refused(admin, "instalment not found", WAIVE, UUID.randomUUID(), UUID.randomUUID(), "Unknown")

        office.rows(admin, WAIVE, UUID.randomUUID(), instalment(id, 3), "Staff died")
        assertBooksAgree(id, received = 108_000, waived = 214_500, balance = 0)
        assertEquals("completed", saved("status", id))
    }

    // ------------------------------------------------------------------
    // Reversing
    // ------------------------------------------------------------------

    @Test
    fun `money that isn't cash needs its transaction number, as a deposit and as a payment`() {
        val tv = office.product(300_000)
        val id = contract(tv, total = 390_000)
        for (method in listOf("mobile_money", "card", "bank_transfer")) {
            for (reference in listOf(null, "", "  ")) {
                refusedContract("enter the transaction number", tv, deposit = 1_000, method = method, reference = reference, total = 390_000)
                refusedPayment("enter the transaction number", id, 100, method = method, reference = reference)
            }
        }
        assertEquals("0", office.value("SELECT count(*) FROM payments"))
    }

    @Test
    fun `a reversed payment counts nowhere, and the payment itself stays as it was`() {
        val id = contract(office.product(300_000), total = 390_000)
        pay(id, 32_500)
        val wrong = pay(id, 50_000, method = "mobile_money", reference = "MM-1").getValue("payment_id")!!
        fun original() = office.row(
            "SELECT p::text, r::text FROM payments p JOIN hire_purchase_receipts r USING (payment_id) WHERE p.payment_id = ?", wrong,
        )
        val before = original()

        val answer = reverse(wrong, " Never reached the wallet ")
        assertEquals(
            mapOf("payment_id" to wrong, "amount" to "50000", "remaining_balance" to "357500", "status" to "active"), answer,
        )
        assertEquals(before, original(), "the payment, and who recorded it, stay as they were")
        assertEquals(
            listOf(wrong, "50000", "false", "Never reached the wallet", admin.toString()),
            office.row("SELECT payment_id, amount, was_deposit, reason, reversed_by FROM hire_purchase_reversals"),
        )
        assertEquals(listOf("32500/32500 paid", "0/32500 pending", "0/32500 pending"), instalments(id).take(3))
        assertBooksAgree(id, received = 32_500, waived = 0, balance = 357_500, reversed = 50_000)
        assertEquals(
            listOf(admin.toString(), wrong, "50000", "mobile_money", "MM-1", "false", "Never reached the wallet", "357500"),
            office.row(
                """
                SELECT actor_id, details->>'payment_id', details->>'amount', details->>'method', details->>'reference',
                       details->>'deposit', details->>'reason', details->>'balance'
                  FROM audit_log WHERE action = 'hp.payment_reversed' AND entity_id = ?
                """.trimIndent(),
                id.toString(),
            ),
        )
        // Nor does anybody match it with the provider's statement afterwards.
        office.refused(admin, "this payment was reversed", "SELECT public.admin_reconcile_mobile_money_payment(?, 'MM-1', 50000)", wrong)
    }

    @Test
    fun `the payments that came later move up, so no hole is left`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        val (first, second, third) = listOf(107_500L, 107_500L, 7_500L).map { pay(id, it).getValue("payment_id")!! }
        reverse(first, "Typed in twice")
        assertEquals(listOf("107500/107500 paid", "7500/107500 pending", "0/107500 pending"), instalments(id))
        assertEquals(
            listOf(listOf("1", second, "107500"), listOf("2", third, "7500")),
            office.rows(
                """
                SELECT i.installment_no, a.payment_id, a.amount FROM hire_purchase_allocations a
                  JOIN hire_purchase_payments i USING (hp_payment_id) ORDER BY i.installment_no
                """.trimIndent(),
            ),
        )
        assertEquals(
            "true",
            office.value(
                "SELECT i.paid_at = r.recorded_at FROM hire_purchase_payments i, hire_purchase_receipts r WHERE i.installment_no = 1 AND r.payment_id = ?",
                second,
            ),
            "paid when the money that pays it came",
        )
        assertBooksAgree(id, received = 115_000, waived = 0, balance = 207_500, reversed = 107_500)
    }

    @Test
    fun `a paid-off contract is owed again, and as late as its dates say`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        val all = pay(id, 322_500).getValue("payment_id")!!
        assertEquals("completed", saved("status", id))
        oldestDue(id, "(public.shop_today() - interval '1 month')::date")
        assertEquals("active", reverse(all, "The money was for someone else")["status"])
        assertEquals("warning", office.value(admin, "SELECT display_status FROM hire_purchase_overview WHERE contract_id = ?", id))

        val again = pay(id, 322_500).getValue("payment_id")!!
        oldestDue(id, "(public.shop_today() - interval '2 months')::date")
        assertEquals("defaulted", reverse(again, "The money was for someone else")["status"])
        assertBooksAgree(id, received = 0, waived = 0, balance = 322_500, reversed = 645_000)
        assertEquals(
            listOf("active completed", "completed active", "active completed", "completed active", "active defaulted"),
            office.rows("SELECT details->>'from' || ' ' || (details->>'to') FROM audit_log WHERE action = 'hp.status_changed' ORDER BY seq")
                .map { it.single() },
        )
    }

    @Test
    fun `a reversed deposit is owed from the day the contract started`() {
        val id = contract(
            office.product(300_000, taxBp = 2_000), deposit = 50_000, method = "mobile_money", reference = "MM-9", total = 450_000,
        )
        val deposit = office.value("SELECT payment_id FROM hire_purchase_receipts WHERE contract_id = ?", id)!!
        fun shownAsReversed() = office.value(admin, "SELECT deposit_reversed FROM hire_purchase_overview WHERE contract_id = ?", id)
        assertEquals("false", shownAsReversed())
        pay(id, 33_333)
        reverse(deposit, "The wallet shows nothing")

        // What was paid for the first month stays there. Only the deposit is owed again.
        assertEquals(listOf("0/50000 pending", "33333/33333 paid", "0/33333 pending"), instalments(id).take(3))
        assertEquals(
            listOf("0", "true"),
            office.row(
                """
                SELECT i.installment_no, i.due_date = c.start_date FROM hire_purchase_payments i
                  JOIN hire_purchase_contracts c USING (contract_id) ORDER BY i.due_date LIMIT 1
                """.trimIndent(),
            ),
        )
        assertBooksAgree(id, received = 33_333, waived = 0, balance = 416_667, reversedDeposit = 50_000)
        assertEquals("true", shownAsReversed())
        assertEquals("true", office.value("SELECT details->>'deposit' FROM audit_log WHERE action = 'hp.payment_reversed'"))

        // Entered again with its number, as the money it turned out to be: it was due first, so
        // what comes in from now on pays it first.
        val again = pay(id, 50_000, method = "mobile_money", reference = "MM-9").getValue("payment_id")!!
        assertEquals(listOf("50000/50000 paid", "33333/33333 paid", "0/33333 pending"), instalments(id).take(3))
        assertBooksAgree(id, received = 83_333, waived = 0, balance = 366_667, reversedDeposit = 50_000)

        reverse(again, "The wallet still shows nothing")
        assertEquals(listOf("0/50000 pending", "33333/33333 paid", "0/33333 pending"), instalments(id).take(3))
        assertBooksAgree(id, received = 33_333, waived = 0, balance = 416_667, reversed = 50_000, reversedDeposit = 50_000)
    }

    @Test
    fun `a payment and a reversal at one moment count in the order they got the contract`() {
        fun withDeposit() = contract(office.product(300_000), deposit = 30_000, total = 390_000)
        fun depositOf(contract: UUID) = office.value("SELECT payment_id FROM hire_purchase_receipts WHERE contract_id = ?", contract)!!

        // The reversal is asked for first, but the payment gets through before it, so it stays on its month.
        val paidFirst = withDeposit()
        asksFirst({ pay(paidFirst, 30_000) }, REVERSE, UUID.randomUUID(), depositOf(paidFirst), "The drawer was short")
        // The other way round, the deposit is owed again by the time the money comes in.
        val reversedFirst = withDeposit()
        val deposit = depositOf(reversedFirst)
        asksFirst(
            { reverse(deposit, "The drawer was short") },
            paySql("public.shop_today()"), UUID.randomUUID(), reversedFirst, 30_000L, "cash", null,
        )

        assertEquals(
            listOf(
                listOf("0/30000 pending", "30000/30000 paid", "0/30000 pending"),
                listOf("30000/30000 paid", "0/30000 pending", "0/30000 pending"),
            ),
            listOf(paidFirst, reversedFirst).map { instalments(it).take(3) },
        )
        for (id in listOf(paidFirst, reversedFirst)) {
            assertBooksAgree(id, received = 30_000, waived = 0, balance = 360_000, reversedDeposit = 30_000)
        }
    }

    @Test
    fun `a payment is reversed once, and a request sent twice does nothing more`() {
        val kofi = office.person("Kofi Admin", "admin")
        val id = contract(office.product(300_000), total = 390_000)
        val paying = UUID.randomUUID()
        val one = pay(id, 100, request = paying).getValue("payment_id")!!
        val other = pay(id, 200).getValue("payment_id")!!
        val request = UUID.randomUUID()
        val answer = reverse(one, "Typed wrong", request)
        assertEquals(answer, reverse(one, "Typed wrong", request))
        refusedReversal("this payment is already reversed", one, "Typed wrong")
        refusedReversal("this request already reversed another payment", other, "Typed wrong", request)
        // The request that recorded it comes again: it must not look as if the money counted.
        refusedPayment("this payment was reversed", id, 100, request = paying)
        assertBooksAgree(id, received = 200, waived = 0, balance = 389_800, reversed = 100)

        val both = together({ reverse(other, "Typed wrong") }, { reverse(other, "Typed wrong", by = kofi) })
        assertEquals(1, both.count { it is SQLException }, "both reversed it: $both")
        assertBooksAgree(id, received = 0, waived = 0, balance = 390_000, reversed = 300)
        assertEquals("2", office.value("SELECT count(*) FROM audit_log WHERE action = 'hp.payment_reversed'"))
    }

    @Test
    fun `a reversed transaction number can be entered again, and then counts once`() {
        val tv = office.product(300_000)
        val (wrong, right) = List(2) { contract(tv, total = 390_000) }
        for (method in listOf("mobile_money", "card", "bank_transfer")) {
            reverse(pay(wrong, 100, method = method, reference = "T-1").getValue("payment_id")!!, "Wrong customer")
            pay(right, 100, method = method, reference = " t-1 ")
            refusedPayment("transaction number T-1 is already on another payment", wrong, 100, method = method, reference = "T-1")
        }
        assertBooksAgree(wrong, received = 0, waived = 0, balance = 390_000, reversed = 300)
        assertBooksAgree(right, received = 300, waived = 0, balance = 389_700)
    }

    @Test
    fun `what was waived stays waived, and what the reversed payment had paid is owed again`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        val paid = pay(id, 107_500 + 500).getValue("payment_id")!!
        office.rows(admin, WAIVE, UUID.randomUUID(), instalment(id, 2), "Goods returned damaged")
        reverse(paid, "Typed wrong")
        assertEquals(listOf("0/107500 pending", "0/107500 pending", "0/107500 pending"), instalments(id))
        assertBooksAgree(id, received = 0, waived = 107_000, balance = 215_500, reversed = 108_000)

        val again = pay(id, 107_500 + 500).getValue("payment_id")!!
        assertEquals(listOf("107500/107500 paid", "500/107500 waived", "0/107500 pending"), instalments(id))
        reverse(again, "Typed wrong")
        office.rows(admin, WAIVE, UUID.randomUUID(), instalment(id, 2), "All of it after all")
        assertEquals(listOf("0/107500 pending", "0/107500 waived", "0/107500 pending"), instalments(id))
        assertBooksAgree(id, received = 0, waived = 107_500, balance = 215_000, reversed = 216_000)
    }

    @Test
    fun `what an older contract says was paid stays paid, also without a payment behind it`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        // Until migration 0010 an admin could mark an instalment as paid by hand.
        office.run("UPDATE hire_purchase_payments SET paid_amount = amount, status = 'paid' WHERE hp_payment_id = ?", instalment(id, 1))
        office.run("UPDATE hire_purchase_contracts SET remaining_balance = remaining_balance - 107500 WHERE contract_id = ?", id)
        reverse(pay(id, 107_500 + 500).getValue("payment_id")!!, "Never reached the wallet")
        assertEquals(listOf("107500/107500 paid", "0/107500 pending", "0/107500 pending"), instalments(id))
        assertEquals("215000", saved("remaining_balance", id))
        pay(id, 100)
        assertEquals("214900", saved("remaining_balance", id), "its books agree, so money can be recorded again")
    }

    @Test
    fun `a payment that was matched with the statement can be reversed, but never matched again`() {
        val payment = pay(contract(office.product(300_000), total = 390_000), 50_000, method = "mobile_money", reference = "MM-1")
            .getValue("payment_id")!!
        val match = "SELECT matched FROM public.admin_reconcile_mobile_money_payment(?, 'MM-1', 50000)"
        office.signedIn(admin) { matching ->
            matching.autoCommit = false
            try {
                matching.prepareStatement(match).use { it.setString(1, payment); it.executeQuery().close() }
                office.refused(
                    admin, "lock timeout", "SELECT set_config('lock_timeout', '300ms', true), public.admin_reverse_hp_payment(?, ?, 'At once')",
                    UUID.randomUUID(), payment,
                )
                matching.commit()
            } finally {
                matching.autoCommit = true
            }
        }
        // The money did come, but for somebody else's contract.
        reverse(payment, "It was for another customer")
        assertEquals("true", office.value("SELECT details->>'matched' FROM audit_log WHERE action = 'hp.payment_reversed'"))
        office.refused(admin, "this payment was reversed", match, payment)
    }

    @Test
    fun `a reversal that can't be right is refused and changes nothing`() {
        val id = contract(office.product(300_000), total = 390_000)
        val payment = pay(id, 100).getValue("payment_id")!!
        refusedReversal("say why the payment is reversed", payment, "  ")
        refusedReversal("this is not a hire purchase payment", UUID.randomUUID().toString(), "Unknown")
        office.run("UPDATE hire_purchase_contracts SET status = 'cancelled' WHERE contract_id = ?", id)
        refusedReversal("this contract is cancelled", payment, "Typed wrong")
        assertBooksAgree(id, received = 100, waived = 0, balance = 389_900)
    }

    // ------------------------------------------------------------------
    // Late payment
    // ------------------------------------------------------------------

    @Test
    fun `a warning after one calendar month, defaulted after two`() {
        fun states(due: String, vararg days: String) = days.map { day ->
            office.value("SELECT public.hp_late_state(?::date, ?::date)", due, day)
        }
        assertEquals(
            listOf("ok", "ok", "warning", "warning", "defaulted"),
            states("2027-01-15", "2027-01-15", "2027-02-14", "2027-02-15", "2027-03-14", "2027-03-15"),
        )
        assertEquals(
            listOf("ok", "warning", "warning", "defaulted"),
            states("2027-01-31", "2027-02-27", "2027-02-28", "2027-03-30", "2027-03-31"),
        )
        // Nothing owed is never late.
        assertEquals("ok", office.value("SELECT public.hp_late_state(NULL, DATE '2027-03-31')"))
    }

    @Test
    fun `the oldest unpaid instalment decides, and paying it brings the contract back`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        fun shown() = office.rows(admin, "SELECT status, display_status FROM hire_purchase_overview WHERE contract_id = ?", id).single()

        oldestDue(id, "(public.shop_today() - interval '1 month')::date + 1")
        assertEquals(listOf("active", "active"), shown())
        oldestDue(id, "(public.shop_today() - interval '1 month')::date")
        assertEquals(listOf("active", "warning"), shown())
        oldestDue(id, "(public.shop_today() - interval '2 months')::date")
        assertEquals(listOf("defaulted", "defaulted"), shown())

        // Part of it isn't enough; the rest is.
        pay(id, 107_499)
        assertEquals("defaulted", saved("status", id))
        pay(id, 1)
        assertEquals(listOf("active", "warning"), shown())
        assertEquals(
            listOf(listOf("active", "defaulted", null), listOf("defaulted", "active", null)),
            office.rows("SELECT details->>'from', details->>'to', actor_id FROM audit_log WHERE action = 'hp.status_changed' ORDER BY seq"),
            "each change is logged once, and the calendar made it, not a person",
        )
    }

    @Test
    fun `a contract somebody closed opens again only when its money is reversed`() {
        val id = contract(office.product(300_000), months = 3, total = 322_500)
        val payment = pay(id, 100).getValue("payment_id")!!
        office.run("UPDATE hire_purchase_contracts SET status = 'completed' WHERE contract_id = ?", id)
        office.rows(admin, "SELECT public.hp_refresh_status()")
        office.rows(admin, "SELECT public.hp_refresh_status(?)", id)
        office.rows(admin, WAIVE, UUID.randomUUID(), instalment(id, 3), "Closed by agreement")
        assertEquals("completed", saved("status", id))
        assertEquals("0", office.value("SELECT count(*) FROM audit_log WHERE action = 'hp.status_changed'"))

        assertEquals("active", reverse(payment, "Never reached the wallet")["status"])
        assertEquals(
            listOf("completed", "active", admin.toString()),
            office.row("SELECT details->>'from', details->>'to', actor_id FROM audit_log WHERE action = 'hp.status_changed'"),
        )
    }

    // ------------------------------------------------------------------
    // Two admins at once
    // ------------------------------------------------------------------

    @Test
    fun `two admins at once can't record too much, or the same thing twice`() {
        val kofi = office.person("Kofi Admin", "admin")
        val tv = office.product(300_000)
        val id = contract(tv, total = 390_000)

        val both = together({ pay(id, 200_000) }, { pay(id, 200_000, by = kofi) })
        assertEquals(1, both.count { it is SQLException }, "together they are more than is owed: $both")
        assertBooksAgree(id, received = 200_000, waived = 0, balance = 190_000)

        val request = UUID.randomUUID()
        val same = together({ pay(id, 1_000, request = request) }, { pay(id, 1_000, request = request) })
        assertEquals(same[0], same[1])
        assertBooksAgree(id, received = 201_000, waived = 0, balance = 189_000)

        val contractRequest = UUID.randomUUID()
        val contracts = together(
            { contract(tv, total = 390_000, request = contractRequest) }, { contract(tv, total = 390_000, request = contractRequest) },
        )
        assertEquals(contracts[0], contracts[1])
        assertEquals("2", office.value("SELECT count(*) FROM hire_purchase_contracts"))
    }

    // ------------------------------------------------------------------
    // Who may do what, and what is written down
    // ------------------------------------------------------------------

    @Test
    fun `only an admin can do any of this, and nobody around the functions`() {
        val tv = office.product(300_000)
        val id = contract(tv, total = 390_000)
        val payment = pay(id, 100).getValue("payment_id")
        val calls = listOf(
            "SELECT public.admin_set_hp_rate(100)",
            "SELECT public.admin_quote_hire_purchase('$tv', 1, 0, 12, public.shop_today())",
            "SELECT public.admin_create_hire_purchase_contract(" +
                "gen_random_uuid(), '$esi', '$tv', 1, NULL, 0, NULL, NULL, 12, public.shop_today(), 390000)",
            "SELECT public.admin_record_hp_payment(gen_random_uuid(), '$id', 100, 'cash', NULL, public.shop_today())",
            "SELECT public.admin_waive_hp_installment(gen_random_uuid(), '${instalment(id, 1)}', 'Because')",
            "SELECT public.admin_reverse_hp_payment(gen_random_uuid(), '$payment', 'Because')",
            "SELECT public.hp_refresh_status()",
        )
        val notAdmins = listOf(
            office.person("Yaw", "cashier"), office.person("Mansa", "manager"), office.person("Left last year", "admin", active = false),
        )
        for (sql in calls) {
            for (person in notAdmins) assertEquals("42501", office.refused(person, "only an admin may", sql).sqlState)
            office.refused(null, "permission denied for function", sql, role = "anon")
        }
        for (person in notAdmins) {
            assertEquals(emptyList(), office.rows(person, "SELECT contract_id FROM hire_purchase_overview"))
            for (table in listOf("hp_settings", "hire_purchase_receipts", "hire_purchase_allocations", "hire_purchase_reversals")) {
                assertEquals(emptyList(), office.rows(person, "SELECT * FROM $table"), table)
            }
        }
        // The helpers are for the functions above, not for calling.
        for (helper in listOf("office_audit('x', 'x', 'x', NULL)", "office_user()", "hp_lock_contract('$id')", "ghs_text(1)")) {
            office.refused(admin, "permission denied for function", "SELECT public.$helper")
        }
        for (table in listOf(
            "hp_settings", "hire_purchase_contracts", "hire_purchase_payments", "hire_purchase_receipts", "hire_purchase_allocations",
            "hire_purchase_reversals",
        )) {
            office.refused(admin, "permission denied for table", "DELETE FROM $table RETURNING 1")
        }
        assertBooksAgree(id, received = 100, waived = 0, balance = 389_900)
    }

    @Test
    fun `the phone app's old functions say where to go`() {
        val tv = office.product(300_000)
        office.refused(
            admin, "office pages",
            "SELECT public.admin_create_hire_purchase_contract(?, ?, 1::bigint, 300000::bigint, 0::bigint, 12, public.shop_today())", esi, tv,
        )
        office.refused(admin, "office pages", "SELECT public.admin_pay_hire_purchase_installment(gen_random_uuid())")
        assertNothingSold()
    }

    @Test
    fun `every change is in the activity log, and a changed row shows`() {
        val id = contract(office.product(300_000), months = 2, deposit = 1_000, total = 315_000)
        setRate(250) // no change, so nothing to log
        pay(id, 157_000)
        office.rows(admin, WAIVE, UUID.randomUUID(), instalment(id, 2), "Staff died")
        assertEquals(
            listOf("hp.rate_set", "hp.contract_made", "hp.payment_recorded", "hp.instalment_waived", "hp.status_changed"),
            office.rows("SELECT action FROM audit_log WHERE device_id = 'office' ORDER BY seq").map { it.single() },
        )
        assertEquals(
            listOf(admin.toString(), "157000", "Staff died"),
            office.row("SELECT actor_id, details->>'amount', details->>'reason' FROM audit_log WHERE action = 'hp.instalment_waived'"),
        )
        val broken = """
            SELECT count(*) FROM (
                SELECT *, lag(hash, 1, repeat('0', 64)) OVER (ORDER BY seq) AS before FROM audit_log WHERE device_id = 'office'
            ) a
             WHERE a.prev_hash <> a.before
                OR a.hash <> public.office_audit_hash(
                     a.seq, a.occurred_at, a.actor_id, a.action, a.entity_type, a.entity_id, a.details, a.prev_hash)
        """.trimIndent()
        assertEquals("0", office.value(broken))
        office.run("UPDATE audit_log SET details = details || '{\"amount\": 1}' WHERE action = 'hp.payment_recorded'")
        assertNotEquals("0", office.value(broken))
    }

    // ------------------------------------------------------------------
    // Small helpers
    // ------------------------------------------------------------------

    private fun setRate(bp: Int) {
        office.rows(admin, "SELECT public.admin_set_hp_rate(?)", bp)
    }

    private fun createSql(start: String) =
        "SELECT public.admin_create_hire_purchase_contract(?, ?, ?, ?, 'STAN', ?, ?, ?, ?, $start, ?)"

    private fun contract(
        product: String, quantity: Long = 1, deposit: Long = 0, months: Int = 12, total: Long,
        method: String? = "cash", reference: String? = null, request: UUID = UUID.randomUUID(),
    ): UUID = UUID.fromString(
        office.value(admin, createSql("public.shop_today()"), request, esi, product, quantity, deposit, method, reference, months, total),
    )

    private fun refusedContract(
        reason: String, product: String, quantity: Long = 1, deposit: Long = 0, months: Int = 12, total: Long,
        method: String? = "cash", reference: String? = null, request: UUID = UUID.randomUUID(), start: String = "public.shop_today()",
    ) {
        office.refused(admin, reason, createSql(start), request, esi, product, quantity, deposit, method, reference, months, total)
    }

    private fun paySql(on: String) = "SELECT * FROM jsonb_each_text(public.admin_record_hp_payment(?, ?, ?, ?, ?, $on))"

    private fun pay(
        contract: UUID, amount: Long, method: String = "cash", reference: String? = null,
        request: UUID = UUID.randomUUID(), by: UUID = admin,
    ): Map<String?, String?> =
        office.rows(by, paySql("public.shop_today()"), request, contract, amount, method, reference).associate { it[0] to it[1] }

    private fun refusedPayment(
        reason: String, contract: UUID, amount: Long, method: String = "cash", reference: String? = null,
        request: UUID = UUID.randomUUID(), on: String = "public.shop_today()",
    ) {
        office.refused(admin, reason, paySql(on), request, contract, amount, method, reference)
    }

    private fun reverse(
        payment: String, reason: String, request: UUID = UUID.randomUUID(), by: UUID = admin,
    ): Map<String, String?> = office.rows(by, REVERSE, request, payment, reason).associate { it[0]!! to it[1] }

    private fun refusedReversal(reason: String, payment: String, why: String, request: UUID = UUID.randomUUID()) {
        office.refused(admin, reason, REVERSE, request, payment, why)
    }

    /** Moves the whole schedule, so that its first instalment was due on [date], and lets the calendar do its work. */
    private fun oldestDue(contract: UUID, date: String) {
        office.run(
            "UPDATE hire_purchase_payments SET due_date = ($date + make_interval(months => installment_no - 1))::date WHERE contract_id = ?",
            contract,
        )
        office.rows(admin, "SELECT public.hp_refresh_status()")
    }

    private fun saved(column: String, contract: UUID) =
        office.value("SELECT $column FROM hire_purchase_contracts WHERE contract_id = ?", contract)

    /** Price, tax, interest, total, deposit, still owed. */
    private fun figures(contract: UUID) = office.row(
        """
        SELECT retail_price * quantity, tax_amount, interest_amount, total_amount, deposit, remaining_balance
          FROM hire_purchase_contracts WHERE contract_id = ?
        """.trimIndent(),
        contract,
    )

    private fun schedule(contract: UUID): List<Long> =
        office.rows("SELECT amount FROM hire_purchase_payments WHERE contract_id = ? ORDER BY installment_no", contract)
            .map { it.single()!!.toLong() }

    /** Paid out of due, and the status, in order. */
    private fun instalments(contract: UUID): List<String?> = office.rows(
        "SELECT paid_amount || '/' || amount || ' ' || status FROM hire_purchase_payments WHERE contract_id = ? ORDER BY installment_no",
        contract,
    ).map { it.single() }

    private fun instalment(contract: UUID, number: Int): UUID = UUID.fromString(
        office.value("SELECT hp_payment_id FROM hire_purchase_payments WHERE contract_id = ? AND installment_no = ?", contract, number),
    )

    /** On hand, then the movement: change, reason, marked for a check. */
    private fun stock(product: String) = office.rows(
        "SELECT h.quantity, m.quantity_delta, m.reason_code, m.requires_review " +
            "FROM stock_on_hand h JOIN stock_movements m USING (product_id) WHERE product_id = ?",
        product,
    )

    /**
     * Money received is the confirmed payments, and nothing else. The payments, the
     * instalments, the split between them and the balance must all say the same. A
     * reversed payment is still among the payments, and in no other figure.
     */
    private fun assertBooksAgree(
        contract: UUID, received: Long, waived: Long, balance: Long, reversed: Long = 0, reversedDeposit: Long = 0,
    ) {
        val books = office.row(
            """
            SELECT (SELECT coalesce(sum(p.amount), 0) FROM payments p JOIN hire_purchase_receipts r USING (payment_id)
                     WHERE r.contract_id = c.contract_id AND p.status = 'confirmed' AND p.idempotency_key LIKE 'hp-receipt:%'),
                   (SELECT coalesce(sum(a.amount), 0) FROM hire_purchase_allocations a JOIN hire_purchase_payments i USING (hp_payment_id)
                     WHERE i.contract_id = c.contract_id),
                   (SELECT sum(paid_amount) FROM hire_purchase_payments i WHERE i.contract_id = c.contract_id),
                   (SELECT sum(waived_amount) FROM hire_purchase_payments i WHERE i.contract_id = c.contract_id),
                   c.remaining_balance,
                   (SELECT sum(amount - paid_amount - waived_amount) FROM hire_purchase_payments i WHERE i.contract_id = c.contract_id),
                   c.total_amount - c.deposit
              FROM hire_purchase_contracts c WHERE c.contract_id = ?
            """.trimIndent(),
            contract,
        ).map { it!!.toLong() }
        assertEquals(
            listOf(received + reversed, received, received, waived, balance, balance, received + waived + balance - reversedDeposit),
            books,
        )
    }

    private fun assertNothingSold() {
        for (table in listOf("hire_purchase_contracts", "hire_purchase_payments", "sales", "sale_items", "payments", "stock_movements")) {
            assertEquals("0", office.value("SELECT count(*) FROM $table"), table)
        }
    }

    /** An admin asks for [sql], [meanwhile] gets through before it, and only then it is done. */
    private fun asksFirst(meanwhile: () -> Unit, sql: String, vararg params: Any?) {
        office.signedIn(admin) { conn ->
            conn.autoCommit = false
            try {
                conn.createStatement().use { it.execute("SELECT now()") } // its transaction starts here
                meanwhile()
                conn.prepareStatement(sql).use { st ->
                    params.forEachIndexed { index, value -> st.setObject(index + 1, value) }
                    st.execute()
                }
                conn.commit()
            } finally {
                conn.autoCommit = true
            }
        }
    }

    /** Runs both at the same moment and gives back what each returned or threw. */
    private fun together(vararg work: () -> Any?): List<Any?> {
        val pool = Executors.newFixedThreadPool(work.size)
        try {
            return pool.invokeAll(work.map { Callable { runCatching(it).getOrElse { failure -> failure as SQLException } } })
                .map { it.get() }
        } finally {
            pool.shutdownNow()
        }
    }

    private companion object {
        const val WAIVE = "SELECT public.admin_waive_hp_installment(?, ?, ?)"
        const val REVERSE = "SELECT * FROM jsonb_each_text(public.admin_reverse_hp_payment(?, ?, ?))"
    }
}
