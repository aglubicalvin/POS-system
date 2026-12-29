# SETUP — Setup and Installation

## 1. Prerequisites

| Tool | Version used | Needed for |
| --- | --- | --- |
| Node.js | 24+ (tested on 26.x) | till, scripts, Vitest; `node:sqlite` requires ≥ 22.5, 24+ recommended |
| npm | bundled with Node | dependencies |
| JDK | 21 (Temurin) | Kotlin server; `jvmTarget = JVM_21` |
| Gradle | wrapper 9.7.1 (checked in) | no local install needed |
| Kotlin | 2.4.21 (via Gradle plugin) | no local install needed |
| PostgreSQL | 18.6 | production/dev DB; tests download their own embedded binaries |
| Supabase CLI | 2.122+ | migrations, keys, project queries |
| Expo Go / SDK | Expo 58 | running the admin app |
| Docker Desktop | optional | only for `supabase db dump` (pg_dump runs in a container) |

The Kotlin test suite uses **zonky embedded PostgreSQL** (real PostgreSQL
binaries, no Docker), so `./gradlew test` works on a clean machine.

## 2. Recommended development environment

- **VS Code** with: ESLint, Prettier, TypeScript/JavaScript, Kotlin Language,
  Gradle for Java, Expo Tools, SQLTools (PostgreSQL), Markdown All in One.
- Windows: run commands from **Git Bash** (the repo assumes POSIX syntax).
- Recommended settings: format on save, `files.eol: "\n"` (CRLF has already broken
  SQL replay once — see `DEBUGGING.md`).

## 3. Installation

```bash
git clone <repo> && cd "Business Store"
npm install                    # till + scripts + vitest
cd admin-mobile && npm install # Expo app (separate package)
cd ../server && ./gradlew assemble   # pulls Kotlin/Ktor deps
```

## 4. Repository layout

```
src/ server/ supabase/ admin-mobile/ scripts/ tests/ contract/ docs/
```

## 5. Environment variables

**Server** (`server/.env` or the process environment):

```env
# Local development: this flag is REQUIRED for the localhost defaults.
# Without it, a missing POS_DATABASE_URL is a startup failure.
POS_LOCAL_DEV=yes
POS_DATABASE_URL=jdbc:postgresql://localhost:5432/business_store
POS_DATABASE_USER=business_store
POS_DATABASE_PASSWORD=change-me
POS_PORT=8080
POS_ENROLLMENT_SECRET=change-me        # unset => device registration is open
MOMO_WEBHOOK_SECRET=change-me          # unset => webhook returns 503
MOMO_PROVIDER=mtn-momo
```

**There is no default database target.** `POS_DATABASE_URL` is required unless
`POS_LOCAL_DEV=yes` is set, in which case the localhost defaults above apply.
`POS_LOCAL_DEV` is refused when the process looks hosted (Fly.io, Railway, Render,
Heroku, Cloud Run, Azure, Kubernetes), so a deployed service can never quietly use
a localhost database. A hosted deployment must set `POS_DATABASE_URL` and
`POS_DATABASE_USER` explicitly and fails closed otherwise.

**Scripts / E2E** (repo-root `.env`, git-ignored):

```env
SUPABASE_URL=https://<project-ref>.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service role key>   # scripts only — never in the app
SUPABASE_ANON_KEY=<anon key>
SUPABASE_DB_URL=postgresql://postgres.<ref>:<password>@aws-0-<region>.pooler.supabase.com:6543/postgres
```

**Admin app** (`admin-mobile/.env`, git-ignored):

```env
EXPO_PUBLIC_SUPABASE_URL=https://<project-ref>.supabase.co
EXPO_PUBLIC_SUPABASE_ANON_KEY=<anon key>
```

Public values only. The service-role key must never appear here.

## 6. Database setup

There are two **separate** provisioning paths. Both create the canonical baseline
and record version `0000`; neither applies migrations `0001`-`0009`. Normal server
startup never creates schema — it only verifies the baseline exists and refuses to
start without it, so `psql ... -f schema.sql` on its own is no longer enough
(the tables appear but `0000` is never recorded).

### Local PostgreSQL (loopback only)

