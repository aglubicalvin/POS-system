package com.businessstore.pos

import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.sql.SQLException
import java.util.Random
import java.util.UUID
import java.util.concurrent.CompletableFuture
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * Payroll deductions as the owner decided them (migration 0012): one row per customer
 * per month, the employer's report, the review list, and money that counts only once
 * it is marked as paid. Amounts are in pesewas.
 */
class PayrollRulesTest {

    private lateinit var office: OfficeDb
    private lateinit var admin: UUID
    private lateinit var manager: UUID
    private lateinit var esi: UUID
    private lateinit var kojo: UUID

    /** The month every contract here starts paying in: this one, as `2026-12`. */
    private lateinit var month: String

    @BeforeEach
    fun reset() {
        office = OfficeDb.empty()
        admin = office.person("Ama Admin", "admin")
        manager = office.person("Mansa Manager", "manager")
        esi = office.customer("S-1", "Esi Customer")
        kojo = office.customer("00123", "Kojo Customer")
        office.rows(admin, "SELECT public.admin_set_hp_rate(0)") // no interest: the sums stay easy to follow
        month = office.value("SELECT to_char($START + interval '1 month', 'YYYY-MM')")!!
    }

    // ------------------------------------------------------------------
    // One row per customer per month
    // ------------------------------------------------------------------

    @Test
    fun `each customer has one row per month, with what all their contracts owe that month`() {
        contract(esi, 390_000, months = 12)
        contract(esi, 10_001, months = 3)
        contract(kojo, 6_000, months = 2)
        assertEquals(listOf(35_833L, 35_833L, 35_835L) + List(9) { 32_500L }, months(esi))
        assertEquals(listOf(3_000L, 3_000L), months(kojo))
        assertEquals(month, office.value("SELECT min(deduction_month) FROM payroll_deductions WHERE customer_id = ?", esi))
        assertBooksAgree()
    }

    // ------------------------------------------------------------------
    // The employer's report
    // ------------------------------------------------------------------

    @Test
    fun `a line matches only when the person is known and the amount is exactly what is due`() {
        office.customer("9001", "Yaw Customer")
        office.customer("9002", "Abena Customer")
        contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        val file = arrayOf(
            " s-1" to 32_500L, "123" to 2_000L, "9001" to 0L, "9002" to 700L, "777" to 100L, "777" to 50L, "X-9" to 500L,
        )
        val before = everything()
        val preview = office.rows(
            admin,
            "SELECT x->>'staff_number', x->>'amount', x->>'state', x->>'reason' " +
                "FROM jsonb_array_elements(public.admin_preview_payroll_report(?, ?::jsonb)) x " +
                "ORDER BY x->>'staff_number' COLLATE \"C\", x->>'amount'",
            month, json(*file),
        )
        assertEquals(before, everything(), "a preview saves nothing")

        assertEquals(listOf("0", "1", "32500", "6"), report(*file))
        val expected = listOf(
            listOf("123", "2000", "review", "GHS 30.00 is due this month"),
            listOf("777", "100", "review", "no customer has this staff number"),
            listOf("777", "50", "review", "no customer has this staff number"),
            listOf("9001", "0", "review", "nothing was deducted"),
            listOf("9002", "700", "review", "nothing is due from this customer this month"),
            listOf("X-9", "500", "review", "no customer has this staff number"),
            listOf("s-1", "32500", "matched", null),
        )
        assertEquals(expected, lines())
        assertEquals(expected, preview, "the preview and the import must say the same")
    }

    @Test
    fun `the same staff number twice, or two customers with one number, is never matched`() {
        contract(esi, 6_000, months = 2)
        contract(kojo, 6_000, months = 2)
        office.customer("123", "Kojo's double")
        report("S-1" to 3_000L, "S-1" to 3_000L, "00123" to 3_000L)
        assertEquals(
            listOf(
                listOf("00123", "3000", "review", "more than one customer has this staff number"),
                listOf("S-1", "3000", "review", "this staff number is in the report 2 times"),
                listOf("S-1", "3000", "review", "this staff number is in the report 2 times"),
            ),
            lines(),
        )
    }

    @Test
    fun `importing the same report again changes nothing`() {
        contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        val file = arrayOf("S-1" to 32_500L, "123" to 2_000L, "777" to 100L, "777" to 50L)
        val request = UUID.randomUUID()
        report(*file, request = request)
        markPaid(line("S-1", 32_500), total = 32_500)
        val before = everything()

        assertEquals(listOf("4", "0", "0", "0"), report(*file, request = request), "the same request")
        assertEquals(listOf("4", "0", "0", "0"), report(*file.reversedArray()), "a new request, the lines in another order")
        assertEquals(before, everything())
    }

    @Test
    fun `a changed or new line in a later report goes to the review list, and only one of the two can count`() {
        contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 32_500L)
        report("S-1" to 32_000L, "123" to 3_000L)
        assertEquals(
            listOf(
                listOf("S-1", "32500", "matched", null),
                listOf("123", "3000", "review", "new in a later report of this month"),
                listOf("S-1", "32000", "review", "an earlier report of this month said GHS 325.00"),
            ),
            lines(),
        )

