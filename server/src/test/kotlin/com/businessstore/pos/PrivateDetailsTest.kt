package com.businessstore.pos

import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.sql.SQLException
import java.util.UUID
import kotlin.test.assertEquals

/**
 * Private details as the owner decided them (migration 0013): Ghana card numbers,
 * districts or stations, and witnesses. Only managers and admins see them, only through
 * functions, and every view and every change is in the activity log without the values.
 */
class PrivateDetailsTest {

    private lateinit var office: OfficeDb
    private lateinit var admin: UUID
    private lateinit var manager: UUID
    private lateinit var cashier: UUID
    private lateinit var esi: UUID
    private lateinit var kojo: UUID

    @BeforeEach
    fun reset() {
        office = OfficeDb.empty()
        admin = office.person("Ama Admin", "admin")
        manager = office.person("Mansa Manager", "manager")
        cashier = office.person("Kwame Cashier", "cashier")
        esi = office.customer("S-1", "Esi Customer")
        kojo = office.customer("00123", "Kojo Customer")
        office.rows(admin, "SELECT public.admin_set_hp_rate(250)")
        office.run("TRUNCATE audit_log")
    }

    // ------------------------------------------------------------------
    // Who may see them
    // ------------------------------------------------------------------

    @Test
    fun `nobody opens the tables directly, not even an admin`() {
        details(esi, card = CARD, district = "Accra Central")
        witness(esi, name = "Kwame Mensah")
        for ((table, column) in listOf("customer_private_details" to "ghana_card", "hire_purchase_witnesses" to "phone")) {
            for (attempt in listOf(
                "SELECT count($column) FROM public.$table",
                "UPDATE public.$table SET $column = NULL RETURNING 1",
                "DELETE FROM public.$table RETURNING 1",
                "INSERT INTO public.$table SELECT * FROM public.$table RETURNING 1",
            )) {
                office.refused(admin, "permission denied", attempt)
                office.refused(null, "permission denied", attempt, role = "anon")
                office.refused(null, "permission denied", attempt, role = "service_role")
            }
        }
    }

    @Test
    fun `only a manager or an admin opens, changes or lists them`() {
        details(esi, card = CARD, district = "Accra Central")
        val left = office.person("Former Manager", "manager", active = false)
        val before = everything()
        for (attempt in listOf(
            "SELECT public.office_read_private_details('$esi')",
            "SELECT public.office_save_private_details('$esi', '', '')",
            "SELECT public.office_save_witness(gen_random_uuid(), '$esi', NULL, 'Mine', NULL, NULL, NULL, NULL)",
            "SELECT public.office_remove_witness(gen_random_uuid())",
            "SELECT public.office_private_details_masked()",
            "SELECT public.office_hp_list()",
        )) {
            for (person in listOf(cashier, left)) office.refused(person, "only a manager or an admin", attempt)
            office.refused(null, "permission denied", attempt, role = "anon")
        }
        assertEquals(before, everything())
    }

    @Test
    fun `an opening gives everything, and the log says who opened whose`() {
        details(esi, card = CARD, district = "Accra Central")
        witness(esi, name = "Kwame Mensah", phone = "0244987654", card = "NGA 987654321 0", address = "GA-123-4567")
        office.run("TRUNCATE audit_log")
        val opened = office.rows(
            manager,
            "SELECT x->>'ghana_card', x->>'district_station', w->>'full_name', w->>'phone', w->>'ghana_card', w->>'address' " +
                "FROM public.office_read_private_details(?) x, jsonb_array_elements(x->'witnesses') w",
            esi,
        )
        assertEquals(
            listOf(listOf(CARD, "Accra Central", "Kwame Mensah", "0244987654", "NGA-987654321-0", "GA-123-4567")),
            opened,
        )
        assertEquals(
            listOf(listOf("customer.private_opened", manager.toString(), esi.toString())),
            office.rows("SELECT action, actor_id, entity_id FROM audit_log"),
        )
        office.refused(manager, "customer not found", "SELECT public.office_read_private_details(?)", UUID.randomUUID())
    }

