package com.businessstore.pos

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.io.File
import java.sql.SQLException
import java.util.UUID
import kotlin.test.assertEquals
import kotlin.test.assertTrue

/**
 * What the tills send and get back (migration 0014), asked the way a till server does:
 * with the public key and the shop's secret. Amounts are in pesewas.
 */
class TillSyncTest {

    private lateinit var office: OfficeDb
    private lateinit var admin: UUID
    private lateinit var key: String
    private var sent = 0

    @BeforeEach
    fun reset() {
        office = OfficeDb.empty()
        office.run("TRUNCATE processed_events")
        admin = office.person("Ama Admin", "admin")
        key = newKey("Prestige")
    }

    // ------------------------------------------------------------------
    // Sales, stock and money
    // ------------------------------------------------------------------

    @Test
    fun `a morning at the till arrives, and sent again it changes nothing`() {
        val morning = morning() + arrayOf(
            sale("s1", item("fan", 2, 30_000), item("iron", 1, 10_000)),
            payment("p1", "s1", "cash", 50_000),
            payment("p2", "s1", "mobile_money", 20_000, "provider" to "mtn", "providerRef" to "MM1"),
            event(
                "stock.movement", "movementId" to "m1", "productId" to "iron", "quantityDelta" to -1,
                "reasonCode" to "adjustment", "reason" to "broken", "userId" to "mensah", "occurredAt" to NINE,
            ),
        )
        assertEquals(List(morning.size) { "applied" }, push(*morning))
        assertEquals("fan 8, iron 3", stock())
        assertEquals(
            listOf("R-s1", "70000", "70000", "synced", "cash", "shift", "yaw"),
            office.row("SELECT receipt_number, total, server_total, sync_state, payment_channel, shift_id, cashier_id FROM sales"),
        )
        assertEquals("70000", office.value("SELECT sum(amount) FROM payments WHERE status = 'confirmed'"))
        assertEquals("closed 90", push(shiftClosed("shift", expected = 90)).let {
            office.value("SELECT status || ' ' || expected_cash FROM shifts")
        })

        val before = everything()
        assertEquals(List(morning.size) { "duplicate" }, push(*morning), "the answer got lost, so the till sends it again")
        assertEquals(before, everything())

        assertEquals("0", office.value("SELECT count(*) FROM users WHERE users::text LIKE '%SECRET%'"), "a PIN never arrives")
        assertEquals("0", office.value("SELECT count(*) FROM processed_events WHERE payload <> '{}'"), "nothing is kept twice")
    }

    @Test
    fun `a bad record never holds up the others, and says why`() {
        push(*morning())
        assertEquals(
            listOf(
                "applied",
                "refused: the database refused this record (23514 sale_items_quantity_check)",
                "refused: this kind of record is not known here yet",
                "refused: this sale has no items",
                "refused: this record does not come from a till",
                "refused: this payment does not say how the money came in",
                "refused: the database refused this record (22P02)",
                "applied",
            ),
            push(
                sale("s1", item("fan", 1, 30_000)),
                sale("s2", item("fan", 0, 30_000)),
                event("weather.report"),
                sale("s3"),
                event("stock.movement", "movementId" to "m1", device = "office"),
                event("payment.updated", "paymentId" to "p1", "saleId" to "s1", "status" to "confirmed"),
                event("stock.movement", "movementId" to "m2", "productId" to "fan", "quantityDelta" to "many"),
                sale("s4", item("iron", 1, 10_000)),
            ),
        )
        assertEquals("fan 9, iron 4", stock())
    }

    @Test
    fun `a record waits for what it belongs to, and gets through later`() {
        push(*morning())
        val early = arrayOf(
            payment("p1", "s1", "cash", 30_000),
            sale("s2", item("kettle", 1, 8_000)),
            sale("s3", item("fan", 1, 30_000), shift = "tomorrow"),
            sale("s4", item("fan", 1, 30_000), cashier = "adjoa"),
            shiftClosed("tomorrow", expected = 1),
            refund("r1", of = "s1", item("fan", 1, 30_000)),
        )
        val waiting = listOf(
            "waiting: waiting for the sale it belongs to", "waiting: waiting for the product",
            "waiting: waiting for the start of the shift", "waiting: waiting for the member of staff",
            "waiting: waiting for the start of this shift", "waiting: waiting for the sale it belongs to",
        )
        assertEquals(waiting, push(*early))
        val before = everything()
        assertEquals(waiting, push(*early))
        assertEquals(before, everything(), "waiting leaves nothing behind")

        // What they wait for comes in the same batch, but after them.
        assertEquals(
            List(early.size + 4) { "applied" },
            push(
                *early, sale("s1", item("fan", 1, 30_000)), product("kettle", 8_000), staff("adjoa", "cashier"),
                shiftOpened("tomorrow"),
            ),
        )
        assertEquals("fan 8, iron 5, kettle -1", stock())
        assertEquals("true", office.value("SELECT requires_review FROM stock_movements WHERE product_id = 'kettle'"), "below zero is marked")
    }

