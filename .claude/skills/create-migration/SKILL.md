---
name: create-migration
description: Author a new Supabase migration for the POS (next number, forward SQL plus its rollback), following AGENTS.md §2, and prove it applies and rolls back cleanly. Use only when the owner asks for a schema change.
disable-model-invocation: true
---

# Create a Supabase migration

Migrations live in `supabase/migrations/` as `NNNN_short_name.sql` with a matching
`NNNN_short_name.rollback.sql`. The `migration-agent` role in `AGENTS.md` §1–2 applies.
A schema change touches money semantics or authorization, so the owner approves the
plan before any SQL is written (`AGENTS.md` §12).

## Rules

1. **Never edit a migration that is on `main`.** It may already be applied somewhere.
   The `guard-migrations` hook blocks this; don't work around it. Change things with a
   new migration.
2. **Next number:** one more than the highest `NNNN` in `supabase/migrations/`, four
   digits. Name it for what it does (`0010_hire_purchase_till_link.sql`).
3. **Always write the rollback** in the same commit. `0006` and `0007` have none: don't
   copy that gap. A rollback undoes exactly this file, in reverse order.
4. **Money columns are `bigint` pesewas** with a `check (… >= 0)` (or `> 0` where zero
   is meaningless). Never `numeric`, `real` or `double precision` for stored money.
5. **Security:**
   - Enable RLS on every new table, and write policies that name their role
     (`to authenticated`) and use `public.is_admin()` or a narrower check.
   - `SECURITY DEFINER` functions set `search_path = ''` and schema-qualify every name
     (`public.sales`), like `0004_rpc_search_path_hardening.sql`.
   - `revoke execute … from public, anon;` then grant only to the roles that need it.
   - Raise a clear exception for every refused case; never silently do nothing.
6. **One transaction per file.** A failed apply must leave nothing behind.
7. **Parity:** if the till or the Kotlin server mirrors the table, update
   `src/db/schema.ts` / `server/src/main/resources/db/schema.sql` too, or write down in
   the PR why they differ.

## Steps

1. Read the latest migrations touching the same tables (for hire purchase and payroll:
   `0005_customers_payroll_hirepurchase.sql`, `0006_phase43_workflows.sql`).
2. Show the owner the plan: tables and columns, constraints, policies, functions, and
   what the rollback removes. Wait for the OK.
3. Write the failing test first (red), in the layer that owns the behaviour:
   `server/src/test/kotlin/com/businessstore/pos/` for SQL workflows (see
   `Phase43WorkflowTest.kt`), `tests/` for the till.
4. Write `NNNN_name.sql` and `NNNN_name.rollback.sql`.
5. Prove it on a disposable database only (never production, never the dev project
   that holds data, `AGENTS.md` §9):
   - `server/gradlew -p server test --tests '*CleanReplayMigrationTest*' --tests '*SupabaseMigrations*' --tests '*MigrationConfigTest*'`
   - the new workflow test, then the full server suite.
   - apply → rollback → apply again on a scratch database and confirm the same result.
6. Report each command with its exit code and counts, and list what you could not run.