    @Test
    fun `lists are masked, and only the hire purchase list shows the district`() {
        details(esi, card = CARD, district = "Accra Central")
        val contract = contract(esi)
        contract(kojo)
        witness(esi, contract = contract, name = "Kwame Mensah", phone = "0244987654", card = "NGA9876543210", address = "GA-1")
        witness(kojo, name = "Abena", phone = "12345")
        assertEquals(
            listOf(
                listOf("GHA-*******89-0", "true", "K*** M***", "*******654", "NGA-*******21-0", "true"),
                listOf(null, "false", "A***", "*******", null, "false"),
            ).sortedBy { it.toString() },
            office.rows(
                manager,
                "SELECT x->>'ghana_card', x->>'has_district_station', w->>'full_name', w->>'phone', w->>'ghana_card', w->>'has_address' " +
                    "FROM jsonb_array_elements(public.office_private_details_masked()) x, jsonb_array_elements(x->'witnesses') w",
            ).sortedBy { it.toString() },
        )

        assertEquals(
            listOf(listOf(manager.toString(), """{"customers": 2}""")),
            office.rows("SELECT actor_id, details FROM audit_log WHERE action = 'customer.private_listed'"),
        )

        // Staff, staff number, district or station, telephone, item, brand, quantity, unit price, interest, total, months.
        office.run("UPDATE customers SET phone = '0200000000' WHERE customer_id = ?", esi)
        office.run("TRUNCATE audit_log")
        assertEquals(
            listOf(
                listOf("Esi Customer", "S-1", "Accra Central", "0200000000", "LG", "1", "30000", "9000", "39000", "12", "true"),
                listOf("Kojo Customer", "00123", null, null, "LG", "1", "30000", "9000", "39000", "12", "false"),
            ),
            office.rows(
                manager,
                "SELECT x->>'full_name', x->>'staff_number', x->>'district_station', x->>'phone', x->>'brand', x->>'quantity', " +
                    "x->>'retail_price', x->>'interest_amount', x->>'total_amount', x->>'duration_months', x->>'has_witness' " +
                    "FROM jsonb_array_elements(public.office_hp_list()) x ORDER BY 1",
            ),
        )
        assertEquals(listOf(listOf("hp.list_opened", manager.toString())), office.rows("SELECT action, actor_id FROM audit_log"))
    }

    // ------------------------------------------------------------------
    // Changing them
    // ------------------------------------------------------------------

    @Test
    fun `saving logs which fields changed, and saving the same again logs nothing`() {
        details(esi, card = " gha 123456789-0 ", district = " Accra Central ")
        assertEquals(listOf(CARD, "Accra Central", manager.toString()), saved(esi))
        details(esi, card = CARD, district = "Accra Central", by = admin)
        details(esi, card = null, district = null, by = admin)
        assertEquals(listOf(CARD, "Accra Central", manager.toString()), saved(esi), "null leaves a field as it is")
        details(esi, card = null, district = "", by = admin)
        assertEquals(listOf(CARD, null, admin.toString()), saved(esi), "an empty text removes it")
        assertEquals(
            listOf(
                listOf("customer.private_saved", manager.toString(), """{"fields": ["ghana_card", "district_station"]}"""),
                listOf("customer.private_saved", admin.toString(), """{"fields": ["district_station"]}"""),
            ),
            office.rows("SELECT action, actor_id, details FROM audit_log ORDER BY seq"),
        )
    }

    @Test
    fun `a card number that can't be right is refused, and the message doesn't repeat it`() {
        for (wrong in listOf("GHA-12345678-0", "GHA-1234567890-1", "1234567890123", "GH-123456789-0", "GHA-12345678X-0")) {
            val failure = office.refused(manager, "like GHA-123456789-0", SAVE, esi, wrong, null)
            check(wrong !in failure.message.orEmpty()) { "${failure.message}" }
        }
        office.refused(manager, "too long", SAVE, esi, null, "x".repeat(121))
        office.refused(manager, "customer not found", SAVE, UUID.randomUUID(), CARD, null)
        assertEquals("0", office.value("SELECT count(*) FROM customer_private_details"))
    }

    @Test
    fun `two people who save different fields at once keep both`() {
        repeat(10) {
            val answers = together(
                { details(esi, card = CARD, district = null, by = admin) },
                { details(esi, card = null, district = "Accra Central") },
            )
            assertEquals(emptyList(), answers.filterIsInstance<SQLException>().map { it.message })
            assertEquals(listOf(CARD, "Accra Central"), saved(esi).take(2))
            details(esi, card = "", district = "")
        }
    }

    // ------------------------------------------------------------------
    // Witnesses
    // ------------------------------------------------------------------