    @Test
    fun `a sale is saved as it was charged, and a price that isn't in the list is marked`() {
        push(*morning())
        push(
            sale("s1", item("fan", 1, 29_000)),
            sale("s2", item("fan", 1, 25_000, "priceSource" to "override", "overrideBy" to "mensah")),
        )
        assertEquals(
            listOf(listOf("29000", "30000", "true", "disputed", null), listOf("25000", "25000", "false", "synced", "mensah")),
            office.rows(
                "SELECT s.total, s.server_total, s.price_discrepancy, s.sync_state, i.override_by " +
                    "FROM sales s JOIN sale_items i USING (sale_id) ORDER BY sale_id",
            ),
        )
    }

    @Test
    fun `money counts once, and one transaction number is on one payment`() {
        push(*morning(), sale("s1", item("fan", 1, 30_000)), sale("s2", item("fan", 1, 30_000)))
        push(payment("p1", "s1", "mobile_money", 30_000, "provider" to "mtn", "status" to "pending"))
        assertEquals("0", confirmed(), "pending money has not come in")
        fun now(status: String, reference: String? = null) =
            event("payment.updated", "paymentId" to "p1", "saleId" to "s1", "status" to status, "providerRef" to reference)
        assertEquals(List(3) { "applied" }, push(now("confirmed", " mm1 "), now("pending"), now("failed")))
        assertEquals("30000", confirmed(), "what was confirmed stays confirmed")

        fun second(id: String, vararg more: Pair<String, Any?>) = payment(id, "s2", "mobile_money", 30_000, "providerRef" to "MM1", *more)
        assertEquals(
            listOf("refused: transaction number MM1 is already on another payment", "applied", "applied"),
            push(second("p2", "provider" to "mtn"), second("p3", "provider" to "telecel"), second("p4", "provider" to "mtn", "status" to "failed")),
        )
    }

    @Test
    fun `credit is not money that came in, and more money than the sale was is marked`() {
        push(*morning(), sale("s1", item("fan", 1, 30_000)), sale("s2", item("iron", 1, 10_000)))
        assertEquals(listOf("refused: this payment does not say how the money came in"), push(payment("p0", "s1", "credit", 30_000)))
        push(payment("p1", "s1", "cash", 20_000), payment("p2", "s1", "card", 10_000, "providerRef" to "SLIP-1"))
        push(payment("p3", "s2", "mobile_money", 10_001, "status" to "pending"))
        fun marks() = office.rows("SELECT sale_id, sync_state FROM sales ORDER BY sale_id")
        assertEquals(listOf(listOf("s1", "synced"), listOf("s2", "synced")), marks(), "money that hasn't come in marks nothing")
        assertEquals(listOf("applied"), push(payment("p3", "s2", "mobile_money", 10_001)))
        assertEquals(listOf(listOf("s1", "synced"), listOf("s2", "disputed")), marks())
        assertEquals("40001", confirmed(), "it came in, so it counts")
    }

    @Test
    fun `a number whose payment was reversed in the office can be used at a till`() {
        push(*morning(), sale("s1", item("fan", 1, 30_000)))
        office.rows(admin, "SELECT public.admin_set_hp_rate(0)")
        office.rows(
            admin,
            "SELECT public.admin_create_hire_purchase_contract(" +
                "?, ?, 'fan', 1, NULL, 10000, 'mobile_money', 'MM1', 2, public.shop_today(), 30000)",
            UUID.randomUUID(), office.customer("S-1", "Esi Customer"),
        )
        val sold = payment("p1", "s1", "mobile_money", 30_000, "provider" to "mtn", "providerRef" to "mm1")
        assertEquals(listOf("refused: transaction number mm1 is already on another payment"), push(sold))
        office.rows(
            admin,
            "SELECT public.admin_reverse_hp_payment(?, (SELECT payment_id FROM public.hire_purchase_receipts), 'It paid for a fan at the till')",
            UUID.randomUUID(),
        )
        assertEquals(listOf("applied"), push(sold))
    }

    @Test
    fun `a refund or a void puts the goods back, and the dashboard keeps up`() {
        push(*morning(), sale("s1", item("fan", 2, 30_000)), sale("s2", item("iron", 1, 10_000)))
        assertEquals(listOf("2", "70000", "0", "23000"), dashboard())
        assertEquals(
            listOf("applied", "applied", "refused: this sale was already undone", "refused: only a sale from a till can be undone on a till"),
            push(
                refund("r1", of = "s1", item("fan", 1, 30_000)), voided("v1", of = "s2"), voided("v2", of = "s2"),
                refund("r2", of = "r1", item("fan", 1, 30_000)),
            ),
        )
        assertEquals("fan 9, iron 5", stock())
        assertEquals(listOf("s1 refunded", "s2 voided"), office.rows("SELECT sale_id || ' ' || status FROM sales WHERE kind = 'sale' ORDER BY 1").map { it.single() })
        assertEquals(listOf("1", "60000", "30000", "10000"), dashboard(), "a voided sale is gone, a refund takes its profit back")

        // The money is out of the drawer, so it is saved even when it is too much.
        push(refund("r3", of = "s1", item("fan", 2, 30_000)))
        assertEquals("disputed", office.value("SELECT sync_state FROM sales WHERE sale_id = 'r3'"))
    }

