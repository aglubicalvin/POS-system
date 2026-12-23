package com.businessstore.pos

import com.businessstore.pos.db.Database
import com.businessstore.pos.db.Schema
import com.zaxxer.hikari.HikariConfig
import com.zaxxer.hikari.HikariDataSource
import org.junit.jupiter.api.Test
import java.nio.file.Files
import java.sql.Connection
import java.sql.ResultSet
import java.sql.SQLException
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertTrue

/**
 * Proves the committed migration set replays on a **clean** database.
 *
 * Every test here creates its own throwaway database inside the embedded
 * PostgreSQL cluster, bootstraps only the canonical POS schema plus the Supabase
 * shim (roles, `auth.users`, `auth.uid()`), and then applies every file in
 * `supabase/migrations` in filename order — one `execute` per file,
 * no manual steps, no repair statements. The development project is never
 * touched: this cluster is a disposable local instance.
 *
 * It also exercises the rollbacks on the same throwaway database, because a
 * rollback that has never been run is a guess.
 */
class CleanReplayMigrationTest {

    // ------------------------------------------------------------------
    // Disposable database
    // ------------------------------------------------------------------

    private class Replay(val db: Database, val name: String)

    private fun replay(): Replay {
        val name = "clean_replay_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val url = TestDb.dataSource.connection.use { conn ->
            val meta = conn.metaData
            val base = meta.url
            val user = meta.userName
            conn.createStatement().use { it.execute("CREATE DATABASE $name") }
            base to user
        }
        val withoutQuery = url.first.substringBefore('?')
        val trim = withoutQuery.substringBeforeLast('/')
        val tail = if (url.first.contains('?')) "?" + url.first.substringAfter('?') else ""
        val config = HikariConfig().apply {
            jdbcUrl = "$trim/$name$tail"
            username = url.second
            password = ""
            driverClassName = "org.postgresql.Driver"
            maximumPoolSize = 2
            poolName = "clean-replay-$name"
        }
        val db = Database(HikariDataSource(config))
        return Replay(db, name)
    }

    private fun discard(replay: Replay) {
        replay.db.close()
        TestDb.dataSource.connection.use { conn ->
            conn.createStatement().use { it.execute("DROP DATABASE IF EXISTS ${replay.name}") }
        }
    }

    /** The shim, then the canonical schema, then every migration in order, [upTo] being the last. No intervention. */
    private fun bootstrap(replay: Replay, upTo: String = "9999") {
        replay.db.read { conn -> SupabaseMigrations.installSupabaseShim(conn) }
        Schema.apply(replay.db)
        for (file in SupabaseMigrations.FILES.filter { it.take(4) <= upTo }) apply(replay.db, file)
    }

    private fun onCleanDatabase(upTo: String = "9999", block: (Database) -> Unit) {
        val replay = replay()
        try {
            bootstrap(replay, upTo)
            block(replay.db)
        } finally {
            discard(replay)
        }
    }

    private fun apply(db: Database, file: String) {
        // Windows checkouts have \r\n, which would end up inside the functions' text.
        val sql = Files.readString(SupabaseMigrations.migrationsDir().resolve(file)).replace("\r\n", "\n")
        db.read { conn -> conn.createStatement().use { it.execute(sql) } }
    }

    // ------------------------------------------------------------------
    // Introspection helpers
    // ------------------------------------------------------------------

    private fun <T> query(db: Database, sql: String, block: (ResultSet) -> T): T =
        db.read { conn -> conn.createStatement().use { st -> st.executeQuery(sql).use(block) } }

    private fun scalarString(db: Database, sql: String): String? =
        query(db, sql) { rs -> if (rs.next()) rs.getString(1) else null }

    private fun tableExists(db: Database, name: String): Boolean =
        scalarString(db, "SELECT to_regclass('public.$name')::text") != null

    private fun functionExists(db: Database, signature: String): Boolean =
        scalarString(db, "SELECT to_regprocedure('$signature')::text") != null

    private fun columns(db: Database, table: String): Set<String> = query(
        db,
        """
        SELECT column_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = '$table'
        """.trimIndent(),
    ) { rs -> buildSet { while (rs.next()) add(rs.getString(1)) } }

    /** `roles::text` is Postgres' array literal, e.g. `{authenticated}` or `{public}`. */
    private fun policyRoles(db: Database, policy: String): String? = scalarString(
        db,
        "SELECT roles::text FROM pg_policies WHERE schemaname = 'public' AND policyname = '$policy'",
    )

    private fun strings(db: Database, sql: String): List<String> =
        query(db, sql) { rs -> buildList { while (rs.next()) add(rs.getString(1)) } }.sorted()

    private fun tablesWithoutRules(db: Database): List<String> = strings(
        db,
        """
        SELECT relname FROM pg_class
         WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND NOT relrowsecurity
        """.trimIndent(),
    )

    /** Every right a role holds on a table or view, or on a single column of it, as `users SELECT`. */
    private fun rightsOf(db: Database, role: String): List<String> = strings(
        db,
        """
        SELECT c.relname || ' ' || r.name
          FROM pg_class c
         CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS r(name)
         WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm')
           AND CASE WHEN r.name IN ('SELECT', 'INSERT', 'UPDATE', 'REFERENCES')
                    THEN has_any_column_privilege('$role', c.oid, r.name)
                    ELSE has_table_privilege('$role', c.oid, r.name) END
        """.trimIndent(),
    )

    /** Functions `role` can call. Trigger functions are left out: PostgreSQL never lets anyone call those directly. */
    private fun functionsFor(db: Database, role: String): List<String> = strings(
        db,
        """
        SELECT p.oid::regprocedure::text FROM pg_proc p
         WHERE p.pronamespace = 'public'::regnamespace AND p.prorettype <> 'trigger'::regtype
           AND has_function_privilege('$role', p.oid, 'EXECUTE')
         ORDER BY 1
        """.trimIndent(),
    )

    /** Everything a migration can change in `public`, one line each, so two moments can be compared. */
    private fun schemaOf(db: Database): List<String> = strings(
        db,
        """
        SELECT 'table ' || c.relname || ' ' || c.relkind::text || ' rules=' || c.relrowsecurity
          FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v')
        UNION ALL
        SELECT 'column ' || c.relname || '.' || a.attname || ' ' || format_type(a.atttypid, a.atttypmod)
               || ' notnull=' || a.attnotnull || ' default=' || coalesce(pg_get_expr(d.adbin, d.adrelid), '')
          FROM pg_class c
          JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
          LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
         WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'v')
        UNION ALL
        SELECT 'constraint ' || conrelid::regclass || ' ' || conname || ' ' || pg_get_constraintdef(oid)
          FROM pg_constraint WHERE connamespace = 'public'::regnamespace
        UNION ALL
        SELECT 'index ' || indexdef FROM pg_indexes WHERE schemaname = 'public'
        UNION ALL
        SELECT 'policy ' || tablename || ' ' || policyname || ' ' || cmd || ' ' || roles::text
               || ' ' || coalesce(qual, '') || ' ' || coalesce(with_check, '')
          FROM pg_policies WHERE schemaname = 'public'
        UNION ALL
        SELECT 'view ' || viewname || ' ' || definition FROM pg_views WHERE schemaname = 'public'
        UNION ALL
        SELECT pg_get_functiondef(oid) FROM pg_proc WHERE pronamespace = 'public'::regnamespace
        """.trimIndent(),
    ) + listOf("anon", "authenticated", "service_role").flatMap { role ->
        // The other rights a table can have mean nothing on a view.
        val rights = rightsOf(db, role).filter { it.substringAfter(' ') in listOf("SELECT", "INSERT", "UPDATE", "DELETE") }
        (rights + functionsFor(db, role)).map { "$role: $it" }
    }

    /** What is in one and not in the other. */
    private fun changes(before: List<String>, after: List<String>): List<String> =
        (before - after.toSet()).map { "gone: $it" } + (after - before.toSet()).map { "new: $it" }

    /** The statement must be refused for lack of rights, not just match no rows. */
    private fun assertRefused(db: Database, role: String, userId: UUID?, sql: String) {
        val failure = assertFailsWith<SQLException>("$role could run: $sql") {
            asRole(db, role, userId) { conn -> conn.createStatement().use { it.execute(sql) } }
        }
        assertEquals("42501", failure.sqlState, "$sql: ${failure.message}")
    }

    private fun <T> asRole(db: Database, role: String, userId: UUID?, block: (Connection) -> T): T =
        db.read { conn ->
            conn.createStatement().use { it.execute("SET ROLE $role") }
            try {
                conn.prepareStatement("SELECT set_config('request.jwt.claim.sub', ?, false)").use { st ->
                    st.setString(1, userId?.toString() ?: "")
                    st.execute()
                }
                block(conn)
            } finally {
                conn.createStatement().use { it.execute("RESET ROLE") }
            }
        }

    // ------------------------------------------------------------------
    // Fixtures
    // ------------------------------------------------------------------

    private fun seedIdentity(db: Database, role: String, supervisor: Boolean): UUID {
        val id = UUID.randomUUID()
        db.transaction { conn ->
            conn.prepareStatement("INSERT INTO auth.users (id) VALUES (?)").use { st ->
                st.setObject(1, id)
                st.executeUpdate()
            }
            conn.prepareStatement(
                "INSERT INTO profiles (id, full_name, role, is_active, is_supervisor) VALUES (?, ?, ?, TRUE, ?)",
            ).use { st ->
                st.setObject(1, id)
                st.setString(2, "Replay $role")
                st.setString(3, role)
                st.setBoolean(4, supervisor)
                st.executeUpdate()
            }
        }
        return id
    }

    private fun seedSaleAndPayment(db: Database): Pair<String, String> {
        val saleId = "replay-sale"
        val paymentId = "replay-payment"
        val cashierId = "replay-cashier"
        db.transaction { conn ->
            conn.prepareStatement(
                """
                INSERT INTO users (user_id, device_id, full_name, role, mfa_enabled, failed_attempts,
                                   is_active, created_at, updated_at)
                VALUES (?, NULL, 'Replay Cashier', 'cashier', FALSE, 0, TRUE, now(), now())
                """.trimIndent(),
            ).use { st ->
                st.setString(1, cashierId)
                st.executeUpdate()
            }
            conn.prepareStatement(
                """
                INSERT INTO sales (sale_id, device_id, receipt_number, cashier_id, currency, subtotal,
                                   discount_total, tax_total, total, kind, status, sync_state, created_at)
                VALUES (?, 'replay-device', 'REPLAY-0001', ?, 'GHS', 500, 0, 0, 500, 'sale', 'completed',
                        'synced', now())
                """.trimIndent(),
            ).use { st ->
                st.setString(1, saleId)
                st.setString(2, cashierId)
                st.executeUpdate()
            }
            conn.prepareStatement(
                """
                INSERT INTO payments (payment_id, sale_id, method, amount, status, idempotency_key,
                                      provider, provider_ref, created_at, updated_at)
                VALUES (?, ?, 'mobile_money', 500, 'confirmed', 'replay-key', 'mtn', 'MM-REPLAY', now(), now())
                """.trimIndent(),
            ).use { st ->
                st.setString(1, paymentId)
                st.setString(2, saleId)
                st.executeUpdate()
            }
        }
        return saleId to paymentId
    }

    private fun seedStockMovement(db: Database) {
        db.transaction { conn ->
            conn.createStatement().use {
                it.execute(
                    """
                    INSERT INTO products (product_id, device_id, sku, name, unit_price, created_at, updated_at)
                    VALUES ('replay-product', 'replay-device', 'REPLAY-SKU', 'Replay product', 500, now(), now())
                    """.trimIndent(),
                )
                it.execute(
                    """
                    INSERT INTO stock_movements (movement_id, device_id, product_id, quantity_delta, reason_code,
                                                 user_id, occurred_at, created_at)
                    VALUES ('replay-movement', 'replay-device', 'replay-product', 5, 'goods_received',
                            'replay-cashier', now(), now())
                    """.trimIndent(),
                )
            }
        }
    }

    private fun postFault(
        db: Database,
        supervisorId: UUID,
        saleId: String,
        paymentId: String,
        faultId: String = "replay-fault",
    ): String {
        asRole(db, "authenticated", supervisorId) { conn ->
            conn.prepareStatement(
                """
                INSERT INTO public.faults (fault_id, sale_id, payment_id, reported_by_user_id,
                                           issue_summary, priority, status)
                VALUES (?, ?, ?, ?, 'replay witness tap', 'high', 'reported')
                """.trimIndent(),
            ).use { st ->
                st.setString(1, faultId)
                st.setString(2, saleId)
                st.setString(3, paymentId)
                st.setObject(4, supervisorId)
                st.executeUpdate()
            }
        }
        return faultId
    }

    private fun faultStatus(db: Database, faultId: String): String? =
        scalarString(db, "SELECT status FROM public.faults WHERE fault_id = '$faultId'")

    private fun paymentBlocked(db: Database, paymentId: String): Boolean? =
        scalarString(db, "SELECT blocked::text FROM public.payments WHERE payment_id = '$paymentId'")?.toBoolean()

    private fun moveFault(db: Database, userId: UUID, faultId: String, setClause: String): Int =
        asRole(db, "authenticated", userId) { conn ->
            conn.createStatement().use { st ->
                st.executeUpdate("UPDATE public.faults SET $setClause WHERE fault_id = '$faultId'")
            }
        }

    // ------------------------------------------------------------------
    // 1. Clean replay
    // ------------------------------------------------------------------

    @Test
    fun `every migration applies in order to a clean database`() {
        val replay = replay()
        try {
            bootstrap(replay)
            val db = replay.db

            // Canonical objects the migrations build on are still there.
            for (table in listOf("sales", "sale_items", "payments", "products", "stock_on_hand", "audit_log")) {
                assertTrue(tableExists(db, table), "canonical table $table missing")
            }

            // Every object the migrations up to 0009 advertise.
            for (table in listOf(
                "profiles", "product_categories", "product_price_audit", "customers",
                "payroll_deductions", "hire_purchase_contracts", "hire_purchase_payments",
                "approval_queues", "faults",
            )) {
                assertTrue(tableExists(db, table), "migration table $table missing")
            }
            for (fn in listOf(
                "public.is_admin()", "public.is_supervisor()", "public.process_approval_queues(uuid)",
                "public.admin_reconcile_mobile_money_payment(text,text,bigint)",
                "public.faults_guard_transition()", "public.faults_sync_payment_block()",
                "public.faults_escalation_queue()",
            )) {
                assertTrue(functionExists(db, fn), "function $fn missing")
            }
            assertTrue("blocked" in columns(db, "payments"), "payments.blocked missing")
            assertTrue("is_supervisor" in columns(db, "profiles"), "profiles.is_supervisor missing")

            // 0008: all 15 is_admin() policies are scoped to authenticated.
            val wrong = ADMIN_POLICIES.filter { policyRoles(db, it) != "{authenticated}" }
            assertTrue(wrong.isEmpty(), "policies not retargeted to authenticated: $wrong")
            assertEquals(15, ADMIN_POLICIES.size)

            // profiles_self_read is deliberately left on public.
            assertEquals("{public}", policyRoles(db, "profiles_self_read"))
        } finally {
            discard(replay)
        }
    }

    @Test
    fun `profiles_self_read still returns only the caller's own row`() {
        val replay = replay()
        try {
            bootstrap(replay)
            val db = replay.db
            val me = seedIdentity(db, "cashier", supervisor = false)
            val other = seedIdentity(db, "cashier", supervisor = false)

            val visible = asRole(db, "authenticated", me) { conn ->
                conn.createStatement().use { st ->
                    st.executeQuery("SELECT id::text FROM public.profiles").use { rs ->
                        buildSet { while (rs.next()) add(rs.getString(1)) }
                    }
                }
            }
            assertEquals(setOf(me.toString()), visible, "self-read leaked another profile")
            assertFalse(visible.contains(other.toString()))
        } finally {
            discard(replay)
        }
    }

    // ------------------------------------------------------------------
    // 2. Supervisor authorization
    // ------------------------------------------------------------------

    @Test
    fun `supervisor authorization distinguishes the flag from the admin role`() {
        val replay = replay()
        try {
            bootstrap(replay)
            val db = replay.db
            val supervisor = seedIdentity(db, "admin", supervisor = true)
            val plainAdmin = seedIdentity(db, "admin", supervisor = false)
            val flaggedCashier = seedIdentity(db, "cashier", supervisor = true)

            fun isSupervisor(id: UUID) = asRole(db, "authenticated", id) { conn ->
                conn.createStatement().use { st ->
                    st.executeQuery("SELECT public.is_supervisor()").use { rs -> rs.next(); rs.getBoolean(1) }
                }
            }

            assertTrue(isSupervisor(supervisor), "flagged admin must be a supervisor")
            assertFalse(isSupervisor(plainAdmin), "plain admin must not be a supervisor")
            assertFalse(isSupervisor(flaggedCashier), "the flag alone must not grant supervision")
        } finally {
            discard(replay)
        }
    }

    // ------------------------------------------------------------------
    // 3. Fault lifecycle, approval queue, payment blocking
    // ------------------------------------------------------------------

    @Test
    fun `fault lifecycle drives the approval queue and the payment block`() {
        val replay = replay()
        try {
            bootstrap(replay)
            val db = replay.db
            val supervisor = seedIdentity(db, "admin", supervisor = true)
            val plainAdmin = seedIdentity(db, "admin", supervisor = false)
            val (saleId, paymentId) = seedSaleAndPayment(db)
            val faultId = postFault(db, supervisor, saleId, paymentId)

            assertEquals("reported", faultStatus(db, faultId))
            assertEquals(false, paymentBlocked(db, paymentId))

            // Escalation feeds the supervisor's approval queue.
            assertEquals(1, moveFault(db, supervisor, faultId, "status = 'with_approvals'"))
            val queued = scalarString(
                db,
                "SELECT count(*)::text FROM public.approval_queues WHERE entity_id = '$faultId' AND processed_at IS NULL",
            )
            assertEquals("1", queued, "escalation must insert one approval-queue row")

            // Posting the defect blocks the linked payment.
            assertEquals(1, moveFault(db, supervisor, faultId, "status = 'posted', is_defect = TRUE"))
            assertEquals("posted", faultStatus(db, faultId))
            assertEquals(true, paymentBlocked(db, paymentId), "posted defect must block the payment")

            // Withdrawing the defect while still posted unblocks the payment again.
            assertEquals(1, moveFault(db, supervisor, faultId, "is_defect = FALSE"))
            assertEquals(false, paymentBlocked(db, paymentId), "clearing is_defect must unblock the payment")
            assertEquals(1, moveFault(db, supervisor, faultId, "is_defect = TRUE"))
            assertEquals(true, paymentBlocked(db, paymentId))

            // A plain admin can read the fault but cannot move it.
            val adminUpdates = moveFault(db, plainAdmin, faultId, "status = 'closed'")
            assertEquals(0, adminUpdates, "RLS must hide the row from a plain admin's update")
            assertEquals("posted", faultStatus(db, faultId))

            // `posted` is terminal: a posted fault cannot jump back to reported,
            // and denial is only reachable from `with_approvals`.
            assertFailsWith<SQLException> { moveFault(db, supervisor, faultId, "status = 'reported'") }
            assertFailsWith<SQLException> {
                moveFault(db, supervisor, faultId, "status = 'denied', denial_reason = 'too late'")
            }

            // A second fault proves the reasonless-denial rule and denial unblocking.
            val secondFault = postFault(db, supervisor, saleId, paymentId, faultId = "replay-fault-2")
            assertEquals(1, moveFault(db, supervisor, secondFault, "status = 'with_approvals'"))
            assertFailsWith<SQLException> {
                moveFault(db, supervisor, secondFault, "status = 'denied', is_defect = FALSE")
            }
            assertEquals("with_approvals", faultStatus(db, secondFault))
            assertEquals(
                1,
                moveFault(
                    db,
                    supervisor,
                    secondFault,
                    "status = 'denied', is_defect = FALSE, denial_reason = 'no-show'",
                ),
            )
            assertEquals("denied", faultStatus(db, secondFault))
            assertFalse(
                scalarString(db, "SELECT payment_blocked::text FROM public.faults WHERE fault_id = '$secondFault'")!!.toBoolean(),
            )
            assertEquals(false, paymentBlocked(db, paymentId))
            assertEquals(1, moveFault(db, supervisor, secondFault, "status = 'closed'"))

            // The queue processor is limited to the caller's own queue.
            val processed = asRole(db, "authenticated", supervisor) { conn ->
                conn.prepareStatement("SELECT public.process_approval_queues(?)").use { st ->
                    st.setObject(1, supervisor)
                    st.executeQuery().use { rs -> rs.next(); rs.getInt(1) }
                }
            }
            assertEquals(2, processed, "both escalations must be in the supervisor's queue")
            val remaining = scalarString(
                db,
                "SELECT count(*)::text FROM public.approval_queues WHERE processed_at IS NULL",
            )
            assertEquals("0", remaining)
        } finally {
            discard(replay)
        }
    }

    // ------------------------------------------------------------------
    // 4. Who can reach which table
    // ------------------------------------------------------------------

    @Test
    fun `every table has access rules`() = onCleanDatabase { db ->
        assertEquals(emptyList(), tablesWithoutRules(db), "tables without row level security")
    }

    @Test
    fun `every table and view is on a list that says who may read it`() = onCleanDatabase { db ->
        val all = strings(
            db,
            "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm')",
        )
        // New tables start closed, so a migration must grant what the app reads. A forgotten one shows up here.
        assertEquals((APP_TABLES + APP_VIEWS + LOCKED_BY_0010 + ONLY_THROUGH_FUNCTIONS).sorted(), all)
    }

    @Test
    fun `the public key reaches no table and no view, and only the two functions of the tills`() = onCleanDatabase { db ->
        val supervisor = seedIdentity(db, "admin", supervisor = true)
        val (saleId, paymentId) = seedSaleAndPayment(db)
        postFault(db, supervisor, saleId, paymentId)

        assertEquals(emptyList(), rightsOf(db, "anon"), "rights the public key still holds")
        // PostgreSQL lets everyone run a new function, so each migration has to take that away.
        assertEquals(TILL_FUNCTIONS, functionsFor(db, "anon"), "functions the public key can run")
        // And the refusals are real. `users` holds the staff PIN hashes.
        assertRefused(db, "anon", null, "SELECT pin_hash FROM public.users")
        assertRefused(db, "anon", null, "UPDATE public.users SET role = 'admin'")
        for (table in listOf("payments", "customers", "faults", "approval_queues", "profiles", "sales")) {
            assertRefused(db, "anon", null, "SELECT count(*) FROM public.$table")
        }
        assertRefused(db, "anon", null, "SELECT public.is_supervisor()")
        assertRefused(db, "anon", null, "SELECT public.process_approval_queues('$supervisor')")
    }

    @Test
    fun `signed-in users read the app's tables and write only three of them`() = onCleanDatabase { db ->
        val expected = (APP_TABLES + APP_VIEWS + "stock_movements").map { "$it SELECT" } + APP_WRITES
        assertEquals(expected.sorted(), rightsOf(db, "authenticated"))
    }

    @Test
    fun `signed-in users can run only the functions meant for them`() = onCleanDatabase { db ->
        assertEquals(APP_FUNCTIONS.sorted(), functionsFor(db, "authenticated"))
    }

    @Test
    fun `an admin can't change money around the functions that check it`() = onCleanDatabase { db ->
        val admin = seedIdentity(db, "admin", supervisor = false)
        for (sql in listOf(
            "UPDATE public.hire_purchase_payments SET status = 'paid'",
            "UPDATE public.hire_purchase_contracts SET remaining_balance = 0",
            "UPDATE public.payroll_deductions SET status = 'paid'",
            "DELETE FROM public.payroll_deductions",
            "UPDATE public.payments SET status = 'confirmed'",
            "UPDATE public.sales SET total = 0",
            "DELETE FROM public.audit_log",
        )) {
            assertRefused(db, "authenticated", admin, sql)
        }
    }

    @Test
    fun `only an admin reads the stock history, and no signed-in user changes it`() = onCleanDatabase { db ->
        val admin = seedIdentity(db, "admin", supervisor = false)
        val cashier = seedIdentity(db, "cashier", supervisor = false)
        seedStockMovement(db)

        fun rowsSeenBy(user: UUID): Long = asRole(db, "authenticated", user) { conn ->
            conn.createStatement().use { st ->
                st.executeQuery("SELECT count(*) FROM public.stock_movements").use { rs -> rs.next(); rs.getLong(1) }
            }
        }
        assertEquals(1L, rowsSeenBy(admin), "the phone app's stock history needs this")
        assertEquals(0L, rowsSeenBy(cashier))
        assertRefused(db, "authenticated", admin, "UPDATE public.stock_movements SET quantity_delta = 50")
        assertRefused(db, "authenticated", admin, "DELETE FROM public.stock_movements")
        // Staff PIN hashes: closed even to a signed-in admin.
        assertRefused(db, "authenticated", admin, "SELECT pin_hash FROM public.users")
    }

    @Test
    fun `the check in the set-up guide finds nothing, and names whatever is left open`() = onCleanDatabase { db ->
        val guide = Files.readString(SupabaseMigrations.migrationsDir().resolve("../../SETUP.md")).replace("\r\n", "\n")
        val check = Regex("```sql\n(select c\\.relname as .*?)```", RegexOption.DOT_MATCHES_ALL)
            .find(guide)?.groupValues?.get(1) ?: error("SETUP.md has no check to run")
        assertEquals(emptyList(), strings(db, check))

        for ((mistake, name) in listOf(
            "ALTER TABLE public.users DISABLE ROW LEVEL SECURITY" to "users",
            "GRANT SELECT ON public.low_stock_overview TO anon" to "low_stock_overview",
            "GRANT TRUNCATE ON public.sales TO anon" to "sales",
            "GRANT UPDATE ON public.hire_purchase_payments TO authenticated" to "hire_purchase_payments",
            "GRANT DELETE ON public.customers TO authenticated" to "customers",
            // A right on a single column is enough to mark an instalment paid, or to read a hash.
            "GRANT UPDATE (status) ON public.hire_purchase_payments TO authenticated" to "hire_purchase_payments",
            "GRANT SELECT (pin_hash) ON public.users TO anon" to "users",
            // These read their tables with the owner's rights, so the access rules don't apply.
            "ALTER VIEW public.hire_purchase_overview SET (security_invoker = false)" to "hire_purchase_overview",
            "CREATE MATERIALIZED VIEW public.staff AS SELECT * FROM public.users; GRANT SELECT ON public.staff TO authenticated"
                to "staff",
            // The public key can call every function it may run, and some run with the owner's rights.
            "GRANT EXECUTE ON FUNCTION public.is_supervisor() TO anon" to "is_supervisor()",
            // PostgreSQL lets everyone run a new function until a migration takes that away.
            "CREATE FUNCTION public.added_later() RETURNS int LANGUAGE sql AS 'select 1'" to "added_later()",
        )) {
            db.read { conn ->
                conn.autoCommit = false
                try {
                    conn.createStatement().use { st ->
                        st.execute(mistake)
                        val found = st.executeQuery(check).use { rs -> buildList { while (rs.next()) add(rs.getString(1)) } }
                        assertEquals(listOf(name), found, mistake)
                    }
                } finally {
                    conn.rollback()
                    conn.autoCommit = true
                }
            }
        }
    }

    @Test
    fun `a table added by a later migration starts closed`() = onCleanDatabase { db ->
        db.read { conn -> conn.createStatement().use { it.execute("CREATE TABLE public.added_later (id int)") } }
        for (role in listOf("anon", "authenticated", "service_role")) {
            assertEquals(emptyList(), rightsOf(db, role).filter { it.startsWith("added_later ") }, role)
        }
    }

    // ------------------------------------------------------------------
    // 5. Rollbacks, then reapply
    // ------------------------------------------------------------------

    @Test
    fun `0010 rolls back without showing anyone the PIN hashes, and reapplies`() = onCleanDatabase(upTo = "0010") { db ->
        val signedIn = rightsOf(db, "authenticated")
        seedStockMovement(db)

        apply(db, "0010_lock_open_tables.rollback.sql")
        assertEquals(LOCKED_BY_0010.sorted(), tablesWithoutRules(db))
        val back = rightsOf(db, "authenticated")
        assertTrue("hire_purchase_payments UPDATE" in back, "the write rights 0010 took are not back")
        // Of the 14, the phone app reads one. `users` holds the staff PIN hashes, and now has no rules.
        assertEquals(
            listOf("stock_movements SELECT"),
            back.filter { it.substringBefore(' ') in LOCKED_BY_0010 },
            "a rollback must not open the others to everyone who can sign in",
        )
        assertEquals(emptyList(), rightsOf(db, "anon"), "a rollback must not publish the tables again")

        // Reapply, twice: a second run changes nothing.
        repeat(2) {
            apply(db, "0010_lock_open_tables.sql")
            assertEquals(emptyList(), tablesWithoutRules(db))
            assertEquals(signedIn, rightsOf(db, "authenticated"))
        }
        assertEquals("1", scalarString(db, "SELECT count(*)::text FROM public.stock_movements"), "data must survive")
    }

    @Test
    fun `0011 rolls back to the exact earlier schema, and reapplies`() = onCleanDatabase(upTo = "0010") { db ->
        val before = schemaOf(db)
        apply(db, "0011_hire_purchase_rules.sql")
        val after = schemaOf(db)
        apply(db, "0011_hire_purchase_rules.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
        apply(db, "0011_hire_purchase_rules.sql")
        assertEquals(emptyList(), changes(after, schemaOf(db)))
    }

    @Test
    fun `a contract from before 0011 keeps its figures, and the rollback never loses a payment`() =
        onCleanDatabase(upTo = "0010") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            val contract = contractFromThePhoneApp(db, admin)

            apply(db, "0011_hire_purchase_rules.sql")
            val figures = """
                SELECT concat_ws(' ', total_amount, tax_amount, interest_amount, monthly_rate_bp, remaining_balance, status, (
                         SELECT string_agg(paid_amount || '/' || amount || ' ' || i.status, ', ' ORDER BY installment_no)
                           FROM hire_purchase_payments i WHERE i.contract_id = c.contract_id))
                  FROM hire_purchase_contracts c
            """.trimIndent()
            assertEquals(
                "1125 125 0 0 855 active 170/170 paid, 0/170 pending, 0/170 pending, 0/170 pending, 0/170 pending, 0/175 pending",
                scalarString(db, figures),
            )
            // Nothing lowers its one payroll deduction for the whole balance any more, so it is closed.
            assertEquals("855 cancelled", scalarString(db, "SELECT concat_ws(' ', amount, status) FROM payroll_deductions"))
            // The deposit and the instalment it was paid before are listed like any other payment.
            val received = """
                SELECT concat_ws(' ', (SELECT sum(p.amount) FROM hire_purchase_receipts JOIN payments p USING (payment_id)),
                                      (SELECT sum(amount) FROM hire_purchase_allocations),
                                      (SELECT sum(paid_amount) FROM hire_purchase_payments))
            """.trimIndent()
            assertEquals("270 170 170", scalarString(db, received))

            // It takes payments the new way. After that a rollback would lose one, so it refuses.
            callAs(db, admin, "SELECT admin_record_hp_payment(gen_random_uuid(), '$contract', 200, 'cash', NULL, shop_today())")
            assertEquals("470 370 370", scalarString(db, received))
            val paid =
                "1125 125 0 0 655 active 170/170 paid, 170/170 paid, 30/170 pending, 0/170 pending, 0/170 pending, 0/175 pending"
            assertEquals(paid, scalarString(db, figures))
            val refused = assertFailsWith<SQLException> { apply(db, "0011_hire_purchase_rules.rollback.sql") }
            assertTrue("nothing was undone" in refused.message.orEmpty(), refused.message)
            assertEquals(paid, scalarString(db, figures))
        }

    @Test
    fun `the 0011 rollback waits for a payment that is being recorded, and then refuses`() =
        onCleanDatabase(upTo = "0010") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            val contract = contractFromThePhoneApp(db, admin)
            apply(db, "0011_hire_purchase_rules.sql")
            assertRollbackWaitsFor(
                db, "0011_hire_purchase_rules.rollback.sql", admin,
                "SELECT admin_record_hp_payment(gen_random_uuid(), '$contract', 200, 'cash', NULL, shop_today())",
            )
            assertEquals("470", scalarString(db, "SELECT sum(amount)::text FROM hire_purchase_receipts JOIN payments USING (payment_id)"))
        }

    @Test
    fun `an older deposit can be reversed, but not what came off the salary, and the rollback never loses a reversal`() =
        onCleanDatabase(upTo = "0010") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            contractFromThePhoneApp(db, admin)
            apply(db, "0011_hire_purchase_rules.sql")
            fun reverse(kind: String): String? {
                val payment = scalarString(db, "SELECT payment_id FROM payments WHERE idempotency_key LIKE '$kind:%'")
                return callAs(db, admin, "SELECT admin_reverse_hp_payment(gen_random_uuid(), '$payment', 'Typed wrong')")
            }
            // The old app recorded an instalment when the employer had taken it off the salary.
            val refused = assertFailsWith<SQLException> { reverse("hp-installment") }
            assertTrue("came off the salary" in refused.message.orEmpty(), refused.message)
            reverse("hp-deposit")
            val figures = """
                SELECT concat_ws(' ', c.remaining_balance, c.status, (
                         SELECT string_agg(installment_no || ': ' || paid_amount || '/' || amount || ' ' || i.status, ', ' ORDER BY installment_no)
                           FROM hire_purchase_payments i WHERE i.contract_id = c.contract_id AND i.installment_no < 3))
                  FROM hire_purchase_contracts c
            """.trimIndent()
            // What came off the salary before stays on its month.
            assertEquals("955 active 0: 0/100 pending, 1: 170/170 paid, 2: 0/170 pending", scalarString(db, figures))

            val stopped = assertFailsWith<SQLException> { apply(db, "0011_hire_purchase_rules.rollback.sql") }
            assertTrue("nothing was undone" in stopped.message.orEmpty(), stopped.message)
            assertEquals("955 active 0: 0/100 pending, 1: 170/170 paid, 2: 0/170 pending", scalarString(db, figures))
        }

    @Test
    fun `a rollback from 0011 on is one statement, so nothing that runs it can stop half-way`() {
        val rollbacks = Files.list(SupabaseMigrations.migrationsDir()).use { files ->
            files.toList().filter { it.fileName.toString().endsWith(".rollback.sql") && it.fileName.toString() >= "0011" }
        }
        assertNotEquals(emptyList(), rollbacks)
        for (file in rollbacks) {
            val sql = Files.readString(file).lines().filterNot { it.startsWith("--") || it.isBlank() }.joinToString("\n")
            assertTrue(sql.startsWith("do \$rollback\$") && sql.endsWith("\$rollback\$;"), "${file.fileName} is more than one block")
            assertEquals(3, sql.split("\$rollback\$").size, "${file.fileName} is more than one block")
        }
    }

    /** Starts a rollback while somebody's change isn't saved yet. It has to wait for the change, see it and refuse. */
    private fun assertRollbackWaitsFor(db: Database, file: String, who: UUID, change: String) {
        val thread = Executors.newSingleThreadExecutor()
        try {
            val rollback = asRole(db, "authenticated", who) { conn ->
                conn.autoCommit = false
                conn.createStatement().use { it.execute(change) }
                val running = thread.submit<String> { runCatching { apply(db, file) }.exceptionOrNull()?.message.orEmpty() }
                val waits = "SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted)"
                val patience = System.nanoTime() + TimeUnit.SECONDS.toNanos(20)
                while (conn.createStatement().use { st -> st.executeQuery(waits).use { it.next(); !it.getBoolean(1) } }) {
                    check(System.nanoTime() < patience) { "the rollback never waited" }
                    Thread.sleep(20)
                }
                conn.commit()
                conn.autoCommit = true
                running
            }
            val refused = rollback.get(30, TimeUnit.SECONDS)
            assertTrue("nothing was undone" in refused, "the rollback went on, and answered '$refused'")
        } finally {
            thread.shutdownNow()
        }
    }

    @Test
    fun `the 0011 rollback gives an older contract back as it was, even after it went late`() =
        onCleanDatabase(upTo = "0010") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            val contract = contractFromThePhoneApp(db, admin)
            // Four months later: the second instalment has been due for two months.
            db.read { conn ->
                conn.createStatement().use { it.execute("UPDATE hire_purchase_payments SET due_date = due_date - interval '4 months'") }
            }
            val state = """
                SELECT concat_ws(' ', c.status, c.remaining_balance, d.status, d.amount)
                  FROM hire_purchase_contracts c JOIN payroll_deductions d USING (sale_id)
                 WHERE d.notes = 'Hire-purchase financed balance'
            """.trimIndent()
            assertEquals("active 855 pending 855", scalarString(db, state))
            // Others someone added by hand: three on the contract's sale, one on no sale.
            fun change(sql: String) = db.read { conn -> conn.createStatement().use { it.execute(sql) } }
            change(
                """
                INSERT INTO payroll_deductions (customer_id, sale_id, amount, deduction_month, status)
                SELECT customer_id, sale_id, x.amount, '2026-12', x.status
                  FROM hire_purchase_contracts, (VALUES (50, 'processed'), (60, 'paid'), (70, 'cancelled')) x (amount, status)
                UNION ALL SELECT '$OLD_CUSTOMER', NULL, 80, '2026-12', 'pending'
                """.trimIndent(),
            )
            val byHand = "SELECT string_agg(concat_ws(' ', amount, status), ', ' ORDER BY amount) FROM payroll_deductions WHERE notes IS NULL"
            val log = """
                SELECT string_agg(line, ', ' ORDER BY line COLLATE "C") FROM (
                  SELECT concat_ws(' ', action, details ->> 'from', details ->> 'to') AS line
                    FROM audit_log WHERE device_id = 'office') lines
            """.trimIndent()

            apply(db, "0011_hire_purchase_rules.sql")
            callAs(db, admin, "SELECT hp_refresh_status()")
            assertEquals("defaulted 855 cancelled 855", scalarString(db, state))
            // Only open ones on the contract's sale are closed, and each has its line in the log.
            assertEquals("50 cancelled, 60 paid, 70 cancelled, 80 pending", scalarString(db, byHand))
            assertEquals(
                "hp.status_changed active defaulted, payroll.status_changed pending cancelled, payroll.status_changed processed cancelled",
                scalarString(db, log),
            )
            apply(db, "0011_hire_purchase_rules.rollback.sql")
            assertEquals("active 855 pending 855", scalarString(db, state))
            assertEquals("50 processed, 60 paid, 70 cancelled, 80 pending", scalarString(db, byHand))
            assertEquals(
                "hp.status_changed active defaulted, hp.status_changed defaulted active, " +
                    "payroll.status_changed cancelled pending, payroll.status_changed cancelled processed, " +
                    "payroll.status_changed pending cancelled, payroll.status_changed processed cancelled",
                scalarString(db, log),
            )

            // One that somebody closes in between stays closed through the next round.
            change("UPDATE payroll_deductions SET status = 'cancelled' WHERE amount = 50")
            apply(db, "0011_hire_purchase_rules.sql")
            apply(db, "0011_hire_purchase_rules.rollback.sql")
            assertEquals("50 cancelled, 60 paid, 70 cancelled, 80 pending", scalarString(db, byHand))
            assertEquals("active 855 pending 855", scalarString(db, state))

            // The phone app's function takes a payment again, and lowers both.
            callAs(db, admin, "SELECT admin_pay_hire_purchase_installment((${instalmentsOf(contract)} LIMIT 1 OFFSET 1))")
            assertEquals("active 685 pending 685", scalarString(db, state))
        }

    /** Made and part-paid as the phone app did it: 2 x GHS 5.00 + 12.5%, GHS 1.00 down, 6 months, the second instalment overdue. */
    private fun contractFromThePhoneApp(db: Database, admin: UUID): String {
        seedSaleAndPayment(db) // brings the cashier the old function looks for
        seedStockMovement(db) // brings the product
        db.read { conn ->
            conn.createStatement().use {
                it.execute("UPDATE products SET tax_rate_bp = 1250")
                it.execute("INSERT INTO customers (customer_id, full_name) VALUES ('$OLD_CUSTOMER', 'Esi')")
            }
        }
        val contract = callAs(
            db, admin, "SELECT admin_create_hire_purchase_contract('$OLD_CUSTOMER', 'replay-product', 2, 500, 100, 6, current_date)",
        )!!
        callAs(db, admin, "SELECT admin_pay_hire_purchase_installment((${instalmentsOf(contract)} LIMIT 1))")
        db.read { conn ->
            conn.createStatement().use {
                it.execute("UPDATE hire_purchase_payments SET status = 'overdue' WHERE hp_payment_id = (${instalmentsOf(contract)} LIMIT 1 OFFSET 1)")
            }
        }
        return contract
    }

    private fun instalmentsOf(contract: String) =
        "SELECT hp_payment_id FROM hire_purchase_payments WHERE contract_id = '$contract' ORDER BY due_date"

    private fun callAs(db: Database, admin: UUID, sql: String): String? = asRole(db, "authenticated", admin) { conn ->
        conn.createStatement().use { st -> st.executeQuery(sql).use { rs -> if (rs.next()) rs.getString(1) else null } }
    }

    @Test
    fun `0012 rolls back to the exact earlier schema, and reapplies`() = onCleanDatabase(upTo = "0011") { db ->
        val before = schemaOf(db)
        apply(db, "0012_payroll_deductions.sql")
        val after = schemaOf(db)
        apply(db, "0012_payroll_deductions.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
        apply(db, "0012_payroll_deductions.sql")
        assertEquals(emptyList(), changes(after, schemaOf(db)))
    }

    @Test
    fun `contracts from before 0012 get monthly rows, and the rollback never loses a report`() =
        onCleanDatabase(upTo = "0010") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            seedSaleAndPayment(db) // brings the cashier the old function looks for
            seedStockMovement(db) // brings the product
            fun run(sql: String) = db.read { conn -> conn.createStatement().use { it.execute(sql) } }
            fun asAdmin(sql: String) = callAs(db, admin, sql)
            run("INSERT INTO customers (customer_id, staff_number, full_name) VALUES ('$OLD_CUSTOMER', 'S-1', 'Esi')")
            run("INSERT INTO payroll_deductions (customer_id, amount, deduction_month, status) VALUES ('$OLD_CUSTOMER', 700, '2026-01', 'paid')")
            run("INSERT INTO payroll_deductions (customer_id, sale_id, amount, deduction_month, status) VALUES ('$OLD_CUSTOMER', 'replay-sale', 30, '2026-02', 'paid')")
            // 10.00 over 4 months the old way, one month paid, and 5.00 over 2 months under 0011.
            asAdmin("SELECT admin_create_hire_purchase_contract('$OLD_CUSTOMER', 'replay-product', 2, 500, 0, 4, current_date)")
            asAdmin("SELECT admin_pay_hire_purchase_installment((SELECT hp_payment_id FROM hire_purchase_payments ORDER BY due_date LIMIT 1))")
            // And 6.00 over 2 months, all paid: the old app lowered its single row to 0.
            val settled = asAdmin("SELECT admin_create_hire_purchase_contract('$OLD_CUSTOMER', 'replay-product', 1, 600, 0, 2, current_date)")!!
            repeat(2) { asAdmin("SELECT admin_pay_hire_purchase_installment((${instalmentsOf(settled)} LIMIT 1 OFFSET $it))") }
            // And 4.00 over 2 months: nothing was paid, but someone tapped its row as paid.
            val tapped = asAdmin("SELECT admin_create_hire_purchase_contract('$OLD_CUSTOMER', 'replay-product', 1, 400, 0, 2, current_date)")!!
            run("UPDATE payroll_deductions SET status = 'paid' WHERE sale_id = (SELECT sale_id FROM hire_purchase_contracts WHERE contract_id = '$tapped')")
            apply(db, "0011_hire_purchase_rules.sql")
            asAdmin("SELECT admin_set_hp_rate(0)")
            asAdmin(
                "SELECT admin_create_hire_purchase_contract(gen_random_uuid(), '$OLD_CUSTOMER', 'replay-product', 1, NULL, 0, 'cash', NULL, 2, current_date, 500)",
            )
            val rows = "SELECT coalesce(string_agg(concat_ws(' ', amount, status), ', ' ORDER BY deduction_month, amount), '') FROM payroll_deductions"
            val before = scalarString(db, rows)

            apply(db, "0012_payroll_deductions.sql")
            // The first two months: 2.50 + 3.00 + 2.00 of the old ones, whether paid or not, and 2.50 of the new one.
            assertEquals("1000 pending, 1000 pending, 250 pending, 250 pending", scalarString(db, "$rows WHERE from_schedule"))
            assertEquals("1", scalarString(db, "SELECT count(*)::text FROM payroll_deductions WHERE status = 'cancelled'"), "the old single row")
            // 7.00 by hand, 0.30 for an ordinary sale, 2.50 for the part-paid contract, 6.00 for the settled one, and nothing for the tapped one.
            assertEquals("1580", scalarString(db, "SELECT total_payroll_deductions::text FROM customer_purchase_summary"))

            apply(db, "0012_payroll_deductions.rollback.sql")
            assertEquals(before, scalarString(db, rows))
            apply(db, "0012_payroll_deductions.sql")
            asAdmin("SELECT admin_import_payroll_report(gen_random_uuid(), to_char(current_date, 'YYYY-MM'), 'x', '[{\"staff_number\":\"S-1\",\"amount\":1}]')")
            val refused = assertFailsWith<SQLException> { apply(db, "0012_payroll_deductions.rollback.sql") }
            assertTrue("nothing was undone" in refused.message.orEmpty(), refused.message)
            assertEquals("1", scalarString(db, "SELECT count(*)::text FROM payroll_report_lines"))
        }

    @Test
    fun `what was paid before 0012 can be reversed after it, and is due in its month again`() =
        onCleanDatabase(upTo = "0011") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            seedSaleAndPayment(db) // brings the cashier that the next line needs
            seedStockMovement(db) // brings the product
            fun run(sql: String) = db.read { conn -> conn.createStatement().use { it.execute(sql) } }
            fun asAdmin(sql: String) = callAs(db, admin, sql)
            run("INSERT INTO customers (customer_id, staff_number, full_name) VALUES ('$OLD_CUSTOMER', 'S-1', 'Esi')")
            asAdmin("SELECT admin_set_hp_rate(0)")
            fun contract(deposit: Int) = asAdmin(
                "SELECT admin_create_hire_purchase_contract(" +
                    "gen_random_uuid(), '$OLD_CUSTOMER', 'replay-product', 1, NULL, $deposit, 'cash', NULL, 2, current_date, 500)",
            )!!
            fun reverse(payment: String) = asAdmin("SELECT admin_reverse_hp_payment(gen_random_uuid(), '$payment', 'Never came')")
            // 5.00 over 2 months each: one with its first month paid, one with a deposit of 1.00 that never came, one cancelled.
            val first = "SELECT admin_record_hp_payment(gen_random_uuid(), '${contract(0)}', 250, 'cash', NULL, current_date)->>'payment_id'"
            val payment = asAdmin(first)!!
            reverse(scalarString(db, "SELECT payment_id FROM hire_purchase_receipts WHERE contract_id = '${contract(100)}'")!!)
            run("UPDATE hire_purchase_contracts SET status = 'cancelled' WHERE contract_id = '${contract(0)}'")

            apply(db, "0012_payroll_deductions.sql")
            val months = "SELECT string_agg(amount || ' ' || due, ', ' ORDER BY deduction_month) FROM payroll_month_overview"
            assertEquals("450 200, 450 450", scalarString(db, months), "without the deposit, and without the cancelled contract")
            reverse(payment)
            assertEquals("450 450, 450 450", scalarString(db, months))
        }

    @Test
    fun `the 0012 rollback waits for a report that is being imported, and then refuses`() =
        onCleanDatabase(upTo = "0012") { db ->
            assertRollbackWaitsFor(
                db, "0012_payroll_deductions.rollback.sql", seedIdentity(db, "admin", supervisor = false),
                "SELECT admin_import_payroll_report(gen_random_uuid(), to_char(shop_today(), 'YYYY-MM'), 'x', '[{\"staff_number\":\"S-1\",\"amount\":1}]')",
            )
            assertEquals("1", scalarString(db, "SELECT count(*)::text FROM payroll_report_lines"))
        }

    @Test
    fun `0013 rolls back to the exact earlier schema, and never loses a private detail`() = onCleanDatabase(upTo = "0012") { db ->
        val admin = seedIdentity(db, "admin", supervisor = false)
        db.read { conn ->
            conn.createStatement().use { it.execute("INSERT INTO customers (customer_id, full_name) VALUES ('$OLD_CUSTOMER', 'Esi')") }
        }
        val before = schemaOf(db)
        apply(db, "0013_private_details.sql")
        val after = schemaOf(db)
        apply(db, "0013_private_details.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
        apply(db, "0013_private_details.sql")
        assertEquals(emptyList(), changes(after, schemaOf(db)))

        callAs(db, admin, "SELECT office_save_private_details('$OLD_CUSTOMER', 'GHA1234567890', NULL)")
        val refused = assertFailsWith<SQLException> { apply(db, "0013_private_details.rollback.sql") }
        assertTrue("nothing was undone" in refused.message.orEmpty(), refused.message)
        assertEquals("GHA-123456789-0", scalarString(db, "SELECT ghana_card FROM customer_private_details"))
        // Once it is removed there is nothing left to lose.
        callAs(db, admin, "SELECT office_save_private_details('$OLD_CUSTOMER', '', NULL)")
        apply(db, "0013_private_details.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
    }

    @Test
    fun `the 0013 rollback waits for a private detail that is being saved, and then refuses`() =
        onCleanDatabase(upTo = "0013") { db ->
            db.read { conn -> conn.createStatement().use { it.execute("INSERT INTO customers (customer_id, full_name) VALUES ('$OLD_CUSTOMER', 'Esi')") } }
            assertRollbackWaitsFor(
                db, "0013_private_details.rollback.sql", seedIdentity(db, "manager", supervisor = false),
                "SELECT office_save_private_details('$OLD_CUSTOMER', 'GHA-123456789-0', NULL)",
            )
            assertEquals("GHA-123456789-0", scalarString(db, "SELECT ghana_card FROM customer_private_details"))
        }

    @Test
    fun `0014 rolls back to the exact earlier schema, and reapplies`() = onCleanDatabase(upTo = "0013") { db ->
        val admin = seedIdentity(db, "admin", supervisor = false)
        val before = schemaOf(db)
        apply(db, "0014_till_sync.sql")
        val after = schemaOf(db)
        callAs(db, admin, "SELECT admin_create_shop_key(gen_random_uuid(), 'Shop')")
        apply(db, "0014_till_sync.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
        apply(db, "0014_till_sync.sql")
        assertEquals(emptyList(), changes(after, schemaOf(db)))
    }

    @Test
    fun `0015 rolls back to the exact earlier schema, and never loses what was taken back`() = onCleanDatabase(upTo = "0014") { db ->
        val admin = seedIdentity(db, "admin", supervisor = false)
        val before = schemaOf(db)
        apply(db, "0015_payroll_take_back.sql")
        val after = schemaOf(db)
        apply(db, "0015_payroll_take_back.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
        apply(db, "0015_payroll_take_back.sql")
        assertEquals(emptyList(), changes(after, schemaOf(db)))

        db.read { conn ->
            conn.createStatement().use {
                it.execute(
                    """
                    WITH report AS (
                      INSERT INTO payroll_reports (request_id, request_hash, answer, deduction_month, imported_by)
                      VALUES (gen_random_uuid(), 'x', '{}', '2026-12', '$admin') RETURNING report_id
                    ), line AS (
                      INSERT INTO payroll_report_lines (report_id, staff_number, amount, state)
                      SELECT report_id, 'S-1', 100, 'review' FROM report RETURNING line_id
                    ), receipt AS (
                      INSERT INTO payroll_receipts (request_id, received_on, reference, total, transfer_total, recorded_by)
                      VALUES (gen_random_uuid(), '2026-12-31', 'B-1', 100, 100, '$admin') RETURNING request_id
                    )
                    INSERT INTO payroll_take_backs (request_id, line_id, receipt_id, amount, reason, taken_back_by)
                    SELECT gen_random_uuid(), line_id, request_id, 100, 'Wrong month', '$admin' FROM line, receipt
                    """.trimIndent(),
                )
            }
        }
        val refused = assertFailsWith<SQLException> { apply(db, "0015_payroll_take_back.rollback.sql") }
        assertTrue("nothing was undone" in refused.message.orEmpty(), refused.message)
        assertEquals("Wrong month", scalarString(db, "SELECT reason FROM payroll_take_backs"))
    }

    @Test
    fun `the 0015 rollback waits for a line that is being taken back, and then refuses`() =
        onCleanDatabase(upTo = "0015") { db ->
            val admin = seedIdentity(db, "admin", supervisor = false)
            seedSaleAndPayment(db) // brings the cashier that the next line needs
            seedStockMovement(db) // brings the product
            fun asAdmin(sql: String) = callAs(db, admin, sql)
            db.read { conn ->
                conn.createStatement().use {
                    it.execute("INSERT INTO customers (customer_id, staff_number, full_name) VALUES ('$OLD_CUSTOMER', 'S-1', 'Esi')")
                }
            }
            asAdmin("SELECT admin_set_hp_rate(0)")
            asAdmin(
                "SELECT admin_create_hire_purchase_contract(gen_random_uuid(), '$OLD_CUSTOMER', 'replay-product', 1, NULL, 0, 'cash', NULL, 2, current_date, 500)",
            )
            asAdmin("SELECT admin_import_payroll_report(gen_random_uuid(), to_char(shop_today(), 'YYYY-MM'), 'x', '[{\"staff_number\":\"S-1\",\"amount\":100}]')")
            val line = scalarString(db, "SELECT line_id::text FROM payroll_report_lines")
            asAdmin("SELECT admin_resolve_payroll_line('$line', true, 'It is hers', '$OLD_CUSTOMER')")
            asAdmin("SELECT admin_mark_payroll_paid(gen_random_uuid(), ARRAY['$line']::uuid[], shop_today(), 'B-1', 100)")

            assertRollbackWaitsFor(
                db, "0015_payroll_take_back.rollback.sql", admin,
                "SELECT admin_take_back_payroll_line(gen_random_uuid(), '$line', 'Wrong month')",
            )
            assertEquals("Wrong month", scalarString(db, "SELECT reason FROM payroll_take_backs"))
        }

    @Test
    fun `0016 rolls back to the exact earlier schema, and never loses a photo`() = onCleanDatabase(upTo = "0015") { db ->
        val manager = seedIdentity(db, "manager", supervisor = false)
        val before = schemaOf(db)
        apply(db, "0016_signed_form_photos.sql")
        val after = schemaOf(db)
        apply(db, "0016_signed_form_photos.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
        apply(db, "0016_signed_form_photos.sql")
        assertEquals(emptyList(), changes(after, schemaOf(db)))

        seedSignedForm(db, manager)
        callAs(db, manager, ADD_PHOTO)
        val refused = assertFailsWith<SQLException> { apply(db, "0016_signed_form_photos.rollback.sql") }
        assertTrue("nothing was undone" in refused.message.orEmpty(), refused.message)
        assertEquals("1", scalarString(db, "SELECT count(*) FROM hire_purchase_form_photos"))
        // Once it is removed there is nothing left to lose.
        callAs(db, manager, "SELECT office_remove_form_photo('$SIGNED_FORM')")
        apply(db, "0016_signed_form_photos.rollback.sql")
        assertEquals(emptyList(), changes(before, schemaOf(db)))
    }

    @Test
    fun `the 0016 rollback waits for a photo that is being saved, and then refuses`() = onCleanDatabase(upTo = "0016") { db ->
        val manager = seedIdentity(db, "manager", supervisor = false)
        seedSignedForm(db, manager)
        assertRollbackWaitsFor(db, "0016_signed_form_photos.rollback.sql", manager, ADD_PHOTO)
        assertEquals("1", scalarString(db, "SELECT count(*) FROM hire_purchase_form_photos"))
    }

    private fun seedSignedForm(db: Database, manager: UUID) {
        db.read { conn -> conn.createStatement().use { it.execute("INSERT INTO customers (customer_id, full_name) VALUES ('$OLD_CUSTOMER', 'Esi')") } }
        callAs(db, manager, "SELECT office_save_witness('$SIGNED_FORM', '$OLD_CUSTOMER', NULL, 'Abena', NULL, NULL, NULL, '2026-12-01')")
    }

    @Test
    fun `0016, 0015, 0014, 0013, 0012, 0011, 0010, 0009 then 0008 roll back cleanly and reapply`() {
        val replay = replay()
        try {
            bootstrap(replay)
            val db = replay.db

            // Newest first.
            apply(db, "0016_signed_form_photos.rollback.sql")
            apply(db, "0015_payroll_take_back.rollback.sql")
            apply(db, "0014_till_sync.rollback.sql")
            apply(db, "0013_private_details.rollback.sql")
            apply(db, "0012_payroll_deductions.rollback.sql")
            apply(db, "0011_hire_purchase_rules.rollback.sql")
            apply(db, "0010_lock_open_tables.rollback.sql")

            // ---- 0009 rollback: fault infrastructure is gone ----
            apply(db, "0009_phase47_faults.rollback.sql")
            for (table in listOf("faults", "approval_queues")) {
                assertFalse(tableExists(db, table), "$table survived the 0009 rollback")
            }
            for (fn in listOf(
                "public.is_supervisor()", "public.process_approval_queues(uuid)",
                "public.faults_guard_transition()", "public.faults_sync_payment_block()",
                "public.faults_escalation_queue()",
            )) {
                assertFalse(functionExists(db, fn), "$fn survived the 0009 rollback")
            }
            assertFalse("blocked" in columns(db, "payments"), "payments.blocked survived the 0009 rollback")
            assertFalse("is_supervisor" in columns(db, "profiles"), "profiles.is_supervisor survived the 0009 rollback")
            val leftoverTriggers = scalarString(
                db,
                """
                SELECT coalesce(string_agg(tgname, ','), '') FROM pg_trigger
                 WHERE NOT tgisinternal AND tgname = ANY (ARRAY[
                   'faults_transition_guard', 'faults_payment_block_sync', 'faults_escalation_queue_sync'])
                """.trimIndent(),
            )
            assertEquals("", leftoverTriggers, "fault triggers survived the 0009 rollback")

            // ---- 0008 rollback: the 15 policies are back on public ----
            apply(db, "0008_authorize_admin_policies.rollback.sql")
            val notPublic = ADMIN_POLICIES.filter { policyRoles(db, it) != "{public}" }
            assertTrue(notPublic.isEmpty(), "policies not restored to public: $notPublic")

            // ---- reapply them all, in order, and prove the lifecycle again ----
            apply(db, "0008_authorize_admin_policies.sql")
            apply(db, "0009_phase47_faults.sql")
            apply(db, "0010_lock_open_tables.sql")
            apply(db, "0011_hire_purchase_rules.sql")
            apply(db, "0012_payroll_deductions.sql")
            apply(db, "0013_private_details.sql")
            apply(db, "0014_till_sync.sql")
            apply(db, "0015_payroll_take_back.sql")
            apply(db, "0016_signed_form_photos.sql")
            val retargeted = ADMIN_POLICIES.filter { policyRoles(db, it) == "{authenticated}" }
            assertEquals(15, retargeted.size, "reapplied 0008 must retarget all 15 policies")

            val supervisor = seedIdentity(db, "admin", supervisor = true)
            val (saleId, paymentId) = seedSaleAndPayment(db)
            val faultId = postFault(db, supervisor, saleId, paymentId)
            assertEquals(1, moveFault(db, supervisor, faultId, "status = 'posted', is_defect = TRUE"))
            assertEquals(true, paymentBlocked(db, paymentId))
        } finally {
            discard(replay)
        }
    }

    private companion object {
        const val SIGNED_FORM = "33333333-3333-4333-8333-333333333333"
        const val ADD_PHOTO = "SELECT office_save_form_photo('$SIGNED_FORM', '/9j/4AAQ')" // begins like every JPEG
        /** Tables a signed-in user may read; each one's rules decide the rows. */
        val APP_TABLES = listOf(
            "profiles", "sales", "sale_items", "payments", "products", "stock_on_hand", "approvals", "audit_log",
            "product_categories", "product_price_audit", "customers", "payroll_deductions",
            "hire_purchase_contracts", "hire_purchase_payments", "approval_queues", "faults",
            "hp_settings", "hire_purchase_receipts", "hire_purchase_allocations", "hire_purchase_reversals",
            "payroll_reports", "payroll_report_lines", "payroll_receipts", "payroll_transfer_corrections", "payroll_take_backs",
        )

        val APP_VIEWS = listOf(
            "dashboard_sales_daily", "low_stock_overview", "admin_product_catalog", "admin_inventory_overview",
            "customer_purchase_summary", "hire_purchase_overview", "payroll_month_overview",
        )

        /**
         * Everything a signed-in user may write directly: the phone app's customer form,
         * and a supervisor's faults. All other changes go through functions.
         */
        val APP_WRITES = listOf(
            "customers INSERT", "customers UPDATE", "faults INSERT", "faults UPDATE", "approval_queues INSERT",
        )

        /**
         * Everything a signed-in user may run. The `admin_` ones check that it is an admin,
         * the `office_` ones that it is a manager or an admin; the last lines say only what
         * the calendar says, or who is asking.
         */
        val APP_FUNCTIONS = listOf(
            "admin_update_product_price(text,bigint,text)", "admin_set_product_category(text,text)",
            "admin_update_product_media(text,text,text,text)",
            "admin_reconcile_mobile_money_payment(text,text,bigint)", "process_approval_queues(uuid)",
            "admin_set_hp_rate(integer)", "admin_quote_hire_purchase(text,bigint,bigint,integer,date)",
            "admin_create_hire_purchase_contract(uuid,uuid,text,bigint,text,bigint,text,text,integer,date,bigint)",
            "admin_record_hp_payment(uuid,uuid,bigint,text,text,date)", "admin_waive_hp_installment(uuid,uuid,text)",
            "admin_reverse_hp_payment(uuid,text,text)",
            // The phone app's old two. They only say to use the office pages.
            "admin_create_hire_purchase_contract(uuid,text,bigint,bigint,bigint,integer,date)",
            "admin_pay_hire_purchase_installment(uuid)",
            "admin_preview_payroll_report(text,jsonb)", "admin_import_payroll_report(uuid,text,text,jsonb)",
            "admin_resolve_payroll_line(uuid,boolean,text,uuid)", "admin_discard_payroll_report(uuid,text)",
            "admin_mark_payroll_paid(uuid,uuid[],date,text,bigint)", "admin_correct_payroll_transfer(uuid,text,bigint,bigint,text)",
            "admin_take_back_payroll_line(uuid,uuid,text)", "office_note_payroll_line(uuid,text)",
            "office_read_private_details(uuid)", "office_save_private_details(uuid,text,text)",
            "office_save_witness(uuid,uuid,uuid,text,text,text,text,date)", "office_private_details_masked(uuid)",
            "office_remove_witness(uuid)", "office_hp_list()",
            "office_open_form_photo(uuid)", "office_remove_form_photo(uuid)", "office_save_form_photo(uuid,text)",
            "admin_create_shop_key(uuid,text)", "admin_cancel_shop_key(uuid)", "admin_shop_keys()",
            "hp_refresh_status(uuid)", "hp_late_state(date,date)", "shop_today()",
            "is_admin()", "is_manager()", "is_supervisor()",
        )

        const val OLD_CUSTOMER = "7b1f0e52-6f6c-4b7e-9d53-0c1c5a0a0010"

        /** Nobody signed in reaches these: only functions that check who asks, and log it. */
        val ONLY_THROUGH_FUNCTIONS = listOf("customer_private_details", "hire_purchase_form_photos", "hire_purchase_witnesses", "shop_keys")

        /** All that the public key opens. Both ask for the shop's secret first. */
        val TILL_FUNCTIONS = listOf("till_pull(text,timestamp with time zone,text)", "till_push(text,jsonb)")

        /** The tables that had no access rules before 0010. */
        val LOCKED_BY_0010 = listOf(
            "users", "devices", "device_tokens", "device_sync_state", "shifts", "stock_movements", "suppliers",
            "goods_received", "goods_received_items", "receipt_counters", "outbox", "processed_events",
            "pending_events", "rejected_events",
        )

        /** The 15 policies migration 0008 retargets. */
        val ADMIN_POLICIES = listOf(
            "profiles_admin_read", "sales_admin_read", "sale_items_read", "payments_read",
            "products_read", "stock_on_hand_admin_read", "approvals_read", "audit_admin_read",
            "categories_read_all", "categories_admin_all", "price_audit_admin_read",
            "customers_admin_all", "payroll_deductions_admin_all", "hp_contracts_admin_all",
            "hp_payments_admin_all",
        )
    }
}