    @Test
    fun `a witness sent twice is one witness, and joins the contract later`() {
        val id = UUID.randomUUID()
        repeat(2) { witness(esi, id = id, name = "Kwame Mensah", phone = "0244987654", address = "GA-1") }
        val contract = contract(esi)
        office.run("TRUNCATE audit_log")
        repeat(2) { witness(esi, id = id, contract = contract, signedOn = "2026-12-01", by = admin) }
        assertEquals(
            listOf(listOf("Kwame Mensah", "0244987654", contract.toString(), "2026-12-01", admin.toString())),
            office.rows("SELECT full_name, phone, contract_id, form_signed_on, form_checked_by FROM hire_purchase_witnesses"),
        )
        assertEquals(
            listOf(listOf("hp.witness_saved", """["contract", "form_signed_on"]""", admin.toString())),
            office.rows("SELECT action, details->>'fields', details->>'checked_by' FROM audit_log"),
        )
    }

    @Test
    fun `a witness belongs to one customer and one contract`() {
        val first = contract(esi)
        val second = contract(esi)
        val kojos = contract(kojo)
        val id = witness(esi, contract = first, name = "Kwame Mensah")
        refusedWitness("this witness belongs to another customer", kojo, id = id, name = "Abena")
        refusedWitness("this contract belongs to another customer", esi, contract = kojos, name = "Abena")
        refusedWitness("this witness is on another contract", esi, id = id, contract = second)
        refusedWitness("this contract already has a witness", esi, contract = first, name = "Abena")
        refusedWitness("enter the name of the witness", esi, name = " ")
        refusedWitness("like GHA-123456789-0", esi, name = "Abena", card = "GHA-1")
        refusedWitness("the form cannot be signed in the future", esi, id = id, signedOn = office.value("SELECT shop_today() + 1"))
        assertEquals("1", office.value("SELECT count(*) FROM hire_purchase_witnesses"))

        // Two at once for the same contract: one of them gets it.
        val answers = together(
            { witness(esi, contract = second, name = "Abena") }, { witness(esi, contract = second, name = "Yaw", by = admin) },
        )
        assertEquals(1, answers.count { it is SQLException && "already has a witness" in it.message.orEmpty() }, "$answers")
    }

    @Test
    fun `a witness on the wrong contract can be removed and saved on the right one`() {
        val (wrong, right) = List(2) { contract(esi) }
        val id = witness(esi, contract = wrong, name = "Kwame Mensah")
        repeat(2) { office.rows(manager, REMOVE, id) } // pressed twice
        witness(esi, contract = right, name = "Kwame Mensah")
        witness(esi, contract = wrong, name = "Abena")
        assertEquals(
            listOf(listOf("Abena", wrong.toString()), listOf("Kwame Mensah", right.toString())),
            office.rows("SELECT full_name, contract_id FROM hire_purchase_witnesses WHERE full_name IS NOT NULL ORDER BY full_name"),
        )
        assertEquals(
            listOf(listOf(manager.toString(), id.toString(), """{"contract_id": "$wrong", "customer_id": "$esi"}""")),
            office.rows("SELECT actor_id, entity_id, details FROM audit_log WHERE action = 'hp.witness_removed'"),
        )
    }

    @Test
    fun `a removed witness stays removed, also when the same save arrives again`() {
        val wrong = contract(esi)
        val id = UUID.randomUUID()
        val save = arrayOf<Any?>(id, esi, wrong, "Kwame Mensah", "0244987654", CARD, "GA-1", "2026-12-01")
        office.rows(manager, WITNESS, *save)
        office.rows(manager, REMOVE, id)
        office.refused(manager, "this witness was removed", WITNESS, *save)

        // Nothing about them is left, in the table or in what a page gets.
        assertEquals(
            "0",
            office.value(
                "SELECT num_nonnulls(contract_id, full_name, phone, ghana_card, address, form_signed_on, form_checked_by, form_checked_at) " +
                    "FROM hire_purchase_witnesses WHERE witness_id = ?", id,
            ),
        )
        assertEquals("[]", office.value(manager, "SELECT public.office_read_private_details(?)->>'witnesses'", esi))
        assertEquals("[]", office.value(manager, "SELECT public.office_private_details_masked(?)", esi))
        witness(esi, contract = wrong, name = "Abena") // the contract is free again
        office.refused(manager, "witness not found", REMOVE, UUID.randomUUID())
    }