    @Test
    fun `a refund takes back the tax that was in it`() {
        push(*morning(), product("pan", 10_000, "tax_rate_bp" to 1_250, "cost_price" to 6_000), goods("pan" to 5))
        push(sale("s1", item("pan", 2, 10_000, "discount" to 800, "taxRateBp" to 1_250, "tax" to 2_400, "lineTotal" to 21_600)))
        assertEquals(listOf("1", "21600", "0", "7200"), dashboard())
        // The first says how much tax was in it, the second leaves it to the sale.
        push(refund("r1", "s1", item("pan", 1, 10_000, "discount" to 400, "tax" to 1_200, "lineTotal" to 10_800)))
        push(refund("r2", "s1", item("pan", 1, 10_000, "discount" to 400, "tax" to null, "lineTotal" to 10_800)))
        assertEquals(listOf("1", "21600", "21600", "0"), dashboard(), "no sale and no profit is left")
        assertEquals(
            List(2) { listOf("9600", "400", "1200", "10800", "synced") },
            office.rows("SELECT subtotal, discount_total, tax_total, total, sync_state FROM sales WHERE kind = 'refund'"),
        )
    }

    @Test
    fun `goods that come back count in the stock, and more than were sold are marked`() {
        push(*morning(), sale("s1", item("fan", 2, 30_000)), sale("s2", item("fan", 1, 30_000)))
        push(refund("r1", "s1", item("fan", 1, 30_000)), refund("r2", "s1", item("fan", 2, 50)), refund("r3", "s2", item("iron", 1, 10_000)))
        assertEquals("fan 10, iron 6", stock())
        assertEquals(
            listOf(listOf("r1", "synced"), listOf("r2", "disputed"), listOf("r3", "disputed")),
            office.rows("SELECT sale_id, sync_state FROM sales WHERE kind = 'refund' ORDER BY sale_id"),
        )
    }

    @Test
    fun `a till set back to an old copy uses its receipt numbers again, and no sale is lost`() {
        push(*morning(), sale("s1", item("fan", 1, 30_000)))
        val answer = answers(sale("s2-after-the-copy", item("fan", 1, 30_000), number = "R-s1")).single()
        assertEquals("R-s1/s2-after", answer["receiptNumber"]?.jsonPrimitive?.content)
        assertEquals(listOf("R-s1 synced", "R-s1/s2-after disputed"), office.rows("SELECT receipt_number || ' ' || sync_state FROM sales ORDER BY 1").map { it.single() })
    }

    // ------------------------------------------------------------------
    // Several at once
    // ------------------------------------------------------------------

    @Test
    fun `two tills and the office can sell the same item at the same moment`() {
        push(*morning(), goods("fan" to 90))
        val esi = office.customer("S-1", "Esi Customer")
        office.rows(admin, "SELECT public.admin_set_hp_rate(0)")
        fun twenty(till: String) = Array(20) { sale("$till-$it", item("fan", 1, 30_000), device = till) }
        val (first, second) = twenty("till-1") to twenty("till-2")
        val other = newKey("Second shop")
        val answers = together(
            { push(*first) }, { push(*first) }, { push(*second, key = other) },
            {
                office.rows(
                    admin, "SELECT public.admin_create_hire_purchase_contract(?, ?, 'fan', 1, NULL, 0, 'cash', NULL, 3, public.shop_today(), 30000)",
                    UUID.randomUUID(), esi,
                )
            },
        )
        assertEquals(emptyList(), answers.filterIsInstance<SQLException>().map { it.message })
        assertEquals(mapOf("applied" to 40, "duplicate" to 20), answers.take(3).flatMap { it as List<*> }.groupingBy { it.toString() }.eachCount())
        assertEquals("59", office.value("SELECT quantity FROM stock_on_hand WHERE product_id = 'fan'"))
        assertEquals("59", office.value("SELECT sum(quantity_delta) FROM stock_movements WHERE product_id = 'fan'"))
    }

    @Test
    fun `when the database itself is in trouble nothing is answered, so the till sends it again`() {
        push(*morning())
        val sale = sale("s1", item("fan", 1, 30_000))
        office.db.transaction { busy ->
            busy.createStatement().use { it.execute("UPDATE stock_on_hand SET quantity = quantity WHERE product_id = 'fan'") }
            val failure = office.refused(
                null, "lock timeout",
                "SELECT set_config('lock_timeout', '200ms', true), public.till_push(?, ?::jsonb)", key, JsonArray(listOf(sale)).toString(),
                role = "anon",
            )
            assertEquals("55P03", failure.sqlState)
        }
        // Supabase does this to a project whose disk is full.
        val readOnly = office.refused(
            null, "read-only transaction", "SELECT set_config('transaction_read_only', 'on', true), public.till_push(?, ?::jsonb)",
            key, JsonArray(listOf(sale)).toString(), role = "anon",
        )
        assertEquals("25006", readOnly.sqlState)
        assertEquals("0", office.value("SELECT count(*) FROM sales"))
        assertEquals(listOf("applied"), push(sale))
    }