```bash
createdb business_store
cd server
LOCAL_PROVISION_CONFIRM=yes \
POS_LOCAL_DATABASE_URL='jdbc:postgresql://localhost:5432/business_store' \
POS_LOCAL_DATABASE_USER='business_store' \
POS_LOCAL_DATABASE_PASS='' \
./gradlew provisionLocalDatabase
```

`provisionLocalDatabase` requires `LOCAL_PROVISION_CONFIRM=yes` (exactly), accepts
only a loopback host (`localhost`, `127.0.0.1`, `::1`) and refuses a remote host
before opening a connection. An empty password is allowed for local trust/peer
auth. It does **not** require a Supabase project reference.

### Supabase project (staging/dev) — separate path

```bash
cd server
PROVISION_CONFIRM=yes \
POS_DATABASE_URL='jdbc:postgresql://aws-0-<region>.pooler.supabase.com:5432/postgres?sslmode=verify-full' \
POS_DATABASE_USER='postgres.<project-ref>' \
POS_DATABASE_PASS='<secret, never logged>' \
POS_EXPECTED_TARGET='<same 20-char project-ref>' \
POS_DATABASE_ROOT_CERT='./prod-ca-2021.crt' \
POS_DATABASE_ROOT_CERT_SHA256='<64-hex SHA-256 of that certificate>' \
./gradlew provisionDatabase
```

Download `prod-ca-2021.crt` from the Dashboard (**Database Settings -> SSL
Configuration**); it is the root the driver pins.

`POS_DATABASE_ROOT_CERT_SHA256` is **required** and must be obtained from a source
other than the file itself (the value published with the release notes, or
recorded when the certificate was first downloaded). Checking only that the file
exists and is readable would accept *any* CA the caller names, and `verify-full`
would then merely prove the peer chains to that file. The provisioner computes
the SHA-256 of the certificate's DER encoding and rejects a mismatch:
`missing-root-certificate-fingerprint`, `malformed-root-certificate-fingerprint`,
`malformed-root-certificate` or `root-certificate-mismatch`.

`provisionDatabase` requires `PROVISION_CONFIRM=yes`, a **Supabase pooler** host
(`aws-<n>-<region>.pooler.supabase.com`), port 5432 or 6543, a readable
`POS_DATABASE_ROOT_CERT` matching `POS_DATABASE_ROOT_CERT_SHA256`, a pooler login
`postgres.<project-ref>` matching `POS_EXPECTED_TARGET`, and
**`sslmode=verify-full`**.

### What is actually verified

| sslmode | Encrypted | Certificate chain | Hostname | Accepted here |
|---|---|---|---|---|
| `disable` / unset / `require` | yes / no | no | no | **no** |
| `verify-ca` | yes | yes | no | **no** |
| `verify-full` + pinned root cert | yes | yes | yes | **yes** |

`require` encrypts but accepts *any* certificate -- a man-in-the-middle could
present its own and collect the administrator credential. `verify-ca` checks the
chain but not the hostname. Only `verify-full` verifies both, and pinning
`prod-ca-2021.crt` means the chain must come from Supabase rather than any
publicly-trusted CA.

The URL cannot be used to undo any of this. `POS_DATABASE_URL` accepts exactly
one query parameter, `sslmode`, and it must be `verify-full`:

- `sslfactory`, `sslfactoryarg`, `sslhostnameverifier`, `sslrootcert`, `sslcert`,
  `sslkey`, `socketfactory` and similar keys are **rejected**, not stripped. In
  particular `sslfactory=org.postgresql.ssl.NonValidatingFactory` would install a
  trust-all TrustManager and silently defeat `verify-full`.
- A second `sslmode` (for example `verify-full&sslmode=require`) is rejected;
  checking only the first occurrence would let the weaker value reach the driver.
- Any other query parameter is rejected rather than ignored.
- A comma-separated multi-host authority is rejected. pgJDBC fails over to the
  next host when the first is unreachable, so `localhost:5432,elsewhere` would
  connect to the second host while appearing to target the first.

The same multi-host rule applies to `POS_LOCAL_DATABASE_URL`, which additionally
accepts no query parameters at all.

The provisioner does not pass the URL to the driver at all: it builds the
connection from the validated host, port and database, then sets `sslmode` and
`sslrootcert` explicitly, leaving pgJDBC's validating default SSL factory in
place. The configured certificate must also be **readable** by the process, not
merely present.

