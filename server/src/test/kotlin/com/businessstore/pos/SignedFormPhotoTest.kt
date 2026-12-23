package com.businessstore.pos

import org.junit.jupiter.api.BeforeEach
import org.junit.jupiter.api.Test
import java.util.Base64
import java.util.UUID
import kotlin.random.Random
import kotlin.test.assertEquals

/**
 * The photo of a signed form (migration 0016). It shows card numbers, an address and
 * signatures, so only managers and admins reach it, only through functions, and the
 * activity log says each time who added, opened or removed it.
 */
class SignedFormPhotoTest {

    private lateinit var office: OfficeDb
    private lateinit var admin: UUID
    private lateinit var manager: UUID
    private lateinit var esi: UUID
    private lateinit var form: UUID

    @BeforeEach
    fun reset() {
        office = OfficeDb.empty()
        admin = office.person("Ama Admin", "admin")
        manager = office.person("Mansa Manager", "manager")
        esi = office.customer("S-1", "Esi Customer")
        form = witness(signedOn = "2026-12-01")
        office.run("TRUNCATE audit_log")
    }

    @Test
    fun `a manager adds the photo and opens it again, and the log says so without the photo`() {
        val photo = jpeg(200_000)
        repeat(2) { add(photo) } // sent twice
        assertEquals(photo, open(admin))
        val other = jpeg(1_000)
        add(other, by = admin)
        assertEquals(other, open())
        assertEquals(
            listOf(
                listOf("hp.form_photo_saved", manager.toString(), "false"),
                listOf("hp.form_photo_opened", admin.toString(), null),
                listOf("hp.form_photo_saved", admin.toString(), "true"),
                listOf("hp.form_photo_opened", manager.toString(), null),
            ),
            office.rows("SELECT action, actor_id, details->>'replaced' FROM audit_log ORDER BY seq"),
        )
        assertEquals("0", office.value("SELECT count(*) FROM audit_log WHERE entity_id <> ? OR length(details::text) > 200", form.toString()))
    }

    @Test
    fun `private details say who added a photo and when`() {
        fun shown() = office.value(manager, "SELECT public.office_read_private_details(?)->'witnesses'->0->>'photo_added_by'", esi)
        assertEquals(null, shown())
        add(jpeg(1_000), by = admin)
        assertEquals("Ama Admin", shown())
    }

    @Test
    fun `nobody else reaches it, and nobody opens the table`() {
        add(jpeg(1_000))
        val cashier = office.person("Kwame Cashier", "cashier")
        val left = office.person("Former Manager", "manager", active = false)
        for (attempt in listOf(
            "SELECT public.office_save_form_photo('$form', '')",
            "SELECT public.office_open_form_photo('$form')",
            "SELECT public.office_remove_form_photo('$form')",
        )) {
            for (person in listOf(cashier, left)) office.refused(person, "only a manager or an admin", attempt)
            office.refused(null, "permission denied", attempt, role = "anon")
            office.refused(null, "permission denied", attempt, role = "service_role")
        }
        for (attempt in listOf("SELECT photo FROM public.hire_purchase_form_photos", "DELETE FROM public.hire_purchase_form_photos RETURNING 1")) {
            office.refused(admin, "permission denied", attempt)
            office.refused(null, "permission denied", attempt, role = "service_role")
        }
        assertEquals("1", office.value("SELECT count(*) FROM hire_purchase_form_photos"))
    }

    @Test
    fun `only a photo of a signed form is taken, up to 500 KB`() {
        add(jpeg(512_000))
        refusedPhoto("the photo is too big", jpeg(512_001))
        refusedPhoto("this is not a photo", "not base64!")
        refusedPhoto("this is not a photo", null)
        refusedPhoto("this is not a photo", "")
        refusedPhoto("this is not a photo", Base64.getEncoder().encodeToString("<svg onload=alert(1)>".toByteArray()))
        refusedPhoto("witness not found", jpeg(1_000), UUID.randomUUID())
        refusedPhoto("save the date on the form first", jpeg(1_000), witness(signedOn = null))
        assertEquals("512000", office.value("SELECT octet_length(photo) FROM hire_purchase_form_photos"))
    }

    @Test
    fun `removing the photo, or its witness, removes it for good`() {
        add(jpeg(1_000))
        repeat(2) { office.rows(manager, REMOVE, form) } // pressed twice
        office.refused(manager, "there is no photo of this form", OPEN, form)
        add(jpeg(1_000))
        office.rows(manager, "SELECT public.office_remove_witness(?)", form)
        assertEquals("0", office.value("SELECT count(*) FROM hire_purchase_form_photos"))
        refusedPhoto("witness not found", jpeg(1_000))
        assertEquals(
            listOf(listOf("hp.form_photo_removed"), listOf("hp.witness_removed")),
            office.rows("SELECT action FROM audit_log WHERE action LIKE '%removed' ORDER BY seq"),
        )
    }

    private fun witness(signedOn: String?): UUID = UUID.randomUUID().also {
        office.rows(manager, "SELECT public.office_save_witness(?, ?, NULL, 'Kwame Mensah', NULL, NULL, NULL, ?::date)", it, esi, signedOn)
    }

    /** What a page sends: `size` bytes that begin like a JPEG. */
    private fun jpeg(size: Int): String {
        val bytes = Random.nextBytes(size)
        byteArrayOf(0xFF.toByte(), 0xD8.toByte(), 0xFF.toByte()).copyInto(bytes)
        return Base64.getEncoder().encodeToString(bytes)
    }

    private fun add(photo: String, by: UUID = manager) {
        office.rows(by, SAVE, form, photo)
    }

    private fun open(by: UUID = manager) = office.value(by, OPEN, form)

    private fun refusedPhoto(reason: String, photo: String?, of: UUID = form) = office.refused(manager, reason, SAVE, of, photo)

    private companion object {
        const val SAVE = "SELECT public.office_save_form_photo(?, ?)"
        const val OPEN = "SELECT public.office_open_form_photo(?)"
        const val REMOVE = "SELECT public.office_remove_form_photo(?)"
    }
}
