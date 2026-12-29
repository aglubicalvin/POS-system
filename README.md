# Business Store POS

Offline-first point-of-sale for a Ghanaian retail store: a **cashier till** that
keeps selling without a network, an **authoritative Kotlin server** on PostgreSQL,
and an **administrator mobile app** that reads and manages the business through
Supabase with database-enforced authorization.

## Key features

- **Offline checkout** — local SQLite transaction; the sale is queued and synced
  later. Totals are computed in the domain layer, never in the UI.
- **Deterministic sync** — per-device sequence numbers, idempotent event ids,
  buffered gaps, and server-side repricing that flags client discrepancies.
- **Mobile money** — initiation, HMAC-signed provider webhook, and idempotent
  admin reconciliation that refuses reference/amount mismatches.
- **Customers, payroll, hire purchase** — staff-number-based customers, monthly
  deductions matched to the employer's report, contracts with interest, installment schedules, part payments and
  late status. Managers and admins work in the **office pages**, in any browser.
- **Catalog management** — price, category and media edits with a price audit
  trail; admin-only, enforced in SQL.
- **Faults and approvals** — supervisor-only lifecycle with a payment-blocking
  side effect and an approval queue.
- **Row-level security everywhere** — anonymous requests reach nothing; six views
  are `security_invoker`; all `SECURITY DEFINER` functions pin `search_path = ""`.

## Technology stack

| Part | Stack |
| --- | --- |
| Till | TypeScript, `node:sqlite`, plain HTML/CSS |
| Server | Kotlin 2.4, Ktor 3.6, PostgreSQL 18, HikariCP, kotlinx.serialization |
| Database | PostgreSQL (Supabase) + 9 versioned migrations |
| Admin app | Expo SDK 58, React Native 0.88, expo-router, Supabase JS |
| Tests | Vitest, JUnit 5, zonky embedded PostgreSQL |

## Folder structure

```
src/                till domain, SQLite, sync, UI
server/             Kotlin/Ktor server + canonical schema.sql + tools
supabase/migrations migrations 0001–0016 and rollbacks
admin-mobile/       Expo admin app
scripts/            demo, till, contract emit, Supabase E2E
tests/              Vitest suites
contract/           generated cross-language event fixtures
docs/               audit, readiness, roadmap, compliance
```

## Setup

See `SETUP.md` for full instructions. Short version:

```bash
# till + scripts
npm install
npm test                 # unit and API suites (vitest)
npm run test:browser     # till browser tests (Playwright, uses installed Chrome)
npm run typecheck
npm run demo             # domain walkthrough
# cashier UI, see "Running the till" below
npm run till:setup       # once: shop, this till, first admin
npm run till:connect     # once: send the shop's records to Supabase
npm run till

# server (needs PostgreSQL)
cd server && ./gradlew test
./gradlew run            # listens on :8080

# admin app
cd admin-mobile && npm install && npm start
```

## Running the till

Every command below is the same in bash and PowerShell. Needs **Node 24 or
newer** (it uses the built-in `node:sqlite`).

**First time, on the till server PC:**

```
npm install
npm run till:setup
```

It asks for the shop name, the database folder, this till's name, whether
other tills on the shop network may connect, and the first admin's name and
PIN (not shown while typed). It refuses to run if the till is already set up
or the database already holds a shop. It writes `till.config.json` and prints
this till's `TILL_DEVICE_ID`.

**In a shop:** install the till server on Windows as a service, with the
firewall rule and backups, using [docs/install-windows.md](docs/install-windows.md).

**Every day:**

```
npm run till
```

