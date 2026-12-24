package com.businessstore.pos

import com.businessstore.pos.db.Database
import com.businessstore.pos.db.Schema
import java.nio.file.Files
import java.nio.file.Path
import java.sql.Connection

/**
 * Applies the Supabase migrations on top of the canonical Kotlin schema, once per
 * test JVM, after installing the slice of the Supabase environment they depend on
 * (the `auth` schema, the JWT helper and the PostgREST roles).
 *
 * Files are applied in filename order so a migration that assumes an object from
 * an earlier one fails here instead of in production. Several tests share this
 * harness, which is why it lives outside any one test class.
 */
object SupabaseMigrations {

    private val MIGRATION_FILE = Regex("""\d{4}_[a-z0-9_]+\.sql""")

    /**
     * Every migration in the repo, in apply order. Read from the folder, so a new
     * file is covered without anyone adding it to a list. Rollbacks don't match.
     */
    val FILES: List<String> by lazy {
        Files.list(migrationsDir()).use { paths ->
            paths.map { it.fileName.toString() }.filter { MIGRATION_FILE.matches(it) }.sorted().toList()
        }
    }

    @Volatile
    private var applied = false

    @Synchronized
    fun ensure(db: Database) {
        if (applied) return
        db.read { conn -> installSupabaseShim(conn) }
        // Canonical POS schema first — the migrations layer on top of it.
        Schema.apply(db)
        for (file in FILES) {
            var sql = Files.readString(migrationsDir().resolve(file))
            // The SQL is executed exactly as written — no escaping, no rewriting.
            // Quadrupled apostrophes mean the file was corrupted by a
            // quote-doubling pass; fail here with the offending lines rather
            // than surfacing opaque PostgreSQL syntax errors from the suite.
            if (sql.contains("''''")) {
                val offenders = sql.lines().filter { it.contains("''''") }
                error("$file looks quote-corrupted; offending lines: " + offenders.joinToString("; ") { it.trim() })
            }
            sql = sql.replace("\r\n", "\n").replace('\r', '\n')
            db.read { conn -> conn.createStatement().use { it.execute(sql) } }
        }
        applied = true
    }

    fun migrationsDir(): Path {
        val candidates = listOf(
            Path.of("..", "supabase", "migrations"),
            Path.of("supabase", "migrations"),
        )
        return candidates.firstOrNull { Files.isDirectory(it) }
            ?: error("supabase/migrations not found from ${Path.of("").toAbsolutePath()}")
    }

    /**
     * The slice of Supabase the migrations run against. Exposed because the
     * clean-replay test builds its own throwaway database and must install the
     * same shim before applying the migrations in one pass.
     */
    fun installSupabaseShim(conn: Connection) {
        conn.createStatement().use { st ->
            for (role in listOf("anon", "authenticated", "service_role")) {
                st.execute(
                    "DO \$\$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '$role') " +
                        "THEN CREATE ROLE $role NOLOGIN; END IF; END \$\$",
                )
            }
            st.execute("CREATE SCHEMA IF NOT EXISTS auth")
            st.execute("CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY)")
            st.execute(
                """
                CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
                  SELECT NULLIF(current_setting('request.jwt.claim.sub', true), '')::uuid
                $$;
                """.trimIndent(),
            )
            st.execute("GRANT USAGE ON SCHEMA public TO authenticated, anon, service_role")
            // Until 30 October 2026 Supabase gave its API roles every right on every new
            // table and function in `public`, and projects made before then still have
            // them. Start from the same place, so a table or function that a migration
            // forgets to close is open here too, and the tests see it.
            for (kind in listOf("TABLES", "FUNCTIONS")) {
                st.execute(
                    "ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON $kind TO anon, authenticated, service_role",
                )
            }
            st.execute("GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role")
        }
    }
}