Behind a shared pooler, `current_user` and `inet_server_addr()`/`inet_server_port()`
are only partly informative: the pooler does not necessarily expose the original
login, and `inet_server_port()` reports the port **the server accepted on**, not
the client-facing endpoint. Provisioning therefore treats TLS as the identity
guarantee and reports `database_identity=confirmed_by_tls_and_expected_target`
when the session does not expose a project suffix. The project identity is
ultimately the operator's `POS_EXPECTED_TARGET` assertion, backed by verified TLS.

### A new, empty project for the shop, in one go

This is the short way for staging and production, without a database password on
the PC:

```powershell
npm run supabase:new-project
Get-Content supabase\.temp\new-project.sql -Raw -Encoding UTF8 | Set-Clipboard
```

The file holds the baseline and every migration, and records them in the history.
Open the **new** project's SQL Editor, paste all of it and run it once. The
dashboard asks whether you are sure, because the file also changes and drops things
it has just made. It does everything or nothing, and refuses a project that already
has tables. CI sets up a throwaway Supabase with the same file on every pull request.

Then go on with *Check the project*, and **leave out *One migration at a time***: the file
holds them all, and running an old one again would bring its old rules back.

### One migration at a time

To apply migrations `0001`-`0016` after the baseline (deliberate, separate step):

```bash
supabase projects list
(for f in 0001_admin_foundation 0002_product_management 0003_dashboard_aggregation_and_authz \
         0004_rpc_search_path_hardening 0005_customers_payroll_hirepurchase \
         0006_phase43_workflows 0007_mobile_money_reconciliation \
         0008_authorize_admin_policies 0009_phase47_faults \
         0010_lock_open_tables 0011_hire_purchase_rules \
         0012_payroll_deductions 0013_private_details 0014_till_sync \
         0015_payroll_take_back 0016_customer_at_sale; do
  supabase db query --project-ref <ref> --linked --file "supabase/migrations/$f.sql" || exit 1
done)
```

The baseline must come first: 0001 references the canonical POS tables. Each one runs
once, in this order. At the first error the loop stops and reports it: the brackets keep
`exit` from closing your terminal. Don't use `supabase db push`
here: it takes the `.rollback.sql` files for migrations too.

### Check the project

With a database login, `ProbeState` counts what is there:

```bash
cd server/tools && javac ProbeState.java
CHECK_URL=jdbc:postgresql://<host>:5432/postgres CHECK_USER=… CHECK_PASS=… \
PROBE_CONFIRM=yes java -cp .:<postgresql.jar> ProbeState
```

Expected: 42 tables, all with row level security, 7 views, 38 policies,
90 functions, 11 triggers.

Then run this check in the Supabase SQL editor (it only reads). It must return
**no rows**. A row is a table without access rules, a view that skips the rules of
its tables, a table, view or function that the public key, which ships inside the
phone app, can still use, a table that signed-in users can change directly when
only a function should, or a missing trigger that checks or logs such a change:

```sql
select c.relname as name, x.*
from pg_class c
cross join lateral (
  select c.relrowsecurity or coalesce('security_invoker=true' = any (c.reloptions), false) as follows_access_rules,
         has_any_column_privilege('anon', c.oid, 'SELECT, INSERT, UPDATE')
           or has_table_privilege('anon', c.oid, 'DELETE, TRUNCATE') as public_can_reach,
         has_any_column_privilege('authenticated', c.oid, 'SELECT') as signed_in_can_read,
         has_any_column_privilege('authenticated', c.oid, 'INSERT, UPDATE') as signed_in_can_write,
         has_table_privilege('authenticated', c.oid, 'DELETE, TRUNCATE') as signed_in_can_delete
) x
where c.relnamespace = 'public'::regnamespace and c.relkind in ('r', 'p', 'v', 'm')
  and (x.public_can_reach
       or (not x.follows_access_rules and (c.relkind in ('r', 'p') or x.signed_in_can_read))
       or x.signed_in_can_delete
       or (x.signed_in_can_write
           and c.relname not in ('customers', 'faults', 'approval_queues')))
union all
select p.oid::regprocedure::text, null, true, null, null, null
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.prorettype not in ('trigger'::regtype, 'event_trigger'::regtype)
  and has_function_privilege('anon', p.oid, 'EXECUTE')
  -- The tills call these two with the public key. They open nothing without the shop's secret.
  and p.proname not in ('till_push', 'till_pull')
union all
select 'missing: ' || t.name, null, null, null, null, null
from (values ('faults_payment_block_refresh'), ('customers_log_change'), ('customers_keep_id')) as t (name)
where not exists (select 1 from pg_trigger g where g.tgname = t.name and g.tgenabled <> 'D')
order by 1;
```