        decide(line("S-1", 32_000), count = true, note = "The corrected report")
        assertEquals("set_aside", state(line("S-1", 32_500)), "the earlier line must not count as well")
        markPaid(line("S-1", 32_000), total = 32_000)
        refusedDecision("GHS 320.00 was already received from another report", line("S-1", 32_500), count = true)
        assertEquals("32000", received(esi))
        assertBooksAgree()
    }

    @Test
    fun `a later report can't bring in the same money again`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)

        // The same amount again, now next to another one.
        report("S-1" to 5_000L, "S-1" to 32_500L)
        val received = "GHS 325.00 was already received for this customer this month"
        assertEquals(
            listOf(listOf("S-1", "32500", "review", received), listOf("S-1", "5000", "review", received)),
            lines().drop(1),
        )
        for (amount in listOf(5_000L, 32_500L)) {
            refusedDecision("GHS 325.00 was already received from another report", line("S-1", amount), count = true)
        }
        assertEquals("32500", received(esi))
        assertBooksAgree()
    }

    @Test
    fun `the same money under another staff number counts once`() {
        contract(esi, 390_000, months = 12)
        report("X-9" to 32_500L)
        val old = line("X-9", 32_500)
        decide(old, count = true, note = "Her old staff number", customer = esi)

        report("S-1" to 32_500L)
        val new = line("S-1", 32_500)
        assertEquals(listOf("S-1", "32500", "review", "GHS 325.00 already counts for this customer this month"), lines().last())
        decide(new, count = true, note = "The corrected report")
        assertEquals(listOf("set_aside", "matched"), listOf(old, new).map(::state))
        assertEquals(
            old.toString(),
            office.value("SELECT details->'replaces'->>0 FROM audit_log WHERE action = 'payroll.line_counted' ORDER BY seq DESC LIMIT 1"),
            "the log names the line that no longer counts",
        )

        markPaid(new, total = 32_500)
        refusedDecision("GHS 325.00 was already received from another report", old, count = true)
        assertEquals("32500", received(esi))
        assertBooksAgree()
    }

    @Test
    fun `a corrected report replaces all lines of a person, and none gets lost`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 5_000L, "S-1" to 27_500L)
        val old = listOf(5_000L, 27_500L).map { line("S-1", it) }.onEach { decide(it, count = true, note = "Two deductions") }
        assertEquals(listOf("2", "0", "0", "0"), report("S-1" to 27_500L, "S-1" to 5_000L))

        assertEquals(listOf("0", "0", "0", "2"), report("S-1" to 5_000L, "S-1" to 27_000L))
        assertEquals(
            List(2) { "an earlier report of this month said GHS 50.00 and GHS 275.00" },
            lines().takeLast(2).map { it.last() },
        )
        val new = listOf(5_000L, 27_000L).map { line("S-1", it) }.onEach { decide(it, count = true, note = "The corrected report") }
        assertEquals(List(2) { "set_aside" } + List(2) { "matched" }, (old + new).map(::state))
        markPaid(*new.toTypedArray(), total = 32_000)
        assertEquals(listOf("32500", "500", "32000", "part_received"), month(esi))
        assertBooksAgree()
    }

    @Test
    fun `a line that was replaced waits for a decision again once nothing counts for its month`() {
        contract(esi, 390_000, months = 12)
        val lines = listOf(32_500L, 32_000L, 31_000L).map { report("S-1" to it); line("S-1", it) }
        val (first, second, third) = lines
        fun count(line: UUID) = decide(line, count = true, note = "The corrected report")
        fun states() = lines.map(::state)

        count(second)
        count(second) // pressed twice
        assertEquals(listOf("set_aside", "matched", "review"), states())
        count(third)
        discard("The wrong file", of = second)
        assertEquals(listOf("set_aside", "set_aside", "matched"), states(), "the third one still counts")
        discard("Also the wrong file", of = third)
        assertEquals(listOf("review", "set_aside", "set_aside"), states())
        assertEquals("the line that replaced this one no longer counts", lines().first().last())
        assertEquals(listOf("32500", "32500", "0", "review"), month(esi))

        // The same when an admin changes a decision, and not for a report that is gone.
        count(first)
        report("S-1" to 30_000L)
        val fourth = line("S-1", 30_000)
        count(fourth)
        decide(fourth, count = false, note = "The first one was right")
        assertEquals(listOf("review", "set_aside"), listOf(first, fourth).map(::state))
        count(fourth)
        decide(first, count = false, note = "The last one is right")
        discard("Not this one either", of = fourth)
        assertEquals("set_aside", state(first), "an admin set this one aside, no other line did")
        assertEquals(
            listOf(listOf("payroll.report_discarded", "[\"$first\"]"), listOf("payroll.line_set_aside", "[\"$first\"]")),
            office.rows("SELECT action, details->>'reopened' FROM audit_log WHERE details->>'reopened' IS NOT NULL ORDER BY seq"),
            "the log says which line waits again",
        )
        assertBooksAgree()
    }

    @Test
    fun `a later report never counts one staff number for another customer as well`() {
        contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 32_500L)
        report("S-1" to 3_000L)
        val (hers, his) = listOf(32_500L, 3_000L).map { line("S-1", it) }
        val before = everything()
        refusedDecision("staff number S-1 already counts for Esi Customer this month", his, count = true, customer = kojo)
        assertEquals(before, everything())
        decide(hers, count = false, note = "This was Kojo's")
        decide(his, count = true, note = "He has her old number", customer = kojo)
        assertEquals(listOf("set_aside", "matched"), listOf(hers, his).map(::state))
    }

    @Test
    fun `two lines of one report under the same staff number can be two customers' money`() {
        contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 32_500L, "S-1" to 3_000L)
        val (hers, his) = listOf(32_500L, 3_000L).map { line("S-1", it) }
        decide(hers, count = true, note = "Hers")
        decide(his, count = true, note = "The employer used her number for him", customer = kojo)
        markPaid(hers, his, total = 35_500)
        assertEquals(listOf("32500", "3000"), listOf(esi, kojo).map(::received))
        assertBooksAgree()
    }

    @Test
    fun `a report that makes no sense is refused and leaves nothing behind`() {
        val before = everything()
        refusedReport("this month has not started yet", "S-1" to 1L, month = monthsFrom(1))
        refusedReport("choose the month of the report", "S-1" to 1L, month = "2026-13")
        refusedReport("line 2 needs a staff number and an amount", "S-1" to 1L, " " to 1L)
        refusedReport("line 1 needs a staff number and an amount", "S-1" to -1L)
        refusedReport("a report has between 1 and 5000 lines")
        office.refused(admin, "line 1 needs", IMPORT, UUID.randomUUID(), month, """[{"staff_number":"S-1","amount":1.5}]""")
        assertEquals(before, everything())

        val request = UUID.randomUUID()
        report("S-1" to 1L, request = request)
        refusedReport("this request already imported a different report", "S-1" to 2L, request = request)
    }

    @Test
    fun `the wrong file can be taken back until its money is recorded`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        discard("Wrong month")
        assertEquals(listOf("32500", "32500", "0", "expected"), month(esi))
        refusedDecision("this report was discarded", line("S-1", 32_500), count = true)

        assertEquals(listOf("0", "1", "32500", "0"), report("S-1" to 32_500L), "the right file is a first report again")
        val line = UUID.fromString(office.value("SELECT line_id FROM payroll_report_lines WHERE state = 'matched'"))
        markPaid(line, total = 32_500)
        office.refused(admin, "already recorded as received", DISCARD, "Too late")
        assertBooksAgree()
    }

    // ------------------------------------------------------------------
    // Money
    // ------------------------------------------------------------------

    @Test
    fun `money counts once a matched line is marked as paid, and only once`() {
        val contract = contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        assertEquals(listOf("32500", "32500", "0", "matched"), month(esi))
        assertEquals("0", received(esi), "matched is not received")
        assertEquals("0", office.value("SELECT count(*) FROM payments"))

        val line = line("S-1", 32_500)
        val request = UUID.randomUUID()
        markPaid(line, total = 32_500, request = request)
        val after = everything()
        markPaid(line, total = 32_500, request = request)
        assertEquals(after, everything(), "pressing twice changes nothing")

        assertEquals(listOf("32500", "0", "32500", "received"), month(esi))
        assertEquals("32500", received(esi))
        assertEquals("357500", office.value("SELECT remaining_balance FROM hire_purchase_contracts WHERE contract_id = ?", contract))
        assertEquals(
            listOf(listOf("payroll_deduction", "32500", "confirmed", "BNK-1", admin.toString())),
            office.rows(
                "SELECT p.method, p.amount, p.status, p.provider_ref, r.recorded_by " +
                    "FROM payments p JOIN hire_purchase_receipts r USING (payment_id)",
            ),
        )
        assertBooksAgree()
        refusedPaid("the list has changed", line, total = 32_500)
    }

    @Test
    fun `too little came in, and the rest stays on that month's instalment`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 20_000L)
        refusedPaid("the list has changed", line("S-1", 20_000), total = 20_000) // nobody looked at it yet
        decide(line("S-1", 20_000), count = true, note = "Only GHS 200 was deducted")
        markPaid(line("S-1", 20_000), total = 20_000)
        assertEquals(listOf("32500", "12500", "20000", "part_received"), month(esi))
        assertEquals(listOf("20000/32500 pending", "0/32500 pending"), instalments(esi).take(2))
        assertBooksAgree()
    }

    @Test
    fun `too much pays this month, then the older months, then the next one`() {
        contract(esi, 6_000, months = 2)
        aMonthEarlier(esi)
        contract(esi, 8_000, months = 2)
        // Last month 30.00, this month 30.00 + 40.00, next month 40.00.
        report("S-1" to 10_005L)
        decide(line("S-1", 10_005), count = true, note = "Two months were deducted")
        markPaid(line("S-1", 10_005), total = 10_005)
        assertEquals(
            listOf("3000/3000 paid", "3000/3000 paid", "4000/4000 paid", "5/4000 pending"),
            instalments(esi),
        )
        assertEquals("2", office.value("SELECT count(*) FROM payments"), "one payment on each contract")
        assertBooksAgree()
    }

    @Test
    fun `more than the customer owes in all is refused, not kept`() {
        val contract = contract(esi, 6_000, months = 2)
        report("S-1" to 6_001L)
        refusedDecision("this customer owes only GHS 60.00 in all", line("S-1", 6_001), count = true)

        // It fitted when it was counted, but the customer paid by hand before the money came.
        report("S-1" to 5_000L)
        decide(line("S-1", 5_000), count = true, note = "Agreed with the accounts office")
        office.rows(admin, BY_HAND, UUID.randomUUID(), contract, 1_001L)
        val before = everything()
        refusedPaid("GHS 50.00 came in but only GHS 49.99 is still owed", line("S-1", 5_000), total = 5_000)
        assertEquals(before, everything())
        decide(line("S-1", 5_000), count = false, note = "Paid by hand, money goes back")
        assertBooksAgree()
    }

    @Test
    fun `marking as paid needs the right sum, a number and a day that can be true`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        val line = line("S-1", 32_500)
        val before = everything()
        refusedPaid("add up to GHS 325.00, but the transfer brought in GHS 324.99", line, total = 32_499)
        refusedPaid("enter the bank's transaction number", line, total = 32_500, reference = " ")
        refusedPaid("must be between the start of that month and today", line, total = 32_500, on = "public.shop_today() + 1")
        refusedPaid(
            "must be between the start of that month and today", line, total = 32_500,
            on = "date_trunc('month', public.shop_today())::date - 1",
        )
        refusedPaid("the list has changed", line, line, total = 65_000)
        refusedPaid("the list has changed", total = 0)
        assertEquals(before, everything())

        val request = UUID.randomUUID()
        markPaid(line, total = 32_500, request = request)
        refusedPaid("this request already recorded other money", line, total = 32_500, reference = "BNK-2", request = request)
        refusedPaid("this request already recorded other money", total = 32_500, request = request)
        refusedDecision("this line is already recorded as received", line, count = false)
    }

    @Test
    fun `a bank transfer never brings in more than the bank shows`() {
        val contract = contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 32_500L, "123" to 3_000L)

        // GHS 400.00 came in: two lists, and GHS 45.00 that is recorded by hand.
        markPaid(line("S-1", 32_500), total = 35_499)
        refusedPaid(
            "add up to GHS 30.00, but the transfer brought in GHS 354.99 and GHS 325.00 of it is already recorded",
            line("123", 3_000), total = 35_499, reference = " bnk-1 ",
        )
        office.rows(admin, CORRECT, "BNK-1", 35_499L, 40_000L, "Typed wrong")
        markPaid(line("123", 3_000), total = 40_000)
        office.refused(admin, "only GHS 45.00 of this transfer is not recorded yet", BY_TRANSFER, UUID.randomUUID(), contract, 4_501L, "bnk-1")
        office.rows(admin, BY_TRANSFER, UUID.randomUUID(), contract, 4_500L, "bnk-1")
        val nothingLeft = "only GHS 0.00 of this transfer is not recorded yet"
        office.refused(admin, nothingLeft, BY_TRANSFER, UUID.randomUUID(), contract(esi, 1_000, months = 1), 1L, "BNK-1")
        office.refused(
            admin, nothingLeft,
            "SELECT public.admin_create_hire_purchase_contract(?, ?, ?, 1, NULL, 1, 'bank_transfer', 'BNK-1', 3, public.shop_today(), 1000)",
            UUID.randomUUID(), kojo, office.product(1_000),
        )

        // The other way round: recorded by hand first.
        office.rows(admin, BY_TRANSFER, UUID.randomUUID(), contract, 1_000L, "BNK-2")
        office.refused(admin, "BNK-2 is already on another payment", BY_TRANSFER, UUID.randomUUID(), contract, 1_000L, "BNK-2")
        report("S-1" to 1_000L, month = monthsFrom(-1))
        decide(line("S-1", 1_000), count = true, note = "Late money")
        refusedPaid("GHS 10.00 of it is already recorded", line("S-1", 1_000), total = 1_999, reference = "BNK-2")
        markPaid(line("S-1", 1_000), total = 2_000, reference = "BNK-2")
        assertBooksAgree()
    }

    @Test
    fun `by hand, a payroll transfer goes on each contract once`() {
        val (first, second) = List(2) { contract(esi, 390_000, months = 12) }
        report("S-1" to 65_000L)
        markPaid(line("S-1", 65_000), total = 80_000)
        // Two admins with the same bank statement, or one who tries again after a lost answer.
        val answers = together(
            { office.rows(admin, BY_TRANSFER, UUID.randomUUID(), first, 3_500L, "BNK-1") },
            { office.rows(admin, BY_TRANSFER, UUID.randomUUID(), first, 3_500L, " bnk-1") },
        )
        val refused = answers.filterIsInstance<SQLException>().map { it.message.orEmpty() }
        assertEquals(1, refused.size, "$answers")
        assertTrue("GHS 35.00 of this transfer is already recorded by hand on this contract" in refused.single(), refused.single())
        office.rows(admin, BY_TRANSFER, UUID.randomUUID(), second, 3_500L, "BNK-1") // the rest is for the other one
        assertEquals("708000", office.value("SELECT sum(remaining_balance) FROM hire_purchase_contracts"))
        assertBooksAgree()
    }

    @Test
    fun `a transfer has one total, and only a correction with a reason changes it`() {
        contract(esi, 390_000, months = 12)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 32_500L, "123" to 3_000L)
        markPaid(line("S-1", 32_500), total = 400_000) // one zero too many
        val before = everything()
        refusedPaid("this transfer was recorded with GHS 4,000.00 before", line("123", 3_000), total = 40_000)
        fun refusedCorrection(
            reason: String, total: Long?, why: String? = "Typed wrong", reference: String = "BNK-1", from: Long? = 400_000,
        ) = office.refused(admin, reason, CORRECT, reference, from, total, why)
        refusedCorrection("say why", 40_000, why = " ")
        refusedCorrection("GHS 325.00 of this transfer is already recorded", 32_499)
        refusedCorrection("GHS 325.00 of this transfer is already recorded", null)
        refusedCorrection("no payroll money has transaction number BNK-2", 40_000, reference = "BNK-2")
        refusedCorrection("this transfer is recorded with GHS 4,000.00 now", 40_000, from = 390_000)
        refusedCorrection("this transfer is recorded with GHS 4,000.00 now", 40_000, from = null)
        assertEquals(before, everything())

        repeat(2) { office.rows(admin, CORRECT, " bnk-1 ", 400_000L, 40_000L, "Typed wrong") }
        // Somebody else looked at the bank again. The first request, sent once more, doesn't undo that.
        office.rows(admin, CORRECT, "BNK-1", 40_000L, 39_000L, "The bank took a fee")
        refusedCorrection("this transfer is recorded with GHS 390.00 now", 40_000)
        markPaid(line("123", 3_000), total = 39_000)
        assertEquals(
            listOf(
                listOf("BNK-1", "400000", "40000", "Typed wrong", admin.toString()),
                listOf("BNK-1", "40000", "39000", "The bank took a fee", admin.toString()),
            ),
            office.rows(
                """
                SELECT details->>'reference', details->>'from', details->>'to', details->>'reason', actor_id
                  FROM audit_log WHERE action = 'payroll.transfer_corrected' ORDER BY seq
                """.trimIndent(),
            ),
        )
        assertBooksAgree()
    }

    @Test
    fun `money that was recorded is still the answer after the transfer was corrected`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        val (line, request) = line("S-1", 32_500) to UUID.randomUUID()
        markPaid(line, total = 400_000, request = request)
        office.rows(admin, CORRECT, "BNK-1", 400_000L, 40_000L, "One zero too many")
        val before = everything()
        markPaid(line, total = 400_000, request = request) // the first answer got lost
        assertEquals(before, everything())
    }

    @Test
    fun `counting a line needs a reason, a customer who exists and money`() {
        contract(esi, 390_000, months = 12)
        report("X-9" to 32_500L, "S-1" to 0L)
        val line = line("X-9", 32_500)
        refusedDecision("say why", line, count = true, note = " ", customer = esi)
        refusedDecision("choose the customer first", line, count = true)
        refusedDecision("customer not found", line, count = true, customer = UUID.randomUUID())
        refusedDecision("nothing was deducted", line("S-1", 0), count = true)
        decide(line, count = true, note = "Her old staff number", customer = esi)
        markPaid(line, total = 32_500)
        assertEquals("32500", received(esi))
    }

    @Test
    fun `whatever the reports say, the books agree`() {
        val random = Random(20261222)
        val staff = (1..15).map { number ->
            "R$number".also { staffNumber ->
                val customer = office.customer(staffNumber, "Random $number")
                repeat(1 + random.nextInt(3)) { contract(customer, 100L + random.nextInt(40_000), 1 + random.nextInt(9)) }
            }
        }
        repeat(4) { round ->
            val reported = monthsFrom(-round)
            report(*staff.map { it to 1L + random.nextInt(9_000) }.toTypedArray(), month = reported)
            val counted = office.rows(
                "SELECT l.line_id, l.amount FROM payroll_report_lines l JOIN payroll_reports r USING (report_id) WHERE r.deduction_month = ?",
                reported,
            ).filter { (line, _) ->
                runCatching { decide(UUID.fromString(line), count = true, note = "Random") }
                    .onFailure { check("owes only" in it.message.orEmpty()) { "${it.message}" } }.isSuccess
            }
            assertTrue(counted.isNotEmpty())
            markPaid(
                *counted.map { UUID.fromString(it[0]) }.toTypedArray(),
                total = counted.sumOf { it[1]!!.toLong() }, reference = "BNK-$round",
            )
            assertBooksAgree()
        }
    }

    // ------------------------------------------------------------------
    // Two at once
    // ------------------------------------------------------------------

    @Test
    fun `two admins with the same report and the same money count it once`() {
        contract(esi, 390_000, months = 12)
        val other = office.person("Kofi Admin", "admin")
        assertEquals(
            listOf(listOf("0", "1", "32500", "0"), listOf("1", "0", "0", "0")),
            together({ report("S-1" to 32_500L) }, { report("S-1" to 32_500L, by = other) }).sortedBy { it.toString() },
        )
        val line = line("S-1", 32_500)
        val answers = together({ markPaid(line, total = 32_500) }, { markPaid(line, total = 32_500, by = other) })
        assertEquals(1, answers.count { it is SQLException && "the list has changed" in it.message.orEmpty() }, "$answers")
        assertEquals("32500", received(esi))
        assertBooksAgree()
    }

    @Test
    fun `payroll money, a payment by hand and a new contract for one customer don't block each other`() {
        val contract = contract(esi, 390_000, months = 12)
        repeat(8) { round ->
            report("S-1" to 100L + round, month = monthsFrom(-1 - round))
            val line = line("S-1", 100L + round)
            decide(line, count = true, note = "Late money")
            val answers = together(
                { markPaid(line, total = 100L + round, reference = "BNK-$round") },
                { office.rows(admin, BY_HAND, UUID.randomUUID(), contract, 1L) },
                { contract(esi, 12_000, months = 12) },
            )
            assertEquals(emptyList(), answers.filterIsInstance<SQLException>().map { it.message })
        }
        assertBooksAgree()
    }

    @Test
    fun `a contract made while payroll money is recorded takes no part in it`() {
        val old = contract(esi, 390_000, months = 12)
        report("S-1" to 33_500L)
        val line = line("S-1", 33_500)
        decide(line, count = true, note = "GHS 10.00 extra")
        // Locked out of turn, the new contract could have made two admins wait for each other.
        val (new, marked) = office.signedIn(admin) { conn ->
            conn.autoCommit = false
            val new = conn.createStatement().use { st ->
                st.executeQuery(
                    """
                    SELECT public.admin_create_hire_purchase_contract(
                      gen_random_uuid(), '$esi', '${office.product(12_000)}', 1, NULL, 0, 'cash', NULL, 12, $START, 12000)
                    """.trimIndent(),
                ).use { it.next(); UUID.fromString(it.getString(1)) }
            }
            val marking = CompletableFuture.supplyAsync { runCatching { markPaid(line, total = 33_500) } }
            repeat(100) {
                if (office.value(WAITING_TO_MARK) == "0") Thread.sleep(100)
            }
            check(office.value(WAITING_TO_MARK) == "1") { "the month's row is in use, so this should wait" }
            conn.commit()
            conn.autoCommit = true
            new to marking.get()
        }
        marked.getOrThrow()
        assertEquals(
            listOf("0", "33500"),
            listOf(new, old).map {
                office.value("SELECT coalesce(sum(amount), 0) FROM hire_purchase_receipts JOIN payments USING (payment_id) WHERE contract_id = ?", it)
            },
        )
        assertBooksAgree()
    }

    @Test
    fun `one transfer recorded as payroll and by hand at the same moment counts once`() {
        val contract = contract(esi, 390_000, months = 12)
        repeat(8) { round ->
            report("S-1" to 1_000L + round, month = monthsFrom(-1 - round))
            val line = line("S-1", 1_000L + round)
            decide(line, count = true, note = "Late money")
            val answers = together(
                { markPaid(line, total = 1_000L + round, reference = "BNK-$round") },
                { office.rows(admin, BY_TRANSFER, UUID.randomUUID(), contract, 1_000L + round, "BNK-$round") },
            )
            val refused = answers.filterIsInstance<SQLException>().map { it.message.orEmpty() }
            assertEquals(1, refused.size, "$answers")
            assertTrue("this transfer is not recorded yet" in refused.single() || "already recorded" in refused.single(), refused.single())
        }
        assertBooksAgree()
    }

    // ------------------------------------------------------------------
    // Who may do what
    // ------------------------------------------------------------------

    @Test
    fun `a manager reads hire purchase and payroll, and a cashier sees none of it`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)
        val cashier = office.person("Kwame Cashier", "cashier")
        val left = office.person("Former Manager", "manager", active = false)
        for (table in listOf(
            "customers", "hire_purchase_contracts", "hire_purchase_payments", "hire_purchase_receipts",
            "hire_purchase_allocations", "hp_settings", "payroll_deductions", "payroll_reports", "payroll_report_lines",
            "payroll_receipts", "hire_purchase_overview", "payroll_month_overview",
        )) {
            fun seenBy(person: UUID) = office.value(person, "SELECT count(*) > 0 FROM public.$table")
            assertEquals(listOf("true", "true", "false", "false"), listOf(admin, manager, cashier, left).map(::seenBy), table)
            office.refused(null, "permission denied", "SELECT count(*) FROM public.$table", role = "anon")
        }
    }

    @Test
    fun `only an admin decides or records, and a manager can add a note`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 20_000L)
        val line = line("S-1", 20_000)
        val cashier = office.person("Kwame Cashier", "cashier")
        val before = everything()
        for (person in listOf(manager, cashier)) {
            for (attempt in listOf(
                "SELECT public.admin_preview_payroll_report('$month', '[]')",
                "SELECT public.admin_import_payroll_report(gen_random_uuid(), '$month', 'x', '[]')",
                "SELECT public.admin_resolve_payroll_line('$line', true, 'mine')",
                "SELECT public.admin_discard_payroll_report(gen_random_uuid(), 'mine')",
                "SELECT public.admin_mark_payroll_paid(gen_random_uuid(), '{$line}', public.shop_today(), 'B', 20000)",
                "SELECT public.admin_correct_payroll_transfer('B', 1, 20000, 'mine')",
            )) {
                office.refused(person, "only an admin", attempt)
                office.refused(null, "permission denied", attempt, role = "anon")
            }
        }
        // Not even an admin writes around the functions.
        for (attempt in listOf(
            "UPDATE public.payroll_deductions SET status = 'paid' RETURNING 1",
            "UPDATE public.payroll_report_lines SET state = 'matched' RETURNING 1",
            "DELETE FROM public.payroll_reports RETURNING 1",
            "INSERT INTO public.payroll_receipts SELECT * FROM public.payroll_receipts RETURNING 1",
        )) {
            office.refused(admin, "permission denied", attempt)
        }
        assertEquals(before, everything())

        office.refused(cashier, "only a manager or an admin", NOTE, line, "Mine")
        office.rows(manager, NOTE, line, "Accounts say GHS 200 this month")
        assertEquals("Accounts say GHS 200 this month", office.value("SELECT note FROM payroll_report_lines"))
        decide(line, count = true, note = null) // the manager's note is the reason
        office.refused(manager, "only a line that waits for a decision takes a note", NOTE, line, "Later")
    }

    @Test
    fun `every step is in the activity log, with who did it`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 100L)
        office.rows(manager, NOTE, line("S-1", 100), "Please check")
        decide(line("S-1", 100), count = false, note = "Not ours")
        discard("Wrong file")
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)
        assertEquals(
            listOf(
                "payroll.report_imported" to admin, "payroll.line_noted" to manager, "payroll.line_set_aside" to admin,
                "payroll.report_discarded" to admin, "payroll.report_imported" to admin,
                "hp.payment_recorded" to admin, "payroll.money_received" to admin,
            ),
            office.rows("SELECT action, actor_id FROM audit_log WHERE action LIKE 'payroll.%' OR action = 'hp.payment_recorded' ORDER BY seq")
                .map { it[0] to UUID.fromString(it[1]) },
        )
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    /** A contract with no interest, tax or deposit: every month is price / months, and the first is due this month. */
    private fun contract(customer: UUID, price: Long, months: Int): UUID = UUID.fromString(
        office.value(
            admin,
            "SELECT public.admin_create_hire_purchase_contract(?, ?, ?, 1, NULL, 0, 'cash', NULL, ?, $START, ?)",
            UUID.randomUUID(), customer, office.product(price), months, price,
        ),
    )

    /** Moves everything this customer owes one month back, as if a month went by. */
    private fun aMonthEarlier(customer: UUID) {
        office.run(
            """
            UPDATE hire_purchase_payments i SET due_date = (i.due_date - interval '1 month')::date
              FROM hire_purchase_contracts c WHERE c.contract_id = i.contract_id AND c.customer_id = ?
            """.trimIndent(),
            customer,
        )
        office.run("UPDATE payroll_deductions SET deduction_month = 'old ' || deduction_month WHERE customer_id = ?", customer)
        office.run(
            """
            UPDATE payroll_deductions SET deduction_month =
                   to_char(to_date(substr(deduction_month, 5), 'YYYY-MM') - interval '1 month', 'YYYY-MM')
             WHERE customer_id = ?
            """.trimIndent(),
            customer,
        )
    }

    private fun monthsFrom(count: Int): String =
        office.value("SELECT to_char(to_date(?, 'YYYY-MM') + make_interval(months => ?), 'YYYY-MM')", month, count)!!

    private fun json(vararg lines: Pair<String, Long>) =
        lines.joinToString(",", "[", "]") { (staff, amount) -> """{"staff_number":"$staff","full_name":"Name","amount":$amount}""" }

    /** Already there, matched, the sum matched, for review. */
    private fun report(
        vararg lines: Pair<String, Long>, month: String = this.month, request: UUID = UUID.randomUUID(), by: UUID = admin,
    ): List<String?> = office.rows(
        by, "SELECT x->>'already', x->>'matched', x->>'matched_amount', x->>'review' FROM ($IMPORT) t(x)", request, month, json(*lines),
    ).single()

    private fun refusedReport(
        reason: String, vararg lines: Pair<String, Long>, month: String = this.month, request: UUID = UUID.randomUUID(),
    ) {
        office.refused(admin, reason, IMPORT, request, month, json(*lines))
    }

    private fun discard(reason: String, of: UUID? = null) {
        if (of == null) office.rows(admin, DISCARD, reason) else office.rows(admin, DISCARD_OF, of, reason)
    }

    private fun decide(line: UUID, count: Boolean, note: String?, customer: UUID? = null) {
        office.rows(admin, DECIDE, line, count, note, customer)
    }

    private fun refusedDecision(reason: String, line: UUID, count: Boolean, note: String? = "Because", customer: UUID? = null) {
        office.refused(admin, reason, DECIDE, line, count, note, customer)
    }

    private fun paidSql(on: String) = "SELECT public.admin_mark_payroll_paid(?, ?::uuid[], $on, ?, ?)"

    /** [total] is the whole bank transfer, as the bank shows it. */
    private fun markPaid(
        vararg lines: UUID, total: Long, request: UUID = UUID.randomUUID(), reference: String = "BNK-1", by: UUID = admin,
    ) {
        office.rows(by, paidSql("public.shop_today()"), request, lines.joinToString(",", "{", "}"), reference, total)
    }

    private fun refusedPaid(
        reason: String, vararg lines: UUID, total: Long, request: UUID = UUID.randomUUID(), reference: String = "BNK-1",
        on: String = "public.shop_today()",
    ) {
        office.refused(admin, reason, paidSql(on), request, lines.joinToString(",", "{", "}"), reference, total)
    }

    /** Staff number, amount, state and reason of every line, in the order they came. */
    private fun lines(): List<List<String?>> = office.rows(
        """
        SELECT trim(l.staff_number), l.amount, l.state, l.reason
          FROM payroll_report_lines l JOIN payroll_reports r USING (report_id)
         ORDER BY r.imported_at, l.staff_number COLLATE "C", l.amount::text
        """.trimIndent(),
    )

    /** The newest line with this staff number and amount. */
    private fun line(staffNumber: String, amount: Long): UUID = UUID.fromString(
        office.value(
            """
            SELECT l.line_id FROM payroll_report_lines l JOIN payroll_reports r USING (report_id)
             WHERE l.staff_number = ? AND l.amount = ? ORDER BY r.imported_at DESC LIMIT 1
            """.trimIndent(),
            staffNumber, amount,
        ),
    )

    private fun state(line: UUID) = office.value("SELECT state FROM payroll_report_lines WHERE line_id = ?", line)

    /** Planned for this month, still due, received through payroll, and how it stands. */
    private fun month(customer: UUID): List<String?> = office.rows(
        admin,
        "SELECT amount, due, received_amount, state FROM payroll_month_overview WHERE customer_id = ? AND deduction_month = ?",
        customer, month,
    ).single()

    private fun months(customer: UUID): List<Long> = office.rows(
        "SELECT amount FROM payroll_deductions WHERE customer_id = ? ORDER BY deduction_month", customer,
    ).map { it.single()!!.toLong() }

    private fun received(customer: UUID) =
        office.value("SELECT total_payroll_deductions FROM customer_purchase_summary WHERE customer_id = ?", customer)

    /** Paid out of due, and the status, by due date and then the size. */
    private fun instalments(customer: UUID): List<String?> = office.rows(
        """
        SELECT i.paid_amount || '/' || i.amount || ' ' || i.status
          FROM hire_purchase_payments i JOIN hire_purchase_contracts c USING (contract_id)
         WHERE c.customer_id = ? ORDER BY i.due_date, i.amount
        """.trimIndent(),
        customer,
    ).map { it.single() }

    /** Every row that has to do with money, and the activity log, as one value. */
    private fun everything(): String? = office.value(
        listOf(
            "sales", "payments", "hire_purchase_contracts", "hire_purchase_payments", "hire_purchase_receipts",
            "hire_purchase_allocations", "payroll_deductions", "payroll_reports", "payroll_report_lines", "payroll_receipts",
            "audit_log",
        ).joinToString(" UNION ALL ", "SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (", ") t") { "SELECT t::text AS x FROM $it t" },
    )

    /**
     * Contracts, instalments, the split between them, payments, report lines, months
     * and the customer list are six ways to say the same: nobody may disagree.
     */
    private fun assertBooksAgree() {
        val payroll = "SELECT coalesce(sum(amount), 0) FROM payments WHERE method = 'payroll_deduction' AND status = 'confirmed'"
        val wrong = mapOf(
            "contracts whose balance isn't what their instalments owe" to
                """
                SELECT count(*) FROM hire_purchase_contracts c WHERE remaining_balance <> (
                  SELECT sum(amount - paid_amount - waived_amount) FROM hire_purchase_payments i WHERE i.contract_id = c.contract_id)
                """,
            "instalments paid with something else than payments" to
                """
                SELECT count(*) FROM hire_purchase_payments i WHERE paid_amount <> (
                  SELECT coalesce(sum(a.amount), 0) FROM hire_purchase_allocations a WHERE a.hp_payment_id = i.hp_payment_id)
                """,
            "paid lines without exactly that payment" to
                """
                SELECT count(*) FROM payroll_report_lines l WHERE (CASE state WHEN 'paid' THEN amount ELSE 0 END) <> (
                  SELECT coalesce(sum(p.amount), 0) FROM hire_purchase_receipts r JOIN payments p USING (payment_id)
                   WHERE r.payroll_line_id = l.line_id)
                """,
            "months that aren't what their instalments add up to" to
                """
                SELECT count(*) FROM payroll_deductions d WHERE amount <> (
                  SELECT coalesce(sum(i.amount), 0) FROM hire_purchase_payments i WHERE i.deduction_id = d.deduction_id)
                """,
            "instalments on the wrong customer's month" to
                """
                SELECT count(*) FROM hire_purchase_payments i JOIN hire_purchase_contracts c USING (contract_id)
                  LEFT JOIN payroll_deductions d USING (deduction_id)
                 WHERE (d.customer_id, d.deduction_month) IS DISTINCT FROM (c.customer_id, to_char(i.due_date, 'YYYY-MM'))
                """,
            "payroll payments the bank receipts don't know" to "SELECT ($payroll) - coalesce(sum(total), 0) FROM payroll_receipts",
            "bank transfers that brought in more than the bank shows" to
                """
                SELECT count(*) FROM payroll_receipts r WHERE transfer_total < (
                  SELECT sum(p.amount) FROM payments p
                   WHERE p.method IN ('bank_transfer', 'payroll_deduction') AND upper(p.provider_ref) = upper(r.reference))
                """,
            "payroll payments the months don't know" to "SELECT ($payroll) - coalesce(sum(received_amount), 0) FROM payroll_deductions",
            "payroll payments the customer list doesn't know" to
                "SELECT ($payroll) - coalesce(sum(total_payroll_deductions), 0) FROM customer_purchase_summary",
        )
        for ((what, sql) in wrong) assertEquals("0", office.value(sql.trimIndent()), what)
    }

    private companion object {
        /** A contract that starts here has its first instalment due this month. */
        const val START = "(public.shop_today() - interval '1 month')::date"
        const val IMPORT = "SELECT public.admin_import_payroll_report(?, ?, 'report.csv', ?::jsonb)"
        const val DISCARD = "SELECT public.admin_discard_payroll_report((SELECT report_id FROM payroll_reports WHERE discarded_at IS NULL), ?)"
        const val DISCARD_OF = "SELECT public.admin_discard_payroll_report((SELECT report_id FROM payroll_report_lines WHERE line_id = ?), ?)"
        const val DECIDE = "SELECT public.admin_resolve_payroll_line(?, ?, ?, ?)"
        const val CORRECT = "SELECT public.admin_correct_payroll_transfer(?, ?, ?, ?)"
        const val WAITING_TO_MARK =
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%admin_mark_payroll_paid%' AND pid <> pg_backend_pid()"
        const val NOTE = "SELECT public.office_note_payroll_line(?, ?)"
        const val BY_HAND = "SELECT public.admin_record_hp_payment(?, ?, ?, 'cash', NULL, public.shop_today())"
        const val BY_TRANSFER = "SELECT public.admin_record_hp_payment(?, ?, ?, 'bank_transfer', ?, public.shop_today())"
    }
}