Then open <http://127.0.0.1:8787> on the server PC. The admin adds managers,
cashiers, products and stock with **Staff & PINs**, **Products** and **Goods
received** in the menu (all under **Manage** in the old look). If a delivery gets no answer,
press **Receive** again on the same till: it is recorded only once. Before you
enter it on another till, look at the stock. A till sells only while its shift
is open. Cashiers open and close it
with **Open shift** / **Close shift** (a blind count; a difference over
GHS 5.00 needs a manager's PIN).

**Other tills in the shop** (setup answered *y* to the shop network): on each
till PC open `http://<server PC address>:8787`. The first time, it shows
**Pair this till**: type a till name (for example `TILL-2`) and an admin enters
their PIN. That PC then is its own till, with its own receipt numbers and
shifts; staff log in there with their own PIN.

| Setting (`till.config.json`) | Override | Meaning |
| --- | --- | --- |
| `db` | `TILL_DB` | The SQLite file. Created and migrated if missing. `data/*.sqlite` is git-ignored. |
| `deviceId` | `TILL_DEVICE_ID` | The till on the server PC itself. It only applies to that PC's own browser (loopback); every other PC must be paired. |
| `host` | `TILL_HOST` | `127.0.0.1`: this PC only (default). `0.0.0.0`: the shop network too. |
| `port` | `TILL_PORT` | Default `8787`. |
| `sync` | `TILL_SYNC_URL`, `TILL_SYNC_PUBLIC_KEY`, `TILL_SYNC_SHOP_KEY` | Where the shop's records go. Written by `npm run till:connect`; without it nothing leaves the PC. See `SETUP.md` §7. |

`TILL_CONFIG` points at another config file. A variable that is set and not
empty overrides the file.

**On the shop network:**

- Put the till server on the shop's own **wired or private** network, never on
  guest Wi-Fi or any network customers can join.
- Pages and PINs travel over plain HTTP inside the shop. That is acceptable
  only on a network the shop controls; anyone who can join it can watch the
  traffic.
- Every API call needs a paired till; selling also needs a staff login. A
  login ends after 8 hours without use.
- Wrong PINs are limited to 10 per 5 minutes per PC (then "wait a few
  minutes"), on top of each person's own 5-try lockout.
- Several tills can sell at once: one server owns the database, and every
  sale, payment and stock change is one SQLite transaction (WAL). The last
  unit sells once; a card or MoMo reference is used once across all tills.

**Backups.** Give setup a folder on a second disk or a USB drive (or set
`backupDir` in `till.config.json`, for example `"backupDir": "E:\\till-backups"`,
then restart the till). The till then:

- backs up once a day while it runs (it checks every hour, so a PC that is off
  at night still gets one), using SQLite's online backup, safe while tills sell;
- writes each backup as one file, `till-<date>T<time>Z.sqlite`, checked with
  SQLite's integrity check before it gets that name;
- keeps 30 days (`backupKeepDays`) and deletes only its own files;
- if the drive is missing, logs `BACKUP FAILED` and keeps selling; an admin
  sees the reason under **Backups** in the menu, where **Back up now** makes one
  at once (audited).

Keep the USB drive plugged in, and every week or so copy the newest backup
somewhere away from the shop.

**Restore** (a damaged PC, or moving to a new one):

```
npm run till:restore
```

1. Stop the till first (on a Windows install: `Stop-Service BusinessStoreTill`
   in an administrator PowerShell). Restore refuses while it is running.
2. Give it the backup file. It checks the file before changing anything: a
   sound database, holding a till, every till's audit log intact, stock levels
   matching the stock ledger. It prints the number of sales and the last sale.
3. On a new PC it asks the data folder, whether other tills on the shop
   network may connect, and the backup folder (as setup does; or give
   `-- --shop-network=yes --backup-dir=E:\till-backups`), and writes
   `till.config.json` with the shop name from the backup. See
   [docs/install-windows.md](docs/install-windows.md), "Disaster recovery". On a
   PC that already has a till you must type `RESTORE`; the old database is kept
   beside it as `till.sqlite.before-restore-<time>.sqlite`, and its settings
   are kept.
4. Start the till again. Sales made after that backup are not in it.

**At the till:**

- Payment methods: cash, card, bank transfer, MTN MoMo, Telecel Cash, AT
  Money; a sale can be split across several. Card, bank and MoMo need a
  reference. MoMo stays **unconfirmed** until a manager or admin marks it
  confirmed (or not received) under "Unconfirmed MoMo", with a manager PIN and
  a reason; the sales report keeps it apart from money received. Credit and
  hire purchase are not taken at the till.
- **Scanning:** the box above the products takes a barcode scanner (USB,
  set to type the code then Enter) or a typed SKU: Enter adds the product,
  +1 if it is already in the cart. Typing a name filters the products.
- **A busy server:** if the database is briefly busy, the till tries the sale
  again by itself (same sale, never twice); if it still cannot, it says so
  and **Sell** again is safe.
- **Cash given and change:** for a cash payment, type what the customer
  handed over; the till shows the change and prints it on the receipt.
- **Receipts** print on each till's 80 mm receipt printer (network port 9100,
  or a Windows printer queue) from the server PC. A printer problem never
  stops or undoes a sale: the till says why and offers **Retry print**. Every
  later print of the same receipt says **COPY**. Setup: [docs/printing.md](docs/printing.md).
- **Refunds and voids:** **Find sale** looks up a receipt; choose the items
  to give back (stock returns to the shelf) and how the money goes back
  (cash, or to the customer's card or MoMo with its reference). A manager
  approves with a PIN and a reason; a refund receipt prints. Items can't be
  refunded twice, and no more than was received can be given back. If the
  till's answer gets lost, open the sale again: it lists every refund that
  is recorded, and how it goes back. **Void sale** refunds everything left.
  **Void cart** clears a sale not yet made, no PIN needed. The sales report
  shows refunds on their own rows and totals.
- **Customer on a sale:** on a till that is connected to the office, **Sell** has a
  Customer box. Type a name, and a telephone if there is one: the customer gets an ID
  such as `C-0048` with the sale. Somebody who was here before is found by name,
  telephone or ID, and keeps it. Empty is fine: the sale then shows as "Walk-in".
  **Sales history** shows the customer of each sale, finds one, and counts them.
  A name and a telephone need no manager; everything else about a customer does.
  The till server gives out the IDs. They are only in its own file, so they come back
  with a backup of it, not from the office. After a restore the next ID skips 500, also
  counted from the till data that the backup replaces, so that an ID given out since
  that backup doesn't go to somebody else; whoever got one since then gets a new one.
  Only when an old backup is put back again on yet another PC, or the replaced data
  can't be read, can the till not know which IDs were given out in between.
- **A sale without an answer** (the network or the server PC drops out after
  **Sell**): the till asks the till server what became of it before it sells
  anything else, also after F5 or when another cashier logs in. It shows the
  receipt of a saved sale, or says that nothing was saved. If the cart has
  changed meanwhile, it asks whether the cart is for the next customer. As
  long as the server PC is silent, that till can't sell.
- **Cash-up:** **Close shift** asks for a count of each Ghana cedi note and
  coin, without showing what the drawer should hold. A difference over the
  cash-up limit (GHS 5.00 unless a manager changes it in **Settings**) needs a
  manager PIN and a note. The Z-report for the shift then shows on screen
  and prints: sales and money received by method, unconfirmed MoMo, refunds,
  expected cash, counted cash and the variance. **Last Z-report** reprints it.
- **Sales history:** the sales of today, or of the days somebody chooses, newest
  first and 50 at a time, found by receipt number or way of paying. A cashier sees
  only their own sales, which the till server enforces; managers and admins see
  everybody's and can choose one cashier. Voided and refunded sales and unconfirmed
  MoMo are marked, and "Received" leaves out what isn't confirmed. A receipt number
  opens the sale in **Find sale**. The figures are those of the sales report.
- **Suppliers:** managers and admins look up, add and change suppliers (name,
  telephone, e-mail) under **Suppliers** in the menu; each change is in the
  activity log. Cashiers can't open it, and the till server refuses them too. A
  delivery from a name that isn't in the list adds it, so after a change of name
  type the new one under **Goods received**. The list stays on the till server: it
  isn't sent to Supabase.
- **Activity log:** managers and admins read who did what, when and at which
  till, with the old and the new value, by day, person and type. It lists this
  shop's till server only, not the office pages. Each action shows only the fields
  on its list in `src/reports/activity-log.ts`; an action without one shows its
  name alone. The till server refuses cashiers.
- **Importing the shop's data:** admins import products and opening stock
  from CSV under **Data import**, with a preview first. Templates, examples and
  steps: [docs/import/README.md](docs/import/README.md).

**In the office** (managers and admins, needs internet): open `http://127.0.0.1:8787/office`
on the server PC and sign in with the e-mail and password of the phone app. Hire purchase:
the list in the paper form's columns, new contracts, payments, waiving, the customer's and
witness's private details; for admins also the interest rate and the shop keys. Customers:
find, add and change them. The sign-in belongs to that browser tab and ends after 15 minutes
without use. Setup: `SETUP.md` §7.

**Payroll deductions**, once a month, in the same office pages:

1. Save the employer's report as CSV (Excel: *File*, *Save as*, type CSV) and choose it under
   the right month. The page shows what each line would be, who is missing, and which rows of
   the file it leaves out. Nothing is saved before **Import this report**.
2. Decide the lines that don't match: **Count it** for a customer, or **Set aside**, each with
   a reason. A manager can add a note; only an admin decides.
3. Once the employer's transfer is in the bank, tick the lines it paid and record it with its
   transaction number and whole amount. Only then does it count as money received.

The same report again changes nothing. A wrong file can be discarded as long as none of its
money is recorded.

**The office's data on the till** (new look, once the shop is connected, `SETUP.md` §7):

- **Hire purchase** and **Payroll deductions:** managers and admins read the contracts and each
  month as the office last had them, with the time of that copy. A cashier doesn't have these
  tabs. Nothing can be changed here: that is for the office pages.
- **Customers:** here a cashier types in a new customer, or a customer's Ghana card, district or
  station and witness, after a manager's PIN. Afterwards everybody at the till sees only masks,
  such as `GHA-*******89-0`. The full details open in the office pages.
- **Last synced**, at the foot of the menu: when the shop's records last reached the office. It
  stands out after an hour, or when the office refused something. Managers press it to see what
  the office hasn't got yet and why, and can try again.

## Running in development and production

- **Development:** local PostgreSQL or a Supabase dev project; server via
  `./gradlew run`; till via `npm run till`; admin app via Expo.
- **Production:** server jar behind a TLS-terminating proxy, managed PostgreSQL,
  migrations applied in order with a verified backup. Production is currently
  **NO-GO** — see `docs/production-readiness.md`.

## Environment variables

| Variable | Used by | Notes |
| --- | --- | --- |
| `POS_DATABASE_URL`, `POS_DATABASE_USER`, `POS_DATABASE_PASSWORD` | server | PostgreSQL connection |
| `POS_PORT` | server | default 8080 |
| `POS_ENROLLMENT_SECRET` | server | gates device registration; unset ⇒ unauthenticated (warns) |
| `MOMO_WEBHOOK_SECRET`, `MOMO_PROVIDER` | server | webhook HMAC; unset ⇒ 503 |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_DB_URL` | scripts only | never in the app bundle |
| `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` | admin app | public values only |

`.env` files are git-ignored; use a secret store in deployed environments.

## Database setup

Provisioning and startup are **separate** operations, by design.

**Normal startup never writes schema.** `Application.main` connects, runs a
read-only check (`SchemaVerifier.requireProvisioned`) for the
`supabase_migrations` schema, the `schema_migrations` table and baseline version
`0000`, and exits with `STARTUP_FAILED` if they are absent. It never creates a
schema, creates a table, applies DDL, records migration history or runs a
migration — starting the server cannot change the database.

**Provisioning is explicit and separately confirmed.** There are two strictly
separate paths â€” a remote/Supabase one and a loopback-only local one â€” and both
end in the same transactional baseline apply. The remote one is:

**Remote / Supabase** (`provisionDatabase`) requires a Supabase pooler host
(`aws-<n>-<region>.pooler.supabase.com`), port 5432 or 6543, a
`POS_DATABASE_ROOT_CERT` (Supabase's `prod-ca-2021.crt`) whose SHA-256 matches
`POS_DATABASE_ROOT_CERT_SHA256` (required, supplied independently), `sslmode=verify-full`,
and a pooler login whose project suffix matches `POS_EXPECTED_TARGET`. It is the
only task that writes to a remote database. `sslmode=require` and `verify-ca` are
rejected: they do not verify the server's identity, so they cannot establish that
the credential is being sent to Supabase.

The URL may set only `sslmode=verify-full`. SSL factories, hostname verifiers and
URL-supplied root certificates (`sslfactory`, `sslhostnameverifier`,
`sslrootcert`, ...) are rejected rather than stripped, duplicate `sslmode` values
are rejected, a comma-separated multi-host authority is rejected (pgJDBC would
fail over to the next host), and the connector is built from validated fields so
no URL parameter can reach the driver.

```bash
cd server
PROVISION_CONFIRM=yes \
POS_DATABASE_URL='jdbc:postgresql://<host>:<port>/postgres' \
POS_DATABASE_USER='postgres.<project-ref>' \
POS_DATABASE_PASS='<secret, never logged>' \
POS_EXPECTED_TARGET='<same 20-char project-ref>' \
./gradlew provisionDatabase
```

The run validates everything **before opening a connection**, then:

1. rejects any `PROVISION_CONFIRM` other than the exact string `yes`;
2. rejects a missing, malformed or credential-bearing `POS_DATABASE_URL`
   (there is no default target, and the database must be `postgres`);
3. requires `POS_EXPECTED_TARGET`, because a pooler hostname is shared by every
   project in a region and identifies nothing on its own;
4. requires the pooler username `postgres.<project-ref>` to *match* that
   expected target — the only per-project signal a JDBC URL carries;
5. connects, confirms `current_database()` is `postgres`, applies the baseline
   and records version `0000` **in one transaction**, rolls back on any failure,
   and re-reads the baseline before reporting success.

Re-running is safe: an already-provisioned database reports
`already_provisioned` and nothing is duplicated.

**Local PostgreSQL** (`provisionLocalDatabase`) is the developer-laptop path and
never touches a remote database:

```bash
cd server
LOCAL_PROVISION_CONFIRM=yes \
POS_LOCAL_DATABASE_URL='jdbc:postgresql://localhost:5432/business_store' \
POS_LOCAL_DATABASE_USER='business_store' \
./gradlew provisionLocalDatabase
```

It requires `LOCAL_PROVISION_CONFIRM=yes` (exactly), accepts only loopback hosts
(`localhost`, `127.0.0.1`, `::1`), refuses any remote host before opening a
connection, and does not need a Supabase project reference. Two different
confirmation variables keep the paths from being used interchangeably.

After connecting, the remote path re-reads the **session's own** `current_user`
and `current_database()`. Behind a shared pooler those are corroborating, not
authoritative â€” the pooler need not expose the original login, and
`inet_server_addr()/port` describe the backend-side socket rather than the
client-facing endpoint. TLS (`verify-full` against the pinned root) is the
identity guarantee; `POS_EXPECTED_TARGET` remains the operator's explicit
assertion and is checked against the session when the pooler exposes it.

Verify the baseline exists:

```sql
select version, name from supabase_migrations.schema_migrations order by version;  -- expect 0000
```

Then start the server normally with `POS_DATABASE_URL` / `POS_DATABASE_USER` /
`POS_DATABASE_PASSWORD`.

### Applying migrations 0001–0016

The admin surface is migrations `0001`–`0016` and is a **separate, deliberate
step**. `provisionDatabase` never applies them:

```bash
supabase db query --linked --file supabase/migrations/0001_admin_foundation.sql
# … in filename order through 0016
```

Verify with `server/tools/ProbeState.java` (read-only) and
`CleanReplayMigrationTest` / `AdminMigrationTest`.

**Staging has not been provisioned and no migration has been applied there.**
The read-only identity probe confirmed connectivity and a read-only transaction
only; staging still reports `migration_history: not_initialized`. Provisioning
staging requires separate explicit authorization.
## API documentation summary

- Device API: `/health`, `/devices`, `/sync`, `/sync/pull`, `/reports/*`,
  `/payments/mobile-money/*` — see `API.md`.
- Admin API: Supabase PostgREST tables/views plus RPCs (`is_admin`,
  `admin_update_product_price`, `admin_reconcile_mobile_money_payment`,
  `admin_create_hire_purchase_contract`, …).

## AI agents overview

There are **no runtime agents**. Development-time agent conventions, guardrails
and handoff rules live in `AGENTS.md`; MCP integration is documented (and absent)
in `MCP.md`.

## Usage instructions

1. Register the till (`POST /devices`) and store its token securely.
2. Cashier logs in with a PIN bound to that device.
3. Add products, choose a payment method, checkout, show the receipt.
4. Admin signs in to the mobile app to review the dashboard, manage catalog,
   customers, hire purchase and MoMo reconciliation.

## Example workflows

- **Offline sale → sync:** sell without internet → the sale waits in the outbox →
  the till server sends it with `till_push` once it is online → Supabase answers for
  each record. Sent twice, it is still saved once.
- **Catalog change:** admin edits price → RPC writes row + audit → tills pull the
  upserted product.
- **MoMo reconciliation:** admin pastes provider reference + amount → RPC matches
  or refuses; retry is a no-op.

## Contributing

- Keep money in integer pesewas and business rules in `src/domain` or SQL.
- New database changes need a migration **and** its rollback plus a test.
- Do not weaken RLS, checks or tests to make a suite pass.
- Run the narrowest covering check before finishing; report what did not run.

## Future improvements and roadmap

Till UI completeness (voids/refunds, MoMo screens, inventory screens), Capacitor
packaging with an Android SQLite binding, ESC/POS byte encoding, live payment
provider credentials, MFA and server-side login, TLS/HSTS, GRA E-VAT, load and
OWASP testing, then a single-shop pilot. Details in `docs/roadmap.md` and
`PLAN.md`.

## License

No license file exists in this repository; all rights are reserved by the owner.
Add a license before distributing.