### Migration runner exit codes (`server/tools/ApplyMigration.java`)

`ApplyMigration` applies ONE file transactionally. The exit code says what was
proven; `migration_status` on stderr says what happened to the data.

| Exit | Meaning | `migration_status` |
|---|---|---|
| 0 | the migration committed. `connection_disposal=none` means the connection was returned cleanly; `ABORTED`, `CLOSED_FALLBACK` or `DISPOSAL_UNCERTAIN` means the commit still stands but the connection could not be reset | `applied` |
| 2 | configuration rejected **before a connection existed**: bad or missing variables, unreadable file, or a file name that is not `<digits>_<name>.sql` | — |
| 3 | connected, but the database/role proves a different target than `MIGRATION_EXPECTED_TARGET`; no migration SQL ran | — |
| 4 | connection failure, migration failure, an already-recorded version, a concurrent version conflict, or history-insert failure | `already_applied`, `version_conflict`, `rolled_back`, `outcome_uncertain` or `error` |

**Exit 4 does not mean the migration was rolled back.** It means the run did
not commit. Read `migration_status`:

- `already_applied` — the version is already in
  `supabase_migrations.schema_migrations`. The runner checks this **after** the
  history bootstrap and **before** the file runs, so the migration SQL was not
  executed and the existing row (including its recorded SQL) is untouched.
  Nothing needed to be undone; do not re-run the file blindly.
- `version_conflict` — two runners started the same version while it was absent,
  and another one recorded it first. This run's history insert affected zero
  rows, so its migration SQL was rolled back and `error_category=migration_version_conflict`
  is printed. The version is applied exactly once; the loser's failed run is
  safe to ignore after confirming the winner committed.
- `rolled_back` — the rollback completed; no schema change or history row was
  kept.
- `outcome_uncertain` — the rollback itself failed (also `rollback_failed=true`),
  so the server may still hold the transaction. The runner aborts the connection
  instead of re-enabling autocommit, and `connection_disposal` reports whether the
  abort worked (`ABORTED`), only the fallback close worked (`CLOSED_FALLBACK`), or
  neither did (`DISPOSAL_UNCERTAIN`). Inspect the database by hand; never re-run
  automatically.
- `error` — no migration ran (connection or pre-flight failure).

A committed migration whose connection cleanup failed exits 0, never 4, and
prints both `migration_status=applied` and the `connection_disposal` outcome.
Migration status and connection-disposal status are separate: one describes the
DATA, the other the CONNECTION.

A migration is never reported as applied twice. The runner serialises on the
history primary key: the first runner to insert the row commits, and any other
runner with the same version fails after its insert affects zero rows, before it
commits its own schema changes. There is no automatic retry in any outcome.

## 7. API configuration

- Device API base URL is wherever the server runs (`http://localhost:8080`).
- CORS is not configured; the till is served by the server itself.
- No API gateway: register devices with `POST /devices`, store the token securely.

### Connect the till

Once per shop, on the till server PC, after migration `0014`. From then on the sales,
payments, refunds, stock, products, staff and customers of every till reach Supabase:

1. `npm run till:connect` asks for the project's address and its publishable key, and tries
   them. There is no shop key yet: press Enter there. It saves the answers in
   `till.config.json`, but only if Supabase accepts them.
2. Restart the till server. Now the office pages know the project.
3. An admin opens the office pages on the server PC and makes a **shop key** under
   Settings. It is shown this once.
4. Run `npm run till:connect` again. Enter keeps the first two answers; give it the shop
   key. Restart the till server once more. Its log says where the records go.

What is new is sent every 20 seconds. Without internet the tills go on selling, and the
till server tries again, at least every 5 minutes, until everything has arrived. Each
record has an ID, so one that is sent twice is saved once.