    // ------------------------------------------------------------------
    // Products and prices
    // ------------------------------------------------------------------

    @Test
    fun `a price from the office counts until the till has it`() {
        push(*morning())
        fun fan() = office.row("SELECT name, unit_price FROM products WHERE product_id = 'fan'")
        fun reprice(price: Long) = office.rows(admin, "SELECT public.admin_update_product_price('fan', ?, 'office')", price)
        reprice(35_000)
        push(product("fan", 30_000, "name" to "Fan 16in"))
        assertEquals(listOf("Fan 16in", "35000"), fan(), "a new name on the till doesn't bring its old price back")

        val seen = pull().lastChangeOf("fan")
        for (price in listOf(33_000L, 34_000L)) push(product("fan", price, "name" to "Fan", "price_after" to seen))
        assertEquals(listOf("Fan", "34000"), fan(), "set on the till after it had the office's price")
        reprice(37_000)
        push(product("fan", 36_000, "name" to "Fan", "price_after" to seen))
        assertEquals(listOf("Fan", "37000"), fan(), "the office changed it once more")
        assertEquals(
            listOf("refused: product code IRON is already on another product"),
            push(product("pan", 5_000, "sku" to " IRON ")),
        )
    }

    @Test
    fun `the last edit counts, whatever the till's clock said`() {
        push(*morning())
        push(product("iron", 10_000, "name" to "From a PC with the wrong year", "updated_at" to "2099-01-01T00:00:00Z"))
        push(product("iron", 12_000, "name" to "Iron", "updated_at" to "2000-01-01T00:00:00Z"))
        assertEquals(listOf("Iron", "12000"), office.row("SELECT name, unit_price FROM products WHERE product_id = 'iron'"))
        push(staff("yaw", "cashier", "is_active" to 1, "updated_at" to "2099-01-01T00:00:00Z"))
        push(staff("yaw", "cashier", "is_active" to 0, "updated_at" to "2000-01-01T00:00:00Z"))
        assertEquals("false", office.value("SELECT is_active FROM users WHERE user_id = 'yaw'"), "somebody who left")
        assertEquals("0", office.value("SELECT count(*) FROM products WHERE updated_at > now()"))
    }

    @Test
    fun `a till is told the price that counts, whoever set it last`() {
        push(*morning())
        fun prices() = pull().prices()
        assertEquals(emptyList(), prices(), "the office changed none")
        repeat(2) { office.rows(admin, "SELECT public.admin_update_product_price('fan', ?, 'office')", 35_000L + it) }
        assertEquals(listOf("fan 35001"), prices())
        push(product("fan", 33_000, "price_after" to pull().lastChangeOf("fan")))
        assertEquals(listOf("fan 33000"), prices(), "the till's own price came later")
        office.rows(admin, "SELECT public.admin_update_product_price('fan', 37000, 'office')")
        assertEquals(listOf("fan 37000"), prices())
    }

    // ------------------------------------------------------------------
    // Customers and private details
    // ------------------------------------------------------------------

    @Test
    fun `what a cashier types in needs a manager, and the log names both but no private value`() {
        push(*morning())
        office.run("TRUNCATE audit_log")
        val (esi, witness) = UUID.randomUUID() to UUID.randomUUID()
        fun byYaw(approver: String? = "mensah") = arrayOf("enteredBy" to "yaw", "approvedBy" to approver)
        val typed = arrayOf(
            event("customer.added", "customerId" to esi, "staffNumber" to " 00123 ", "fullName" to "Esi Addo", "phone" to "0244123456", *byYaw()),
            event("customer.private_saved", "customerId" to esi, "ghanaCard" to "gha1234567890", "districtStation" to "Accra Central", *byYaw()),
            event(
                "hp.witness_saved", "witnessId" to witness, "customerId" to esi, "fullName" to "Kwame Mensah", "phone" to "0244987654",
                "ghanaCard" to "NGA9876543210", "address" to "GA-123", "formSignedOn" to "2026-12-20", *byYaw(),
            ),
        )
        assertEquals(List(3) { "applied" }, push(*typed))
        assertEquals(List(3) { "duplicate" }, push(*typed))
        assertEquals(listOf("00123", "Esi Addo"), office.row("SELECT staff_number, full_name FROM customers"))
        assertEquals(listOf("GHA-123456789-0", "Accra Central"), office.row("SELECT ghana_card, district_station FROM customer_private_details"))
        assertEquals("mensah", office.value("SELECT form_checked_by FROM hire_purchase_witnesses"), "the manager saw the signed form")
        assertEquals(
            listOf("customer.added", "customer.private_saved", "hp.witness_saved").map { listOf(it, "yaw", "mensah") },
            office.rows("SELECT action, actor_id, details->>'approved_by' FROM audit_log ORDER BY seq"),
        )

        assertEquals(
            listOf(
                "refused: a manager has to approve this", "refused: a manager has to approve this",
                "waiting: waiting for the member of staff", "waiting: waiting for the customer",
                "refused: staff number 123 already belongs to a customer: find that customer in the list",
                "refused: a Ghana card number has three letters and ten digits, like GHA-123456789-0",
            ),
            push(
                event("customer.added", "customerId" to witness, "staffNumber" to "7", "fullName" to "Kofi", *byYaw(approver = null)),
                event("customer.added", "customerId" to witness, "fullName" to "Kofi", *byYaw(approver = "yaw")),
                event("customer.added", "customerId" to witness, "fullName" to "Kofi", *byYaw(approver = "nobody")),
                event("customer.private_saved", "customerId" to witness, "ghanaCard" to "GHA1234567890", *byYaw()),
                event("customer.added", "customerId" to witness, "staffNumber" to "123", "fullName" to "Kofi", *byYaw()),
                event("customer.private_saved", "customerId" to esi, "ghanaCard" to "GHA-77", *byYaw()),
            ),
        )
        for (table in listOf("audit_log", "processed_events")) {
            assertEquals("0", office.value("SELECT count(*) FROM $table t WHERE t::text ~* '123456789|987654|accra|kwame|0244|GA-123'"), table)
        }

        office.rows(admin, "UPDATE public.customers SET company = 'GES' WHERE customer_id = ? RETURNING 1", esi)
        assertEquals(
            listOf(admin.toString(), null),
            office.row("SELECT actor_id, details->>'approved_by' FROM audit_log ORDER BY seq DESC LIMIT 1"),
            "the next change is not Yaw's",
        )
    }

