package com.businessstore.pos

import com.businessstore.pos.db.Database
import com.businessstore.pos.db.Schema
import java.sql.Connection
import java.sql.SQLException
import java.util.UUID
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlin.test.assertFailsWith

/** Runs all of them at the same moment and gives back what each returned or threw. */
fun together(vararg work: () -> Any?): List<Any?> {
    val pool = Executors.newFixedThreadPool(work.size)
    try {
        return pool.invokeAll(work.map { Callable { runCatching(it).getOrElse { failure -> failure as SQLException } } })
            .map { it.get() }
    } finally {
        pool.shutdownNow()
    }
}

/**
 * A database with every migration applied, for testing what the office can do.
 *
 * [signedIn] and [value] with a person run the way Supabase runs a request: under
 * its API role, signed in as that person. Everything else runs as the owner.
 */
class OfficeDb private constructor(val db: Database) {

    companion object {
        /** Every migration applied, no rows. */
        fun empty(): OfficeDb {
            val db = Database.from(TestDb.dataSource)
            Schema.apply(db)
            SupabaseMigrations.ensure(db)
            val office = OfficeDb(db)
            office.run("TRUNCATE auth.users, products, customers, sales, users, audit_log CASCADE")
            return office
        }
    }

    // ---- as the owner ----

    fun rows(sql: String, vararg params: Any?): List<List<String?>> = db.read { read(it, sql, params) }

    fun row(sql: String, vararg params: Any?): List<String?> = rows(sql, *params).single()

    fun value(sql: String, vararg params: Any?): String? = row(sql, *params).single()

    fun run(sql: String, vararg params: Any?) {
        db.read { conn -> prepare(conn, sql, params).use { it.execute() } }
    }

    // ---- as someone signed in ----

    fun <T> signedIn(person: UUID?, role: String = "authenticated", block: (Connection) -> T): T = db.read { conn ->
        conn.createStatement().use { it.execute("SET ROLE $role") }
        try {
            read(conn, "SELECT set_config('request.jwt.claim.sub', ?, false)", arrayOf(person?.toString() ?: ""))
            block(conn)
        } finally {
            conn.createStatement().use { it.execute("RESET ROLE") }
        }
    }

    fun rows(person: UUID, sql: String, vararg params: Any?): List<List<String?>> =
        signedIn(person) { read(it, sql, params) }

    fun value(person: UUID, sql: String, vararg params: Any?): String? = rows(person, sql, *params).single().single()

    /** The call must fail, and [reason] must be in the message. */
    fun refused(person: UUID?, reason: String, sql: String, vararg params: Any?, role: String = "authenticated"): SQLException {
        val failure = assertFailsWith<SQLException>("went through: $sql ${params.toList()}") {
            signedIn(person, role) { read(it, sql, params) }
        }
        check(reason in failure.message.orEmpty()) { "expected \"$reason\", got: ${failure.message}" }
        return failure
    }

    /** The way a till server asks: with the public key, signed in as nobody. */
    fun asPublic(sql: String, vararg params: Any?): List<List<String?>> = signedIn(null, "anon") { read(it, sql, params) }

    // ---- people and things ----

    fun person(name: String, role: String, active: Boolean = true): UUID = UUID.randomUUID().also {
        run("INSERT INTO auth.users (id) VALUES (?)", it)
        run("INSERT INTO profiles (id, full_name, role, is_active) VALUES (?, ?, ?, ?)", it, name, role, active)
    }

    fun customer(staffNumber: String?, name: String): UUID = UUID.randomUUID().also {
        run("INSERT INTO customers (customer_id, staff_number, full_name) VALUES (?, ?, ?)", it, staffNumber, name)
    }

    fun product(price: Long, taxBp: Long = 0, stock: Long? = null): String = UUID.randomUUID().toString().also {
        run(
            "INSERT INTO products (product_id, device_id, sku, name, unit_price, tax_rate_bp, created_at, updated_at) " +
                "VALUES (?, 'till-1', ?, ?, ?, ?, now(), now())",
            it, "SKU-${it.take(8)}", "Item ${it.take(8)}", price, taxBp,
        )
        if (stock != null) run("INSERT INTO stock_on_hand (product_id, quantity, updated_at) VALUES (?, ?, now())", it, stock)
    }

    private fun prepare(conn: Connection, sql: String, params: Array<out Any?>) = conn.prepareStatement(sql).also { st ->
        params.forEachIndexed { index, value -> st.setObject(index + 1, value) }
    }

    private fun read(conn: Connection, sql: String, params: Array<out Any?>): List<List<String?>> =
        prepare(conn, sql, params).use { st ->
            st.executeQuery().use { rs ->
                buildList { while (rs.next()) add((1..rs.metaData.columnCount).map { rs.getObject(it)?.toString() }) }
            }
        }
}