The foot of the till's menu says when it last synced (new look). Managers press it to see what
the office hasn't got yet, and why.

- A secret (`sb_secret_…`) or `service_role` key never belongs on a till PC. The till
  refuses to start with one.
- The shop key can send records and fetch what managers see on the till, nothing else.
  `till.config.json` holds it, so keep that file for administrators and the till's service.
- If the PC is stolen or sold, an admin cancels its key. It stops working at once.
- Before you change the shop key, look that nothing waits to be sent. Customer details typed
  at a till wait locked with that key: with another one they have to be typed in again.
  The names of the customers known already come back with the next sync.
- To stop sending, take `sync` out of `till.config.json` and restart the till server.

### The office pages

`/office` on the till server, for managers and admins: hire purchase, payroll deductions,
customers and their private details, the interest rate and the shop keys. They work as soon as `till.config.json` knows the project
(step 1 above), and they need internet.

- **Who gets in:** an account under Authentication → Users in Supabase, with a row in
  `profiles` that is active and has the role `admin` or `manager`. The phone app's admin
  signs in with the same e-mail and password. A till PIN doesn't work there.
- **Use them on the server PC** (`http://127.0.0.1:8787/office`). They open on the other PCs
  too, but there the page comes over the shop network without protection: somebody on that
  network could change it and catch the password. The page says so.
- Nothing is saved on the PC but the sign-in, in that browser tab. It ends after 15
  minutes without use, when the tab closes, or with **Sign out**.
- The first time, an admin sets the interest rate under Settings: no contract can be made
  before that.

## 8. AI agents and MCP

No agents or MCP servers are used at runtime or required for setup. Conventions
are in `AGENTS.md`.

For coding agents only, `.mcp.json` declares one MCP server, `context7`, for
public library documentation. Claude Code asks once whether to trust it; run
`/mcp` to check it is connected. It needs no key; an optional `CONTEXT7_API_KEY`
goes in your own user-level config, never in the repository. Details and the
rules for adding any other server are in `MCP.md`.

The Claude Code hooks in `.claude/settings.json` need Node 24 (`AGENTS.md` §18).

## 9. External integrations

- Supabase (database, auth, REST) — required for the admin app.
- Mobile-money provider — adapter exists; live credentials are not required to run
  the system (webhook returns 503 without `MOMO_WEBHOOK_SECRET`).
- Expo/EAS — only for building/distributing the app.

## 10. Running locally

```bash
npm run demo        # domain walkthrough, no server needed
npm run till        # cashier UI (serves src/ui/static)
cd server && ./gradlew run     # :8080
cd admin-mobile && npm start   # Expo dev server
npm run e2e:supabase           # only with a test project's credentials set
```

## 11. Verification

```bash
npx tsc --noEmit && npx vitest run          # 109 passed / 1 skipped
cd admin-mobile && npx vitest run           # 29 passed
cd server && ./gradlew test                 # full Kotlin suite
cd ../ && npm run e2e:supabase              # 43 checks against a test project
```

## 12. Common setup issues

| Symptom | Cause | Fix |
| --- | --- | --- |
| `node:sqlite` not found | Node too old | Use Node 24+ |
| `:server:test` task not found | Single-module Gradle project | Run `./gradlew test` from `server/` |
| `relation "sales" does not exist` during 0001 | canonical baseline missing | Apply `schema.sql` first (`0000`) |
| `Invalid API key` on authenticated REST calls | user JWT sent as `apikey` | `apikey` = anon/service key; identity goes in `Authorization: Bearer <user jwt>` |
| `UPDATE requires a WHERE clause` | unfiltered PostgREST PATCH | filter with `?id=eq.…` |
| `prepared statement "S_1" already exists` | transaction pooler reuse | add `prepareThreshold=0` (ProbeState does) |
| `supabase db dump` fails on Docker pipe | Docker Desktop not running | start Docker, or use SQL-level backups |
| Expo app shows blank screen | missing `EXPO_PUBLIC_*` vars | create `admin-mobile/.env` from `.env.example` |
| Gradle build hangs on first run | downloading PG binaries | wait once; later runs are cached |
| `npm run e2e:supabase` prints SKIPPED | credentials absent | set `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` (test project only) |