    @Test
    fun `a cashier adds a customer at a sale with a name and a telephone alone, and nothing more without a manager`() {
        push(*morning())
        office.run("TRUNCATE audit_log")
        val (ama, other) = UUID.randomUUID() to UUID.randomUUID()
        fun byYaw(vararg more: Pair<String, Any?>) = arrayOf("enteredBy" to "yaw", "approvedBy" to null, *more)
        val added = event(
            "customer.added", "customerId" to ama, "staffNumber" to null, "fullName" to " Ama ", "company" to null,
            "phone" to "0244000111", "email" to null, *byYaw(),
        )
        assertEquals(listOf("applied"), push(added))
        assertEquals(listOf("duplicate"), push(added))
        assertEquals(listOf("Ama", "0244000111", null, null), office.row("SELECT full_name, phone, staff_number, company FROM customers"))
        assertEquals(
            listOf("customer.added", "yaw", null), office.row("SELECT action, actor_id, details->>'approved_by' FROM audit_log"),
            "the log names the cashier, and no manager who never saw it",
        )
        assertEquals("0", office.value("SELECT count(*) FROM audit_log t WHERE t::text ~* '0244000111'"))

        val refused = "refused: a manager has to approve this"
        assertEquals(
            listOf(refused, refused, refused, refused, refused, refused, "waiting: waiting for the member of staff", refused),
            push(
                event("customer.added", "customerId" to other, "fullName" to "Kofi", *byYaw("staffNumber" to "7")),
                event("customer.added", "customerId" to other, "fullName" to "Kofi", *byYaw("company" to "GES")),
                event("customer.added", "customerId" to other, "fullName" to "Kofi", *byYaw("email" to "kofi@example.com")),
                event("customer.private_saved", "customerId" to ama, "ghanaCard" to "GHA1234567890", *byYaw()),
                event("hp.witness_saved", "witnessId" to other, "customerId" to ama, "fullName" to "Kwame", *byYaw()),
                event("customer.added", "customerId" to other, "fullName" to "Kofi", "enteredBy" to "yaw", "approvedBy" to "yaw"),
                event("customer.added", "customerId" to other, "fullName" to "Kofi", "enteredBy" to "nobody", "approvedBy" to null),
                event("customer.added", "customerId" to other, "fullName" to "Kofi", "enteredBy" to null, "approvedBy" to null),
            ),
        )
        assertEquals("1", office.value("SELECT count(*) FROM customers"))
    }

    // ------------------------------------------------------------------
    // What a till gets back
    // ------------------------------------------------------------------

