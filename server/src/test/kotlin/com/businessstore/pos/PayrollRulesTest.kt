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
        val answer = report(*file, request = request)
        assertEquals(listOf("0", "1", "32500", "3"), answer)
        markPaid(line("S-1", 32_500), total = 32_500)
        val before = everything()

        assertEquals(answer, report(*file, request = request), "the same request gets its first answer")
        assertEquals(listOf("4", "0", "0", "0"), report(*file.reversedArray()), "a new request, the lines in another order")
        assertEquals(before, everything())
    }

    @Test
    fun `an import that is sent again gets its first answer, whatever was imported since`() {
        contract(esi, 390_000, months = 12)
        val request = UUID.randomUUID()
        val answer = report("S-1" to 32_000L, request = request)
        report("S-1" to 32_500L) // another admin has the corrected report already
        val before = everything()
        assertEquals(answer, report("S-1" to 32_000L, request = request))
        assertEquals(before, everything())

        refusedReport("this request already imported a different report", "S-1" to 32_500L, request = request)
        discard("The wrong file", of = line("S-1", 32_000))
        refusedReport("this report was discarded since", "S-1" to 32_000L, request = request)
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
        assertEquals(listOf("32500", "500", "32000", "part_paid"), month(esi))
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

        assertEquals(listOf("32500", "0", "32500", "paid"), month(esi))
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
        assertEquals(listOf("32500", "12500", "20000", "part_paid"), month(esi))
        assertEquals(listOf("20000/32500 pending", "0/32500 pending"), instalments(esi).take(2))
        assertBooksAgree()
    }

    @Test
    fun `a month is part paid until the money covers what was due`() {
        val contract = contract(esi, 390_000, months = 12)
        report("S-1" to 20_000L)
        decide(line("S-1", 20_000), count = true, note = "Only GHS 200 was deducted")
        assertEquals("processed, matched", standing(esi))
        markPaid(line("S-1", 20_000), total = 20_000)
        assertEquals("part_paid, part_paid", standing(esi))

        byHand(contract, 12_499)
        assertEquals("part_paid, part_paid", standing(esi), "one pesewa is still due")
        val last = byHand(contract, 1)
        assertEquals("paid, paid", standing(esi))
        reverse(last)
        assertEquals("part_paid, part_paid", standing(esi), "that pesewa never came")
        office.rows(admin, WAIVE, UUID.randomUUID(), contract, "Not worth a letter")
        assertEquals("paid, paid", standing(esi), "a waived pesewa isn't due any more")
        assertEquals(listOf("32500", "0", "20000", "paid"), month(esi), "and isn't received")
        assertBooksAgree()
    }

    @Test
    fun `a month that was paid is part paid again once more is due in it`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)
        assertEquals("paid, paid", standing(esi))
        contract(esi, 6_000, months = 2) // its first instalment is due the same month
        assertEquals("part_paid, part_paid", standing(esi))
        assertEquals(listOf("35500", "3000", "32500", "part_paid"), month(esi))
        assertBooksAgree()
    }

    @Test
    fun `with one line paid and another one waiting, the month is part paid`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 5_000L, "S-1" to 27_500L)
        val (first, second) = listOf(5_000L, 27_500L).map { line("S-1", it) }.onEach { decide(it, count = true, note = "Two deductions") }
        markPaid(first, total = 32_500)
        assertEquals("part_paid, part_paid", standing(esi))
        markPaid(second, total = 32_500)
        assertEquals("paid, paid", standing(esi))
        assertBooksAgree()
    }

    @Test
    fun `a part paid month still shows a line waiting for a decision`() {
        contract(esi, 6_000, months = 2)
        report("S-1" to 2_000L)
        decide(line("S-1", 2_000), count = true, note = "Only GHS 20 was deducted")
        markPaid(line("S-1", 2_000), total = 2_000)
        assertEquals("part_paid, part_paid", standing(esi))

        report("S-1" to 2_500L)
        assertEquals("part_paid, review", standing(esi), "the month has money, but a decision waits")
        decide(line("S-1", 2_500), count = false, note = "Still GHS 20")
        assertEquals("part_paid, part_paid", standing(esi))
        assertBooksAgree()
    }

    @Test
    fun `a paid month still shows a line waiting for a decision`() {
        contract(esi, 6_000, months = 2)
        report("S-1" to 3_000L)
        markPaid(line("S-1", 3_000), total = 3_000)
        assertEquals("paid, paid", standing(esi))

        report("S-1" to 3_500L)
        assertEquals("paid, review", standing(esi), "the month has money, but a decision waits")
        decide(line("S-1", 3_500), count = false, note = "The first report was right")
        assertEquals("paid, paid", standing(esi))
        assertBooksAgree()
    }

    @Test
    fun `a matched month still shows a line waiting for a decision`() {
        contract(esi, 6_000, months = 2)
        report("S-1" to 1_000L, "S-1" to 2_000L)
        decide(line("S-1", 1_000), count = true, note = "GHS 10 was the deduction")
        assertEquals("processed, review", standing(esi), "a decision waits even though one line is matched")
        decide(line("S-1", 2_000), count = false, note = "Not deducted")
        assertEquals("processed, matched", standing(esi))
        assertBooksAgree()
    }

    @Test
    fun `a waiting line with no monthly row yet still shows as review once the month is matched or paid`() {
        office.value(
            admin,
            "SELECT public.admin_create_hire_purchase_contract(?, ?, ?, 1, NULL, ?, 'cash', NULL, ?, public.shop_today(), ?)",
            UUID.randomUUID(), esi, office.product(6_000), 0, 2, 6_000,
        )
        report("S-1" to 1_000L, "S-1" to 2_000L)
        val waiting = line("S-1", 2_000)
        assertEquals("review", state(waiting))
        assertEquals(
            "", office.value("SELECT coalesce(deduction_id::text, '') FROM payroll_report_lines WHERE line_id = ?", waiting),
            "no monthly row existed when it was imported",
        )
        decide(line("S-1", 1_000), count = true, note = "GHS 10 was the deduction")
        assertEquals("processed, review", standing(esi), "the waiting line still shows while the month is matched")
        markPaid(line("S-1", 1_000), total = 1_000)
        assertEquals("paid, review", standing(esi), "and when the month is paid")
        assertBooksAgree()
    }

    @Test
    fun `a waiting line under a staff number that is known later shows as review on that customer's month`() {
        report("S-9" to 3_000L)
        val waiting = line("S-9", 3_000)
        assertEquals("review", state(waiting))
        assertEquals(
            "", office.value("SELECT coalesce(customer_id::text, '') FROM payroll_report_lines WHERE line_id = ?", waiting),
            "no customer had that staff number when it was imported",
        )
        val late = office.customer("S-9", "Late Customer")
        contract(late, 6_000, months = 1)
        assertEquals("pending, review", standing(late), "the line still waits and may be this customer's")
        assertBooksAgree()
    }

    @Test
    fun `money paid by hand lowers what is due, and the month still waits for the report`() {
        val contract = contract(esi, 390_000, months = 12)
        byHand(contract, 10_000)
        assertEquals(listOf("32500", "22500", "0", "expected"), month(esi))
        assertEquals(listOf("0", "1", "22500", "0"), report("S-1" to 22_500L))
        markPaid(line("S-1", 22_500), total = 22_500)
        assertEquals(listOf("32500", "0", "22500", "paid"), month(esi), "together they cover it")
        assertBooksAgree()
    }

    @Test
    fun `reversing money paid by hand leaves payroll money on its own month`() {
        val contract = contract(esi, 6_000, months = 2)
        aMonthEarlier(esi) // GHS 30.00 last month and GHS 30.00 this month
        report("S-1" to 3_000L)
        markPaid(line("S-1", 3_000), total = 3_000)
        assertEquals(listOf("0/3000 pending", "3000/3000 paid"), instalments(esi))
        val payment = byHand(contract, 3_000)
        assertEquals(listOf("3000/3000 paid", "3000/3000 paid"), instalments(esi))
        reverse(payment)
        assertEquals(listOf("0/3000 pending", "3000/3000 paid"), instalments(esi))
        assertEquals("paid, paid", standing(esi))
        assertBooksAgree()
    }

    @Test
    fun `a reversed deposit is owed, but not in any payroll month`() {
        val contract = contract(esi, 6_000, months = 2, deposit = 1_000)
        reverse(office.value("SELECT payment_id FROM hire_purchase_receipts WHERE contract_id = ?", contract)!!)
        assertEquals(listOf(2_500L, 2_500L), months(esi), "the employer was never asked for it")
        assertEquals(listOf("2500", "2500", "0", "expected"), month(esi))
        assertEquals("6000", office.value("SELECT remaining_balance FROM hire_purchase_contracts"))
        assertEquals(listOf("0", "1", "2500", "0"), report("S-1" to 2_500L), "still exactly what is due")
        assertBooksAgree()
    }

    @Test
    fun `reversing a deposit opens no month that was already covered`() {
        val contract = contract(esi, 6_000, months = 2, deposit = 1_000)
        val deposit = office.value("SELECT payment_id FROM hire_purchase_receipts")!!
        byHand(contract, 500)
        report("S-1" to 2_000L)
        markPaid(line("S-1", 2_000), total = 2_000)
        assertEquals(listOf("2500", "0", "2000", "paid"), month(esi))

        reverse(deposit)
        assertEquals(listOf("2500", "0", "2000", "paid"), month(esi), "the customer owes the deposit, not the employer")
        assertEquals(listOf("0/1000 pending", "2500/2500 paid", "0/2500 pending"), instalments(esi))
        byHand(contract, 1_000)
        assertEquals(listOf("1000/1000 paid", "2500/2500 paid", "0/2500 pending"), instalments(esi))
        assertBooksAgree()
    }

    @Test
    fun `payroll money can't be reversed like money paid by hand`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)
        val before = everything()
        office.refused(
            admin, "this money came off the salary, so it can't be reversed here",
            REVERSE, UUID.randomUUID(), office.value("SELECT payment_id FROM hire_purchase_receipts"), "Wrong person",
        )
        assertEquals(before, everything())
    }

    // ------------------------------------------------------------------
    // Taking payroll money back (migration 0015)
    // ------------------------------------------------------------------

    @Test
    fun `a line recorded by mistake is taken back with every payment it made`() {
        contract(esi, 6_000, months = 2)
        contract(esi, 8_000, months = 2)
        report("S-1" to 7_500L) // 30.00 and 40.00 for this month, and 5.00 that goes on to the next one
        val line = line("S-1", 7_500)
        decide(line, count = true, note = "They took more")
        markPaid(line, total = 10_000)
        assertEquals(listOf("7000", "0", "7500", "paid"), month(esi))
        fun payments() =
            office.rows("SELECT p::text, r::text FROM payments p JOIN hire_purchase_receipts r USING (payment_id) ORDER BY payment_id")
        val before = payments()
        assertEquals(2, before.size)

        takeBack(line, " It was for March ")
        assertEquals(before, payments(), "the payments, and who recorded them, stay as they were")
        assertEquals("2", office.value("SELECT count(*) FROM hire_purchase_reversals WHERE reason = 'It was for March'"))
        assertEquals(listOf("7000", "7000", "0", "review"), month(esi))
        assertEquals(listOf("0/3000 pending", "0/4000 pending", "0/3000 pending", "0/4000 pending"), instalments(esi))
        assertEquals("14000", office.value("SELECT sum(remaining_balance) FROM hire_purchase_contracts"))
        assertEquals("0", received(esi))
        assertEquals(listOf(listOf("S-1", "7500", "review", "its money was taken back: It was for March")), lines())
        assertEquals(
            listOf(admin.toString(), line.toString(), "7500", "BNK-1", "2", "It was for March"),
            office.row(
                """
                SELECT actor_id, entity_id, details->>'amount', details->>'reference', jsonb_array_length(details->'payments'), details->>'reason'
                  FROM audit_log WHERE action = 'payroll.line_taken_back'
                """.trimIndent(),
            ),
        )
        assertBooksAgree()
    }

    @Test
    fun `its money can be recorded once more, for the right customer and from the same transfer`() {
        contract(esi, 6_000, months = 2)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 3_000L)
        val line = line("S-1", 3_000)
        markPaid(line, total = 3_000) // the transfer brought in nothing else
        takeBack(line, "The accounts office mixed them up")
        decide(line, count = true, note = "It is Kojo's", customer = kojo)
        markPaid(line, total = 3_000)
        assertEquals(listOf("3000", "3000", "0", "missing"), month(esi))
        assertEquals(listOf("3000", "0", "3000", "paid"), month(kojo))
        assertBooksAgree()

        // Back to the first one: the same line pays the same contract again.
        takeBack(line, "It was right before")
        decide(line, count = true, note = "It is Esi's", customer = esi)
        markPaid(line, total = 3_000)
        assertEquals(listOf("3000", "0", "3000", "paid"), month(esi))
        assertEquals(listOf("3000", "3000", "0", "missing"), month(kojo))
        assertEquals("3", office.value("SELECT count(*) FROM payments"))
        assertBooksAgree()
    }

    @Test
    fun `what came later pays what the line had paid, and a finished contract is open again`() {
        val contract = contract(esi, 6_000, months = 2)
        report("S-1" to 3_000L)
        val line = line("S-1", 3_000)
        markPaid(line, total = 3_000)
        byHand(contract, 3_000)
        assertEquals("completed", office.value("SELECT status FROM hire_purchase_contracts"))
        takeBack(line, "It never arrived")
        assertEquals(listOf("3000/3000 paid", "0/3000 pending"), instalments(esi))
        assertEquals("active", office.value("SELECT status FROM hire_purchase_contracts"))
        assertEquals(listOf("3000", "0", "0", "review"), month(esi))
        assertBooksAgree()
    }

    @Test
    fun `only the line that is taken back changes, and what it had replaced waits for a decision again`() {
        contract(esi, 6_000, months = 2)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 3_000L, "123" to 3_000L)
        report("S-1" to 2_000L)
        decide(line("S-1", 2_000), count = true, note = "The second report is right")
        markPaid(line("S-1", 2_000), line("123", 3_000), total = 5_000)
        takeBack(line("S-1", 2_000), "The first report was right")
        assertEquals("review", state(line("S-1", 2_000)))
        assertEquals("review", state(line("S-1", 3_000)))
        assertEquals("paid", state(line("123", 3_000)))
        assertEquals(listOf("3000", "0", "3000", "paid"), month(kojo))
        decide(line("S-1", 3_000), count = true, note = "The first report was right")
        markPaid(line("S-1", 3_000), total = 6_000, reference = "BNK-2")
        assertEquals(listOf("3000", "0", "3000", "review"), month(esi)) // the second report's line still waits
        decide(line("S-1", 2_000), count = false, note = "The first report was right")
        assertEquals(listOf("3000", "0", "3000", "paid"), month(esi))
        assertBooksAgree()
    }

    @Test
    fun `a take-back that arrives twice does nothing more`() {
        contract(esi, 6_000, months = 2)
        report("S-1" to 3_000L)
        val line = line("S-1", 3_000)
        markPaid(line, total = 3_000)
        val request = UUID.randomUUID()
        val seen = receiptOf(line)
        takeBack(line, "Not in the bank yet", request)
        decide(line, count = true, note = "Now it is")
        markPaid(line, total = 3_000, reference = "BNK-2")
        val before = everything()
        takeBack(line, "Not in the bank yet", request, from = seen) // late, and the money has come since
        assertEquals(before, everything())
        refusedTakeBack("this request already took back another line, or gave another reason", line, "Another reason", request)

        val other = office.person("Kofi Admin", "admin")
        val answers = together({ takeBack(line, "Wrong month") }, { takeBack(line, "Wrong month", by = other) })
        assertEquals(1, answers.count { it is SQLException && "this line is not recorded as received" in it.message.orEmpty() }, "$answers")
        assertBooksAgree()
    }

    @Test
    fun `a take-back only takes back the money that was on the page`() {
        contract(esi, 6_000, months = 2)
        contract(kojo, 6_000, months = 2)
        report("S-1" to 3_000L)
        val line = line("S-1", 3_000)
        markPaid(line, total = 3_000)
        val seen = receiptOf(line) // two admins have the page open now
        takeBack(line, "It is Kojo's")
        decide(line, count = true, note = "It is Kojo's", customer = kojo)
        markPaid(line, total = 3_000)
        val before = everything()
        office.refused(admin, "this line was recorded again meanwhile", TAKE_BACK, UUID.randomUUID(), line, seen, "It is Kojo's")
        assertEquals(before, everything())
    }

    @Test
    fun `a transfer can turn out to be smaller than what was taken back from it`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)
        takeBack(line("S-1", 32_500), "The bank shows GHS 300.00")
        correct(32_500, 30_000)
        refusedCorrection("payroll_receipts_transfer_total_check", 0, from = 30_000)

        report("S-1" to 30_000L)
        decide(line("S-1", 30_000), count = true, note = "That is what came in")
        markPaid(line("S-1", 30_000), total = 30_000)
        assertEquals(listOf("32500", "2500", "30000", "review"), month(esi)) // the line that was taken back still waits
        decide(line("S-1", 32_500), count = false, note = "Only GHS 300.00 came in")
        assertEquals(listOf("32500", "2500", "30000", "part_paid"), month(esi))
        refusedCorrection("GHS 300.00 of this transfer is already recorded", 29_999, from = 30_000)
        assertBooksAgree()
    }

    @Test
    fun `once no payroll money is left on it, a transaction number goes on one payment like any other`() {
        val (first, second) = List(2) { contract(esi, 390_000, months = 12) }
        report("S-1" to 65_000L)
        val line = line("S-1", 65_000)
        markPaid(line, total = 100_000, reference = "BNK-7") // the number of a customer's own transfer
        takeBack(line, "Wrong transaction number")
        byHand(first, 10_000, "BNK-7")
        office.refused(
            admin, "transaction number BNK-7 is already on another payment",
            BY_TRANSFER, UUID.randomUUID(), second, 10_000L, "BNK-7",
        )

        // With payroll money on it, one transfer can pay both contracts, as before.
        decide(line, count = true, note = "It was right after all")
        markPaid(line, total = 100_000, reference = "BNK-7")
        byHand(second, 10_000, "BNK-7")
        assertBooksAgree()
    }

    @Test
    fun `a take-back needs an admin, a reason and a line whose money was recorded`() {
        contract(esi, 6_000, months = 2)
        report("S-1" to 3_000L, "X-9" to 100L)
        val line = line("S-1", 3_000)
        refusedTakeBack("this line is not recorded as received", line)
        markPaid(line, total = 3_000)
        val before = everything()
        refusedTakeBack("this line is not recorded as received", line("X-9", 100))
        refusedTakeBack("line not found", UUID.randomUUID())
        refusedTakeBack("say why", line, " x ")
        refusedTakeBack("this request has no ID", line, request = null)
        office.refused(manager, "only an admin", TAKE_BACK, UUID.randomUUID(), line, receiptOf(line), "Mine")
        office.refused(null, "permission denied", TAKE_BACK, UUID.randomUUID(), line, receiptOf(line), "Mine", role = "anon")
        office.refused(admin, "permission denied", "DELETE FROM public.payroll_take_backs RETURNING 1")
        office.run("UPDATE hire_purchase_contracts SET status = 'cancelled'")
        refusedTakeBack("this contract is cancelled", line)
        office.run("UPDATE hire_purchase_contracts SET status = 'active'")
        assertEquals(before, everything())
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
        refusedDecision("Esi Customer owes only GHS 60.00 in all", line("S-1", 6_001), count = true)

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
    fun `counting a line is refused with the customer's name when a contract does not add up`() {
        val stale = contract(esi, 6_000, months = 1)
        mismatched(stale, 4_000) // the balance says GHS 40; its instalment still owes GHS 60
        report("S-1" to 5_000L)
        val line = line("S-1", 5_000)
        assertEquals("review", state(line))
        val before = everything()
        val refused = office.refused(
            admin, "Esi Customer: a contract's balance does not match what its instalments still owe",
            DECIDE, line, true, "The employer deducted GHS 50", null,
        )
        assertTrue("Set it aside until the contract is corrected." in refused.message.orEmpty())
        assertEquals(before, everything())

        val noSale = contract(kojo, 6_000, months = 1)
        office.run("UPDATE hire_purchase_contracts SET sale_id = NULL WHERE contract_id = ?", noSale)
        report("00123" to 7_000L)
        val other = line("00123", 7_000)
        val beforeSale = everything()
        val refusedSale = office.refused(
            admin, "Kojo Customer: a contract has lost its sale",
            DECIDE, other, true, "The employer deducted GHS 70", null,
        )
        assertTrue("Set it aside until the contract is corrected." in refusedSale.message.orEmpty())
        assertEquals(beforeSale, everything())
    }

    @Test
    fun `money is refused when the balance is larger than the instalments and nothing is still owed`() {
        val stale = contract(esi, 6_000, months = 1)
        byHand(stale, 6_000)
        mismatched(stale, 20_000) // the balance says GHS 200; its instalments owe nothing
        report("S-1" to 20_000L)
        val line = line("S-1", 20_000)
        decide(line, count = true, note = "The contract still shows GHS 200")
        val before = everything()
        val refused = office.refused(
            admin, "Esi Customer: GHS 200.00 came in, but only GHS 0.00 can be put on the instalments",
            paidSql("public.shop_today()"), UUID.randomUUID(), "{$line}", "BNK-1", 20_000L,
        )
        assertTrue("Nothing was saved. Check the customer's contracts first; set this line aside until the contract is corrected." in refused.message.orEmpty())
        assertEquals(before, everything(), "no receipt, no paid line, no received amount")
        assertEquals("0", office.value("SELECT count(*) FROM payroll_receipts"))
        assertEquals("matched", state(line))
        assertEquals("0", received(esi))
    }

    @Test
    fun `money is refused when the instalments can only take part of the line`() {
        val current = contract(esi, 6_000, months = 1)
        val stale = contract(esi, 4_000, months = 1)
        byHand(stale, 4_000)
        mismatched(stale, 20_000) // the balance says GHS 200; its instalments owe nothing
        report("S-1" to 20_000L)
        val line = line("S-1", 20_000)
        decide(line, count = true, note = "The employer deducted GHS 200")
        val before = everything()
        office.refused(
            admin, "Esi Customer: GHS 200.00 came in, but only GHS 60.00 can be put on the instalments",
            paidSql("public.shop_today()"), UUID.randomUUID(), "{$line}", "BNK-1", 20_000L,
        )
        assertEquals(before, everything(), "the share for the other contract is rolled back too")
        assertEquals("6000", office.value("SELECT remaining_balance FROM hire_purchase_contracts WHERE contract_id = ?", current))
        assertEquals("1", office.value("SELECT count(*) FROM payments"))
        assertEquals("0", received(esi))
    }

    @Test
    fun `money is refused with the customer's name when a mismatched contract would take a share`() {
        val stale = contract(esi, 6_000, months = 1)
        mismatched(stale, 20_000) // the balance says GHS 200; its instalment still owes GHS 60
        report("S-1" to 20_000L)
        val line = line("S-1", 20_000)
        decide(line, count = true, note = "The contract still shows GHS 200")
        val before = everything()
        val refused = office.refused(
            admin, "Esi Customer: GHS 200.00 came in, but a contract's balance does not match what its instalments still owe",
            paidSql("public.shop_today()"), UUID.randomUUID(), "{$line}", "BNK-1", 20_000L,
        )
        assertTrue("Nothing was saved. Check the customer's contracts first; set this line aside until the contract is corrected." in refused.message.orEmpty())
        assertEquals(before, everything(), "no receipt, no paid line, no received amount, no share")
        assertEquals("0", office.value("SELECT count(*) FROM payroll_receipts"))
        assertEquals("matched", state(line))
        assertEquals("0", received(esi))
    }

    @Test
    fun `money is refused as a mismatch when the balance is smaller than the instalments`() {
        val stale = contract(esi, 6_000, months = 1)
        mismatched(stale, 4_000) // the balance says GHS 40; its instalment still owes GHS 60
        report("S-1" to 6_000L)
        val line = line("S-1", 6_000)
        val before = everything()
        val refused = office.refused(
            admin, "Esi Customer: GHS 60.00 came in, but a contract's balance does not match what its instalments still owe",
            paidSql("public.shop_today()"), UUID.randomUUID(), "{$line}", "BNK-1", 6_000L,
        )
        assertTrue("Nothing was saved. Check the customer's contracts first; set this line aside until the contract is corrected." in refused.message.orEmpty())
        assertEquals(before, everything(), "no receipt, no paid line, no received amount")
        assertEquals("0", received(esi))
    }

    @Test
    fun `money is refused with the customer's name when a contract has lost its sale`() {
        val stale = contract(esi, 6_000, months = 1)
        office.run("UPDATE hire_purchase_contracts SET sale_id = NULL WHERE contract_id = ?", stale)
        report("S-1" to 6_000L)
        val line = line("S-1", 6_000)
        val before = everything()
        val refused = office.refused(
            admin, "Esi Customer: GHS 60.00 came in, but a contract has lost its sale",
            paidSql("public.shop_today()"), UUID.randomUUID(), "{$line}", "BNK-1", 6_000L,
        )
        assertTrue("Nothing was saved. Check the customer's contracts first; set this line aside until the contract is corrected." in refused.message.orEmpty())
        assertEquals(before, everything(), "no receipt, no paid line, no received amount")
        assertEquals("0", received(esi))
    }

    @Test
    fun `money is refused with the customer's name when a contract has lost its sale and the line is more than is owed`() {
        val stale = contract(esi, 6_000, months = 2) // two instalments of GHS 30
        office.run("UPDATE hire_purchase_contracts SET sale_id = NULL WHERE contract_id = ?", stale)
        report("S-1" to 6_000L)
        val line = line("S-1", 6_000)
        decide(line, count = true, note = "The employer deducted GHS 60")
        office.rows(admin, WAIVE, UUID.randomUUID(), stale, "Not worth a letter") // one instalment, GHS 30
        assertEquals("3000", office.value("SELECT remaining_balance FROM hire_purchase_contracts WHERE contract_id = ?", stale))
        val before = everything()
        val refused = office.refused(
            admin, "Esi Customer: GHS 60.00 came in, but a contract has lost its sale",
            paidSql("public.shop_today()"), UUID.randomUUID(), "{$line}", "BNK-1", 6_000L,
        )
        assertTrue("Nothing was saved." in refused.message.orEmpty())
        assertEquals(before, everything(), "no receipt, no paid line, no received amount")
        assertEquals("0", received(esi))
    }

    @Test
    fun `a hand row for an ordinary sale is still counted when the month has report money`() {
        contract(esi, 6_000, months = 2)
        office.run(
            "INSERT INTO users (user_id, device_id, full_name, role, mfa_enabled, failed_attempts, is_active, created_at, updated_at) " +
                "VALUES ('cashier-1', NULL, 'Ama', 'cashier', FALSE, 0, TRUE, now(), now())",
        )
        office.run(
            "INSERT INTO sales (sale_id, device_id, receipt_number, cashier_id, currency, subtotal, discount_total, tax_total, " +
                "total, kind, status, sync_state, created_at, customer_id) " +
                "VALUES ('SALE-1', 'till-1', 'TILL1-1', 'cashier-1', 'GHS', 4000, 0, 0, 4000, 'sale', 'completed', 'synced', now(), ?)",
            esi,
        )
        office.run(
            "INSERT INTO payroll_deductions (customer_id, sale_id, amount, deduction_month, status, received_amount) " +
                "VALUES (?, 'SALE-1', 4000, ?, 'paid', 4000)",
            esi, month,
        )
        report("S-1" to 3_000L)
        markPaid(line("S-1", 3_000), total = 3_000)
        assertEquals("7000", received(esi), "an ordinary sale's hand row is a different debt from this month's instalments")
    }

    @Test
    fun `a month recorded on the phone before 0012 is not counted again once the report pays it`() {
        office.run(
            "INSERT INTO payroll_deductions (customer_id, sale_id, amount, deduction_month, status, received_amount) " +
                "VALUES (?, NULL, 5000, ?, 'paid', 5000)",
            esi, month,
        )
        office.run(
            "INSERT INTO payroll_deductions (customer_id, sale_id, amount, deduction_month, status, received_amount) " +
                "VALUES (?, NULL, 7000, ?, 'paid', 7000)",
            esi, monthsFrom(-1),
        )
        contract(esi, 6_000, months = 2)
        assertEquals("12000", received(esi), "before the report: both old rows count")
        report("S-1" to 3_000L)
        markPaid(line("S-1", 3_000), total = 3_000)
        assertEquals("10000", received(esi), "the month the report paid counts once; the older hand row still counts")
    }

    @Test
    fun `a contract's old row is still counted when its start month has a monthly row with money`() {
        val contract = contract(esi, 6_000, months = 2)
        office.run(
            "INSERT INTO payroll_deductions (customer_id, sale_id, amount, deduction_month, status, received_amount) " +
                "SELECT customer_id, sale_id, 6000, ?, 'paid', 6000 FROM hire_purchase_contracts WHERE contract_id = ?",
            month, contract,
        )
        report("S-1" to 3_000L)
        markPaid(line("S-1", 3_000), total = 3_000)
        assertEquals("9000", received(esi), "a contract's old row is money for all its earlier months, not this month's")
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
        correct(35_499, 40_000)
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
    fun `money taken back is free again on the bank transfer it came from`() {
        val contract = contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 36_000)
        val payment = byHand(contract, 3_500, "BNK-1")
        refusedCorrection("GHS 360.00 of this transfer is already recorded", 35_999, from = 36_000)
        reverse(payment)
        byHand(contract, 3_000, "BNK-1") // the same contract again, with the right amount
        office.refused(
            admin, "GHS 30.00 of this transfer is already recorded by hand on this contract",
            BY_TRANSFER, UUID.randomUUID(), contract, 500L, "BNK-1",
        )
        correct(36_000, 35_500)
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
        refusedCorrection("this request has no ID", 40_000, request = null)
        refusedCorrection("say why", 40_000, why = " ")
        refusedCorrection("GHS 325.00 of this transfer is already recorded", 32_499)
        refusedCorrection("GHS 325.00 of this transfer is already recorded", null)
        refusedCorrection("no payroll money has transaction number BNK-2", 40_000, reference = "BNK-2")
        refusedCorrection("this transfer is recorded with GHS 4,000.00 now", 40_000, from = 390_000)
        refusedCorrection("this transfer is recorded with GHS 4,000.00 now", 40_000, from = null)
        refusedCorrection("GHS 4,000.00 is already the amount of this transfer", 400_000)
        assertEquals(before, everything())

        correct(400_000, 40_000, reference = " bnk-1 ")
        // Somebody else looked at the bank again.
        correct(40_000, 39_000, reason = "The bank took a fee")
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
    fun `a correction that arrives again never undoes a later one`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 40_000)
        val request = UUID.randomUUID()
        correct(40_000, 400_000, request = request)
        correct(400_000, 40_000, reason = "The bank shows GHS 400.00", by = office.person("Kofi Admin", "admin"))
        val before = everything()
        correct(40_000, 400_000, request = request) // the first answer got lost
        assertEquals(before, everything())
        for ((from, to) in listOf(40_000L to 500_000L, 41_000L to 400_000L)) {
            refusedCorrection("this request already corrected a transfer with other figures", to, from = from, request = request)
        }
        assertEquals(before, everything())
    }

    @Test
    fun `money that was recorded is still the answer after the transfer was corrected`() {
        contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        val (line, request) = line("S-1", 32_500) to UUID.randomUUID()
        markPaid(line, total = 400_000, request = request)
        correct(400_000, 40_000)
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
    fun `each decision needs a reason of its own`() {
        contract(esi, 390_000, months = 12)
        report("X-9" to 32_500L)
        val line = line("X-9", 32_500)
        office.rows(manager, NOTE, line, "Is this Esi's old number?")
        refusedDecision("say why", line, count = true, note = null, customer = esi) // the manager's note is a question, not a reason
        decide(line, count = false, note = "Not our customer")
        refusedDecision("say why", line, count = true, note = " ", customer = esi) // nor does the last reason fit the opposite
        decide(line, count = true, note = "The employer confirmed her old number", customer = esi)
        assertEquals(
            listOf("Is this Esi's old number?", "Not our customer", "The employer confirmed her old number"),
            office.rows("SELECT details->>'note' FROM audit_log WHERE entity_type = 'payroll_report_line' ORDER BY seq").map { it.single() },
        )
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
            counted.filter { random.nextInt(3) == 0 }.forEach { takeBack(UUID.fromString(it[0]), "Random") }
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
            val earlier = if (round == 0) null else line("S-1", 99L + round)
            report("S-1" to 100L + round, month = monthsFrom(-1 - round))
            val line = line("S-1", 100L + round)
            decide(line, count = true, note = "Late money")
            val wrong = byHand(contract, 40_000)
            val answers = together(
                { markPaid(line, total = 100L + round, reference = "BNK-$round") },
                { byHand(contract, 1) },
                { reverse(wrong) },
                { contract(esi, 12_000, months = 12) },
                { earlier?.let { takeBack(it, "Wrong month") } },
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
    fun `payroll money takes the months in order, so nobody waits in a circle`() {
        contract(esi, 6_000, months = 2)
        aMonthEarlier(esi)
        report("S-1" to 6_000L)
        val line = line("S-1", 6_000)
        decide(line, count = true, note = "Two months were deducted") // this month's, and then last month's
        val lockMonth = "SELECT 1 FROM payroll_deductions WHERE deduction_month = '%s' FOR UPDATE NOWAIT"
        // Somebody who makes a contract has last month's row, and needs this month's next.
        val marked = office.db.read { conn ->
            fun lock(month: String) = conn.createStatement().use { it.execute(lockMonth.format(month)) }
            conn.autoCommit = false
            lock(monthsFrom(-1))
            val marking = CompletableFuture.supplyAsync { runCatching { markPaid(line, total = 6_000) } }
            repeat(100) { if (office.value(WAITING_TO_MARK) == "0") Thread.sleep(100) }
            check(office.value(WAITING_TO_MARK) == "1") { "last month's row is in use, so this should wait" }
            lock(month)
            conn.commit()
            conn.autoCommit = true
            marking.get()
        }
        marked.getOrThrow()
        assertEquals(listOf("3000/3000 paid", "3000/3000 paid"), instalments(esi))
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
        val contract = contract(esi, 390_000, months = 12)
        report("S-1" to 32_500L)
        markPaid(line("S-1", 32_500), total = 32_500)
        correct(32_500, 32_600)
        reverse(byHand(contract, 1))
        takeBack(line("S-1", 32_500), "Wrong month")
        byHand(contract, 2)
        val cashier = office.person("Kwame Cashier", "cashier")
        val left = office.person("Former Manager", "manager", active = false)
        for (table in listOf(
            "customers", "hire_purchase_contracts", "hire_purchase_payments", "hire_purchase_receipts",
            "hire_purchase_allocations", "hire_purchase_reversals", "hp_settings", "payroll_deductions", "payroll_reports",
            "payroll_report_lines", "payroll_receipts", "payroll_transfer_corrections", "payroll_take_backs", "hire_purchase_overview",
            "payroll_month_overview",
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
                "SELECT public.admin_correct_payroll_transfer(gen_random_uuid(), 'B', 1, 20000, 'mine')",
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
            "DELETE FROM public.payroll_transfer_corrections RETURNING 1",
        )) {
            office.refused(admin, "permission denied", attempt)
        }
        assertEquals(before, everything())

        office.refused(cashier, "only a manager or an admin", NOTE, line, "Mine")
        office.rows(manager, NOTE, line, "Accounts say GHS 200 this month")
        assertEquals("Accounts say GHS 200 this month", office.value("SELECT note FROM payroll_report_lines"))
        decide(line, count = true, note = "The accounts office is right")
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

    /** A contract with no interest or tax: every month is (price - deposit) / months, and the first is due this month. */
    private fun contract(customer: UUID, price: Long, months: Int, deposit: Long = 0): UUID = UUID.fromString(
        office.value(
            admin,
            "SELECT public.admin_create_hire_purchase_contract(?, ?, ?, 1, NULL, ?, 'cash', NULL, ?, $START, ?)",
            UUID.randomUUID(), customer, office.product(price), deposit, months, price,
        ),
    )

    /** A contract whose balance is larger than its instalments still owe, as 0011 leaves older ones. */
    private fun mismatched(contract: UUID, balance: Long) {
        office.run("UPDATE hire_purchase_contracts SET remaining_balance = ?, status = 'active' WHERE contract_id = ?", balance, contract)
    }

    /** Money paid by hand: cash, or a bank transfer when it has a number. The answer is the payment's ID. */
    private fun byHand(contract: UUID, amount: Long, reference: String? = null): String = office.value(
        admin, "SELECT public.admin_record_hp_payment(?, ?, ?, ?, ?, public.shop_today())->>'payment_id'",
        UUID.randomUUID(), contract, amount, if (reference == null) "cash" else "bank_transfer", reference,
    )!!

    private fun reverse(payment: String) {
        office.rows(admin, REVERSE, UUID.randomUUID(), payment, "The money never came")
    }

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

    /** [from] is the receipt that the admin saw this line on. */
    private fun takeBack(
        line: UUID, reason: String, request: UUID = UUID.randomUUID(), by: UUID = admin, from: UUID? = receiptOf(line),
    ) {
        office.rows(by, TAKE_BACK, request, line, from, reason)
    }

    private fun refusedTakeBack(reason: String, line: UUID, why: String = "Because", request: UUID? = UUID.randomUUID()) {
        office.refused(admin, reason, TAKE_BACK, request, line, receiptOf(line), why)
    }

    /** The bank shows another amount for the whole transfer than the one that was typed. */
    private fun correct(
        from: Long, to: Long, reason: String = "Typed wrong", reference: String = "BNK-1", request: UUID = UUID.randomUUID(),
        by: UUID = admin,
    ) {
        office.rows(by, CORRECT, request, reference, from, to, reason)
    }

    private fun refusedCorrection(
        reason: String, to: Long?, why: String? = "Typed wrong", reference: String = "BNK-1", from: Long? = 400_000,
        request: UUID? = UUID.randomUUID(),
    ) {
        office.refused(admin, reason, CORRECT, request, reference, from, to, why)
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

    /** The receipt that this line's money is on now. */
    private fun receiptOf(line: UUID): UUID? =
        office.rows("SELECT receipt_id FROM payroll_report_lines WHERE line_id = ?", line).singleOrNull()?.single()?.let(UUID::fromString)

    private fun state(line: UUID) = office.value("SELECT state FROM payroll_report_lines WHERE line_id = ?", line)

    /** Planned for this month, still due, received through payroll, and how it stands. */
    private fun month(customer: UUID): List<String?> = office.rows(
        admin,
        "SELECT amount, due, received_amount, state FROM payroll_month_overview WHERE customer_id = ? AND deduction_month = ?",
        customer, month,
    ).single()

    /** How this month stands: the status in the table, and what the list says. */
    private fun standing(customer: UUID): String = office.rows(
        admin,
        """
        SELECT d.status, o.state FROM payroll_deductions d JOIN payroll_month_overview o USING (deduction_id)
         WHERE d.customer_id = ? AND d.deduction_month = ?
        """.trimIndent(),
        customer, month,
    ).single().joinToString()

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
            "hire_purchase_allocations", "hire_purchase_reversals", "payroll_deductions", "payroll_reports",
            "payroll_report_lines", "payroll_receipts", "payroll_transfer_corrections", "payroll_take_backs", "audit_log",
        ).joinToString(" UNION ALL ", "SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (", ") t") { "SELECT t::text AS x FROM $it t" },
    )

    /**
     * Contracts, instalments, the split between them, payments, report lines, months
     * and the customer list are six ways to say the same: nobody may disagree.
     */
    private fun assertBooksAgree() {
        val counts = "NOT EXISTS (SELECT 1 FROM hire_purchase_reversals x WHERE x.payment_id = p.payment_id)"
        val payroll = "SELECT coalesce(sum(amount), 0) FROM payments p WHERE method = 'payroll_deduction' AND status = 'confirmed' AND $counts"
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
                   WHERE r.payroll_line_id = l.line_id AND $counts)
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
                 WHERE i.installment_no > 0
                   AND (d.customer_id, d.deduction_month) IS DISTINCT FROM (c.customer_id, to_char(i.due_date, 'YYYY-MM'))
                """,
            "reversed deposits in a payroll month" to
                "SELECT count(*) FROM hire_purchase_payments WHERE installment_no = 0 AND deduction_id IS NOT NULL",
            "months that say something else than their money" to
                """
                SELECT count(*) FROM payroll_deductions d
                 CROSS JOIN LATERAL (SELECT coalesce(sum(amount - paid_amount - waived_amount), 0) AS due
                                       FROM hire_purchase_payments i WHERE i.deduction_id = d.deduction_id) o
                 WHERE d.from_schedule AND d.status <> CASE
                   WHEN d.received_amount > 0 AND o.due = 0 THEN 'paid'
                   WHEN d.received_amount > 0 THEN 'part_paid'
                   WHEN EXISTS (SELECT 1 FROM payroll_report_lines l WHERE l.deduction_id = d.deduction_id AND l.state = 'matched')
                     THEN 'processed'
                   ELSE 'pending' END
                """,
            "payroll payments the bank receipts don't know" to
                "SELECT ($payroll) - coalesce(sum(total), 0) + (SELECT coalesce(sum(amount), 0) FROM payroll_take_backs) FROM payroll_receipts",
            "bank transfers that brought in more than the bank shows" to
                """
                SELECT count(*) FROM payroll_receipts r WHERE transfer_total < (
                  SELECT sum(p.amount) FROM payments p LEFT JOIN hire_purchase_reversals x USING (payment_id)
                   WHERE p.method IN ('bank_transfer', 'payroll_deduction') AND upper(p.provider_ref) = upper(r.reference)
                     AND x.payment_id IS NULL)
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
        const val CORRECT = "SELECT public.admin_correct_payroll_transfer(?, ?, ?, ?, ?)"
        const val REVERSE = "SELECT public.admin_reverse_hp_payment(?, ?, ?)"
        const val TAKE_BACK = "SELECT public.admin_take_back_payroll_line(?, ?, ?, ?)"

        /** What is left of this contract's oldest open instalment. */
        const val WAIVE =
            "SELECT public.admin_waive_hp_installment(?, (SELECT hp_payment_id FROM hire_purchase_payments " +
                "WHERE contract_id = ? AND status = 'pending' ORDER BY due_date LIMIT 1), ?)"
        const val WAITING_TO_MARK =
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%admin_mark_payroll_paid%' AND pid <> pg_backend_pid()"
        const val NOTE = "SELECT public.office_note_payroll_line(?, ?)"
        const val BY_HAND = "SELECT public.admin_record_hp_payment(?, ?, ?, 'cash', NULL, public.shop_today())"
        const val BY_TRANSFER = "SELECT public.admin_record_hp_payment(?, ?, ?, 'bank_transfer', ?, public.shop_today())"
    }
}