    // ------------------------------------------------------------------
    // The activity log
    // ------------------------------------------------------------------

    @Test
    fun `every change to a customer is in the log, with the old and the new staff number`() {
        // As the phone app's form does it.
        val yaw = UUID.randomUUID()
        office.rows(admin, "INSERT INTO public.customers (customer_id, full_name, staff_number, phone) VALUES (?, 'Yaw', '9001', '0244123456') RETURNING 1", yaw)
        office.rows(admin, "UPDATE public.customers SET staff_number = '9002', phone = '0200000000', updated_at = now() WHERE customer_id = ? RETURNING 1", yaw)
        office.rows(admin, "UPDATE public.customers SET full_name = 'Yaw', updated_at = now() WHERE customer_id = ? RETURNING 1", yaw) // nothing new
        assertEquals(
            listOf(
                listOf("customer.added", admin.toString(), """{"staff_number": "9001"}"""),
                listOf(
                    "customer.changed", admin.toString(),
                    """{"fields": ["staff_number", "phone"], "staff_number": {"to": "9002", "from": "9001"}}""",
                ),
            ),
            office.rows("SELECT action, actor_id, details FROM audit_log WHERE entity_id = ? ORDER BY seq", yaw.toString()),
        )
    }

    @Test
    fun `no private value ever gets into the log`() {
        details(esi, card = CARD, district = "Accra Central")
        val contract = contract(esi)
        val id = witness(esi, contract = contract, name = "Kwame Mensah", phone = "0244987654", card = "NGA9876543210", address = "GA-123")
        office.rows(manager, "SELECT public.office_read_private_details(?)", esi)
        office.rows(manager, "SELECT public.office_hp_list()")
        office.rows(manager, "SELECT public.office_private_details_masked()")
        office.rows(manager, REMOVE, id)
        details(esi, card = "", district = "")
        assertEquals(
            emptyList(),
            office.rows("SELECT details FROM audit_log WHERE details::text ~* '123456789|987654321|accra|mensah|0244|GA-123'"),
        )
        assertEquals("0", office.value("SELECT count(*) FROM customer_private_details WHERE ghana_card IS NOT NULL OR district_station IS NOT NULL"))
    }

    // ------------------------------------------------------------------
    // Helpers
    // ------------------------------------------------------------------

    private fun details(customer: UUID, card: String?, district: String?, by: UUID = manager) {
        office.rows(by, SAVE, customer, card, district)
    }

    private fun saved(customer: UUID): List<String?> =
        office.row("SELECT ghana_card, district_station, updated_by FROM customer_private_details WHERE customer_id = ?", customer)

    private fun witness(
        customer: UUID, id: UUID = UUID.randomUUID(), contract: UUID? = null, name: String? = null, phone: String? = null,
        card: String? = null, address: String? = null, signedOn: String? = null, by: UUID = manager,
    ): UUID {
        office.rows(by, WITNESS, id, customer, contract, name, phone, card, address, signedOn)
        return id
    }

    private fun refusedWitness(
        reason: String, customer: UUID, id: UUID = UUID.randomUUID(), contract: UUID? = null, name: String? = null,
        card: String? = null, signedOn: String? = null,
    ) {
        office.refused(admin, reason, WITNESS, id, customer, contract, name, null, card, null, signedOn)
    }

    /** GHS 300.00 over 12 months at 2.5% a month: 90.00 interest. */
    private fun contract(customer: UUID): UUID = UUID.fromString(
        office.value(
            admin,
            "SELECT public.admin_create_hire_purchase_contract(?, ?, ?, 1, 'LG', 0, 'cash', NULL, 12, public.shop_today(), 39000)",
            UUID.randomUUID(), customer, office.product(30_000),
        ),
    )

    /** The private tables and the activity log, as one value. */
    private fun everything(): String? = office.value(
        listOf("customer_private_details", "hire_purchase_witnesses", "audit_log")
            .joinToString(" UNION ALL ", "SELECT md5(string_agg(x, '|' ORDER BY x)) FROM (", ") t") { "SELECT t::text AS x FROM $it t" },
    )

    private companion object {
        const val CARD = "GHA-123456789-0"
        const val SAVE = "SELECT public.office_save_private_details(?, ?, ?)"
        const val WITNESS = "SELECT public.office_save_witness(?, ?, ?, ?, ?, ?, ?, ?::date)"
        const val REMOVE = "SELECT public.office_remove_witness(?)"
    }
}