    @Test
    fun `a till gets a masked copy, and only what the office changed`() {
        push(*morning(), sale("s1", item("fan", 1, 30_000)))
        val esi = office.customer("S-1", "Esi Customer")
        office.run("UPDATE customers SET phone = '0244123456' WHERE customer_id = ?", esi)
        office.rows(admin, "SELECT public.office_save_private_details(?, 'GHA1234567890', 'Accra Central')", esi)

        val first = pull()
        assertEquals(0, first["stock"]!!.jsonArray.size, "a till starts with its own stock")
        assertEquals(emptyList(), Regex("123456789|0244|Accra").findAll(first.toString()).toList(), "masked")
        assertEquals(JsonNull, pull(copyId = first.text("copyId"))["copy"], "the copy it already has isn't sent again")

        office.rows(admin, "SELECT public.admin_set_hp_rate(0)")
        office.rows(
            admin, "SELECT public.admin_create_hire_purchase_contract(?, ?, 'fan', 1, 'LG', 0, 'cash', NULL, 3, public.shop_today(), 30000)",
            UUID.randomUUID(), esi,
        )
        office.rows(admin, "SELECT public.admin_update_product_price('fan', 35000, 'office')")
        val next = pull(since = first.text("at"), copyId = first.text("copyId"))
        assertEquals(
            listOf("fan -1"), next["stock"]!!.jsonArray.map { it.jsonObject.run { "${text("productId")} ${text("quantityDelta")}" } },
            "the office's sale, not the till's own",
        )
        assertEquals(listOf("fan 35000"), next.prices())
        val copy = next["copy"]!!.jsonObject
        assertEquals(
            listOf("Esi Customer S-1 Accra Central LG 30000"),
            copy["contracts"]!!.jsonArray.map { c ->
                listOf("full_name", "staff_number", "district_station", "brand", "total_amount").joinToString(" ") { c.jsonObject.text(it)!! }
            },
        )
        assertTrue(copy["payroll"]!!.jsonArray.isNotEmpty())
        // That list is the shop's paper form, telephone included. Only managers and admins open it.
        assertEquals("0244123456", copy["contracts"]!!.jsonArray.single().jsonObject.text("phone"))
        val forEveryone = "${copy["customers"]} ${copy["private"]}"
        assertEquals(emptyList(), Regex("123456789|0244|Accra").findAll(forEveryone).toList(), "masked")

        // Late contracts come up to date, although nobody in the office looked.
        office.run("UPDATE hire_purchase_payments SET due_date = due_date - 100")
        assertEquals("defaulted", pull()["copy"]!!.jsonObject["contracts"]!!.jsonArray.single().jsonObject.text("status"))
    }

    // ------------------------------------------------------------------
    // Who may do what
    // ------------------------------------------------------------------

    @Test
    fun `without the shop's secret nothing opens`() {
        val old = newKey("Old")
        val id = office.value(admin, "SELECT k->>'key_id' FROM jsonb_array_elements(public.admin_shop_keys()) k WHERE k->>'shop_name' = 'Old'")!!
        repeat(2) { office.rows(admin, "SELECT public.admin_cancel_shop_key(?::uuid)", id) }
        val before = everything()
        for (wrong in listOf(old, "shop_0", "", null)) {
            for (call in listOf("SELECT public.till_push(?, '[]')", "SELECT public.till_pull(?, NULL)")) {
                assertEquals("PT401", office.refused(null, "this shop is not connected", call, wrong, role = "anon").sqlState)
            }
        }
        assertEquals(before, everything())
        assertEquals(emptyList(), push(), "the other shop still gets in")
        assertEquals("0", office.value("SELECT count(*) FROM shop_keys k WHERE k::text LIKE '%' || substr(?, 6) || '%'", key), "the secret isn't saved")
        assertEquals(
            listOf("shop.connected Prestige", "shop.connected Old", "shop.disconnected Old"),
            office.rows("SELECT action || ' ' || (details->>'shop') FROM audit_log WHERE action LIKE 'shop.%' ORDER BY seq").map { it.single() },
        )
    }

    @Test
    fun `only an admin connects or disconnects a shop`() {
        val people = listOf("manager", "cashier").map { office.person(it, it) } + office.person("Former Admin", "admin", active = false)
        for (attempt in listOf(
            "SELECT public.admin_create_shop_key(gen_random_uuid(), 'Mine')", "SELECT public.admin_shop_keys()",
            "SELECT public.admin_cancel_shop_key(gen_random_uuid())",
        )) {
            for (person in people) office.refused(person, "only an admin", attempt)
            office.refused(null, "permission denied", attempt, role = "anon")
        }
        office.refused(admin, "enter the name of the shop", "SELECT public.admin_create_shop_key(gen_random_uuid(), ' ')")
        office.refused(admin, "this request has no ID", "SELECT public.admin_create_shop_key(NULL, 'Mine')")
        office.refused(admin, "this shop key does not exist", "SELECT public.admin_cancel_shop_key(gen_random_uuid())")
        for (role in listOf("anon", "authenticated", "service_role")) {
            office.refused(null, "permission denied", "SELECT count(*) FROM public.shop_keys", role = role)
        }
    }

    @Test
    fun `a shop that is connected again after a lost answer still has one key`() {
        val request = UUID.randomUUID()
        val (lost, shown) = List(2) { office.value(admin, "SELECT public.admin_create_shop_key(?, 'Second shop')", request)!! }
        assertEquals("1", office.value("SELECT count(*) FROM shop_keys WHERE shop_name = 'Second shop'"))
        office.refused(null, "this shop is not connected", "SELECT public.till_push(?, '[]')", lost, role = "anon")
        assertEquals(emptyList(), push(key = shown))
        // Once the shop uses its key, an old request can't change it.
        for (shop in listOf("Second shop", "Third shop")) {
            office.refused(admin, "this request already made a key", "SELECT public.admin_create_shop_key(?, ?)", request, shop)
        }
        assertEquals(emptyList(), push(key = shown))
        assertEquals(
            listOf(listOf("shop.connected"), listOf("shop.key_renewed")),
            office.rows("SELECT action FROM audit_log WHERE entity_id = ? ORDER BY seq", request.toString()),
        )
    }

    @Test
    fun `a call that makes no sense is refused as a whole`() {
        fun refused(reason: String, events: String?) =
            office.refused(null, reason, "SELECT public.till_push(?, ?::jsonb)", key, events, role = "anon")
        for (wrong in listOf(null, "{}", "5", "null")) refused("a list of at most 200 records", wrong)
        refused("a list of at most 200 records", JsonArray(List(201) { event("x") }).toString())
        refused("every record needs an ID", """[{"eventType":"sale.created"}]""")
    }

    // ------------------------------------------------------------------
    // The till's real records
    // ------------------------------------------------------------------

    /** `npm run contract:emit-shop` writes the file with the real till code. */
    @Test
    fun `a day at the tills arrives with the till's own books`() {
        val day = Json.parseToJsonElement(File("../contract/shop-records.json").readText()).jsonObject
        val records = day["records"]!!.jsonArray.map { it.jsonObject }
        assertEquals(List(records.size) { "applied" }, records.chunked(50).flatMap { push(*it.toTypedArray()) })
        assertEquals(List(records.size) { "duplicate" }, records.chunked(50).flatMap { push(*it.toTypedArray()) })

        val books = day["books"]!!.jsonObject
        fun same(what: String, sql: String) = assertEquals(
            books[what]!!.jsonArray.map { row -> row.jsonObject.values.map { it.jsonPrimitive.content } }, office.rows(sql), what,
        )
        same("sales", """SELECT kind, status, count(*), sum(subtotal), sum(discount_total), sum(tax_total), sum(total)
                           FROM sales GROUP BY kind, status ORDER BY kind COLLATE "C", status COLLATE "C" """)
        same("items", """SELECT s.kind, sum(i.quantity), sum(i.tax), sum(i.line_total)
                           FROM sale_items i JOIN sales s USING (sale_id) GROUP BY s.kind ORDER BY s.kind COLLATE "C" """)
        same("payments", """SELECT method, status, count(*), sum(amount)
                              FROM payments GROUP BY method, status ORDER BY method COLLATE "C", status COLLATE "C" """)
        same("stock", """SELECT product_id, quantity FROM stock_on_hand ORDER BY product_id COLLATE "C" """)
        same("people", """SELECT c.full_name, c.staff_number, p.ghana_card, p.district_station, w.full_name, w.address, w.form_signed_on, w.form_checked_by
                            FROM customers c JOIN customer_private_details p USING (customer_id) JOIN hire_purchase_witnesses w USING (customer_id)""")
        same("buyers", """SELECT c.full_name, c.phone, count(*), sum(s.total)
                              FROM sales s JOIN customers c ON c.customer_id::text = s.customer_ref GROUP BY 1, 2""")
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private fun newKey(shop: String) = office.value(admin, "SELECT public.admin_create_shop_key(gen_random_uuid(), ?)", shop)!!

    private fun answers(vararg events: JsonObject, key: String = this.key): List<JsonObject> = office.asPublic(
        "SELECT r::text FROM jsonb_array_elements(public.till_push(?, ?::jsonb)->'results') r", key, JsonArray(events.toList()).toString(),
    ).map { Json.parseToJsonElement(it.single()!!).jsonObject }

    /** `applied`, `duplicate`, or `waiting: …` and `refused: …` with the reason, one for each record. */
    private fun push(vararg events: JsonObject, key: String = this.key): List<String> =
        answers(*events, key = key).map { listOfNotNull(it.text("status"), it.text("reason")).joinToString(": ") }

    private fun pull(since: String? = null, copyId: String? = null): JsonObject = Json.parseToJsonElement(
        office.asPublic("SELECT public.till_pull(?, ?::timestamptz, ?)::text", key, since, copyId).single().single()!!,
    ).jsonObject

    /** What the copy says about prices: those the office has changed, as they are now. */
    private fun JsonObject.prices(): List<String> =
        this["copy"]!!.jsonObject["prices"]!!.jsonArray.map { it.jsonObject.run { "${text("productId")} ${text("price")}" } }

    /** The office's last change of a price: what a till says once it has taken that price over. */
    private fun JsonObject.lastChangeOf(product: String): String =
        this["copy"]!!.jsonObject["prices"]!!.jsonArray.map { it.jsonObject }.single { it.text("productId") == product }.text("changeId")!!

    private fun JsonObject.text(name: String): String? = this[name]?.takeIf { it != JsonNull }?.jsonPrimitive?.content

    private fun json(value: Any?): JsonElement = when (value) {
        null -> JsonNull
        is JsonElement -> value
        is Number -> JsonPrimitive(value)
        is List<*> -> JsonArray(value.map(::json))
        else -> JsonPrimitive(value.toString())
    }

    private fun fields(vararg fields: Pair<String, Any?>) = JsonObject(fields.associate { (name, value) -> name to json(value) })

    private fun event(type: String, vararg payload: Pair<String, Any?>, device: String = "till-1") = fields(
        "eventId" to UUID.randomUUID(), "deviceId" to device, "seq" to ++sent, "eventType" to type, "aggregateId" to "x",
        "payload" to fields(*payload), "createdAt" to NINE,
    )

    /** Yaw sells and Mensah is the manager; the shift is open, and ten fans and five irons came in. */
    private fun morning(): Array<JsonObject> = arrayOf(
        staff("yaw", "cashier"), staff("mensah", "manager"), shiftOpened("shift"),
        product("fan", 30_000, "cost_price" to 20_000), product("iron", 10_000, "cost_price" to 7_000),
        goods("fan" to 10, "iron" to 5),
    )

    private fun staff(id: String, role: String, vararg more: Pair<String, Any?>) = event(
        "user.upserted", "user_id" to id, "full_name" to id, "role" to role, "pin_hash" to "SECRET", "password_hash" to "SECRET",
        "is_active" to 1, "created_at" to NINE, "updated_at" to NINE, *more,
    )

    /** [more] comes last, so it can change any of the fields. */
    private fun product(id: String, price: Long, vararg more: Pair<String, Any?>) = event(
        "product.upserted", "product_id" to id, "sku" to id.uppercase(), "name" to id, "unit_price" to price, "cost_price" to 0,
        "tax_rate_bp" to 0, "low_stock_threshold" to 0, "is_active" to 1, "version" to 1, "created_at" to NINE, "updated_at" to NINE, *more,
    )

    private fun goods(vararg lines: Pair<String, Int>) = event(
        "goods_received.created", "grnId" to UUID.randomUUID(), "receivedBy" to "mensah", "receivedAt" to NINE,
        "lines" to lines.map { (product, quantity) -> fields("productId" to product, "quantity" to quantity, "unitCost" to 0) },
    )

    private fun shiftOpened(id: String) =
        event("shift.opened", "shiftId" to id, "userId" to "yaw", "openingFloat" to 5_000, "openedAt" to NINE)

    private fun shiftClosed(id: String, expected: Long) = event(
        "shift.closed", "shiftId" to id, "userId" to "yaw", "cashCount" to expected, "expected" to expected, "variance" to 0, "closedAt" to NINE,
    )

    private fun item(product: String, quantity: Int, price: Long, vararg more: Pair<String, Any?>) = fields(
        "itemId" to UUID.randomUUID(), "productId" to product, "sku" to product.uppercase(), "name" to product, "quantity" to quantity,
        "unitPrice" to price, "discount" to 0, "taxRateBp" to 0, "tax" to 0, "lineTotal" to quantity * price, "priceSource" to "catalog", *more,
    )

    private fun sale(
        id: String, vararg items: JsonObject, device: String = "till-1", shift: String = "shift", cashier: String = "yaw", number: String = "R-$id",
    ): JsonObject {
        val total = items.sumOf { it.text("lineTotal")!!.toLong() }
        return event(
            "sale.created", "saleId" to id, "receiptNumber" to number, "shiftId" to shift, "cashierId" to cashier, "customerRef" to null,
            "currency" to "GHS", "createdAt" to NINE, "items" to items.toList(),
            "clientTotals" to fields("subtotal" to total, "discountTotal" to 0, "taxTotal" to 0, "total" to total),
            device = device,
        )
    }

    private fun payment(id: String, sale: String, method: String, amount: Long, vararg more: Pair<String, Any?>) = event(
        "payment.updated", "paymentId" to id, "saleId" to sale, "status" to "confirmed", "method" to method, "amount" to amount,
        "idempotencyKey" to "key-$id", "createdAt" to NINE, *more,
    )

    private fun refund(id: String, of: String, vararg items: JsonObject) = event(
        "sale.refunded", "refundSaleId" to id, "originalSaleId" to of, "receiptNumber" to "R-$id", "userId" to "mensah", "reason" to "faulty",
        "createdAt" to NINE, "refundedTotal" to items.sumOf { it.text("lineTotal")!!.toLong() }, "lines" to items.toList(),
    )

    private fun voided(id: String, of: String) = event(
        "sale.voided", "voidSaleId" to id, "originalSaleId" to of, "receiptNumber" to "R-$id", "userId" to "mensah", "reason" to "wrong item",
        "createdAt" to NINE,
    )


    private fun stock() =
        office.value("SELECT string_agg(product_id || ' ' || quantity, ', ' ORDER BY product_id COLLATE \"C\") FROM stock_on_hand")

    private fun confirmed() = office.value("SELECT coalesce(sum(amount), 0) FROM payments WHERE status = 'confirmed'")

    /** Sales, what they brought in, what was refunded, and the profit. */
    private fun dashboard(): List<String?> =
        office.rows(admin, "SELECT sales_count, revenue, refunds_total, gross_profit FROM public.dashboard_sales_daily").single()

    /** Everything a till can change, as one value. */
    private fun everything(): String? = office.value(
        listOf(
            "users", "products", "stock_on_hand", "stock_movements", "shifts", "sales", "sale_items", "payments", "customers",
            "customer_private_details", "hire_purchase_witnesses", "processed_events", "audit_log",
        ).joinToString(" UNION ALL ", "SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (", ") t") { "SELECT t::text AS x FROM $it t" },
    )

    private companion object {
        const val NINE = "2026-12-20T09:00:00Z"
    }
}
