# ARCHITECTURE — System Architecture

## 1. Stack (with reasoning)

| Layer | Choice | Why |
| --- | --- | --- |
| Till domain | TypeScript, pure functions (`src/domain/*`) | Money, tax, discounts and stock must be testable without a UI or a database |
| Till storage | `node:sqlite` (Node ≥ 24) | Zero-install, synchronous, transactional; a WASM/OPFS binding is the Android path |
| Till UI | Plain HTML/CSS + one ES module (`src/ui/static`) | No build step, no framework churn, works offline from disk |
| Office pages | Plain HTML/CSS + small ES modules (`src/ui/static/office`), served by the till server at `/office` | One set of pages for every browser, and for the Android app later; the database decides who may do what |
| Sync | Outbox + ordered per-device `seq`, idempotency keys | Exactly the semantics needed to make retries safe on flaky networks |
| Server | Kotlin 2.4 + Ktor 3.6 on JVM 21 | Typed DTOs, coroutine-free request scope, one deployable jar |
| Server DB | PostgreSQL 18 (`org.postgresql` + HikariCP) | Strong constraints, transactional event application, JSONB payloads |
| Backend platform | Supabase (Postgres + Auth + PostgREST + RLS) | The admin app gets an API with **database-enforced** authorization for free |
| Admin app | Expo SDK 58 / React Native 0.88 / expo-router | One codebase for Android + iOS + web; SecureStore for sessions |
| Tests | Vitest (TS), JUnit 5 + zonky embedded PostgreSQL (Kotlin) | Real PostgreSQL semantics without Docker |

## 2. Frontend architecture

**Till.** `index.html` is two views (login, sell). `app.js` wires events to
domain calls only — it never computes totals, discounts or tax. Sessions live in
memory for the shift; the device token is stored by the device layer.

**The office's data on the till.** `src/ui/shop-desk.ts` answers `/api/shop/…`: it checks the
role, logs each opening, and shows the copy that the sync keeps in memory. The pages are small
modules in `static/tabs`, loaded when somebody opens one. What they share with the office pages
is in `static/shared`. Customer details typed here go into the outbox locked
(`src/domain/sealed-payload.ts`), and the sync opens them only to send them.

**Office pages.** `office.js` shows one page at a time, by the address after `#`; every page
is a module that reads what it shows and returns elements. `connection.js` is the only one
that talks to Supabase: signing in, reading views, calling functions, saving a customer. The till server gives
out the files, the project's address and its public key (`/office/connection.json`), and a
Content-Security-Policy that lets the page talk to that project and nowhere else. The shop
key never gets there. Text is always put on the page as text (`shared/dom.js`).

**Admin mobile.** Expo Router with a guarded group:

```
admin-mobile/src/
  app/login.tsx            public
  app/(admin)/_layout.tsx  auth gate on every navigation
  app/(admin)/dashboard.tsx products.tsx customers.tsx
  app/(admin)/hire-purchase.tsx inventory.tsx payments.tsx pos.tsx
  context/AuthContext.tsx  session + profile (role/is_active) gate
  lib/supabase.ts          single client, SecureStore adapter, anon key only
  lib/queries.ts           dashboard read model
  lib/phase43.ts, product-management.ts, admin-products.ts, summary.ts
```

Screens call `lib/*` helpers; helpers call Supabase. No screen contains SQL or a
service key.

## 3. Data flow

**Sale (offline-first).**

```
cashier tap → domain.checkout() → SQLite transaction
   (sale, sale_items, payment, stock_movement, stock_on_hand, outbox event)
→ outbox pending → till server: till_push (public key + shop key) when online
→ Supabase: claim event id → apply → one answer per record → ack
→ till_pull: stock and prices the office changed, and the managers' read-only copy
```

`src/sync/shop-sync.ts` runs this for the outbox of every till in the shop. The Kotlin
server's `POST /sync` and `GET /sync/pull` do the same between tills with databases of
their own, which this rollout doesn't have.

**Admin read.** Supabase JS → PostgREST → RLS policies → `is_admin()` →
rows. Views are `security_invoker` so they inherit exactly those policies.

**Admin write (catalog/price).** RPC (`admin_update_product_price`) runs
`SECURITY DEFINER` with `search_path = ""`, checks `is_admin()`, updates the row
and writes `product_price_audit` in the same transaction.

**Office write (contracts, payments, waiving, payroll).** The page sends what was typed, never a
total that the database doesn't check, with an ID made for that request. The function does
the same request only once, so pressing twice, or asking again after a lost answer, changes
nothing. While it isn't known whether something was saved, the form stays as it was sent.

**Reconciliation.** Admin RPC matches a confirmed payment by provider reference +
amount, sets `reconciled_at`, is idempotent on retry, and refuses mismatches
without touching the row.

**Fault side effect.** Escalating a fault inserts an approval-queue row. A payment is
blocked (`payments.blocked`) for as long as any fault on it is a posted defect. A
`SECURITY DEFINER` trigger works that out from all of them (the only sanctioned writer
of that flag), and a fault can only name a payment of its own sale.

**Staff number.** Payroll money is matched by `customers.staff_number`, so a trigger
writes every change of it in `audit_log`, with the old and the new number. A customer's ID
never changes: swapping two IDs would move a debt to another number with nothing in the log.

## 4. Folder structure

```
.
├── src/                     # till: domain, db, sync, ui, scripts entry
│   ├── domain/              # money, checkout, stock, inventory, sales, users, …
│   ├── db/                  # SQLite schema + connection/migrations
│   ├── sync/                # shop-sync (Supabase), ordering, apply, client, pull
│   └── ui/static/           # index.html, app.css, app.js
├── server/                  # Kotlin/Ktor
│   ├── src/main/kotlin/com/businessstore/pos/{api,db,domain,payments,reports,security,sync}
│   ├── src/main/resources/db/schema.sql   # canonical PostgreSQL DDL
│   ├── src/test/kotlin/…    # unit + embedded-PostgreSQL integration tests
│   └── tools/               # ApplyMigration, ProbeState, Check/Verify scripts
├── supabase/migrations/     # 0001–0010 + rollback scripts
├── admin-mobile/            # Expo app
├── scripts/                 # demo, till, contract emit, Supabase E2E
├── contract/                # generated cross-language event fixtures
├── tests/                   # Vitest suites
└── docs/                    # security audit, readiness, roadmap, this set
```

## 5. Database interaction

- Server: plain SQL with explicit transactions (no ORM) because the idempotency
  claim and stock upsert depend on exact `ON CONFLICT` semantics.
- Startup never writes schema: it calls `SchemaVerifier.requireProvisioned` and fails closed when baseline `0000` is absent. `Schema.apply` (the canonical DDL plus the `0000` history row, in one transaction) is reachable only through the explicit `./gradlew provisionDatabase` task, which validates its target before connecting.
- Migrations 0001–0010 layer the admin surface on top; each file is applied in
  one transaction and recorded in `supabase_migrations.schema_migrations`.
- Sync writes go through `EventApplier` only; every event is claimed by unique
  `event_id` before its effects are applied, so replays are no-ops.

## 6. Authentication and authorization

| Actor | Mechanism |
| --- | --- |
| Till device | Bearer token issued by `POST /devices`, hashed at rest (`device_tokens`), optional `X-Enrollment-Secret` |
| Cashier (till) | PIN bound to the device, Argon2id hash, lockout counter |
| Admin (mobile) | Supabase Auth session, `profiles.role = admin` **and** `is_active` required by `is_admin()` |
| Supervisor | additionally `profiles.is_supervisor` and `is_supervisor()` |
| Provider webhook | HMAC signature over the exact body; unset secret ⇒ 503 (never accept unsigned) |

All table access is RLS-gated; anon holds no useful access (fail-closed),
verified at REST.

## 7. API architecture

Device-facing REST (Ktor): `/health`, `/devices`, `/sync`, `/sync/pull`,
`/reports/{daily,stock,review-queue,discrepancies}`,
`/payments/mobile-money/{initiate,webhook,{id}}`. Admin-facing API is Supabase
PostgREST + five RPCs (see `API.md`).

## 8. External services

Supabase (hosted PostgreSQL, Auth, PostgREST), a mobile-money provider via an
adapter (no live credentials yet), Expo/EAS for builds. Nothing else is wired up.

## 9. AI architecture

None. The product contains no model calls, no agents and no MCP servers at
runtime. AI assistance is limited to development tooling (see `AGENTS.md`).

## 10. Environment configuration

| Variable | Consumer | Purpose |
| --- | --- | --- |
| `POS_DATABASE_URL/USER/PASSWORD` | server | PostgreSQL connection |
| `POS_PORT` | server | Listen port (8080) |
| `POS_ENROLLMENT_SECRET` | server | Gates `POST /devices`; unset ⇒ unauthenticated (warns) |
| `MOMO_WEBHOOK_SECRET`, `MOMO_PROVIDER` | server | HMAC secret + provider label |
| `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `SUPABASE_ANON_KEY`, `SUPABASE_DB_URL` | scripts | E2E/administration only, never the app bundle |
| `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY` | admin app | Public config; anon key only |

## 11. Error handling

- Server maps domain exceptions to status codes: 400 validation, 401 auth/signature,
  403 foreign device, 404 payment, 409 payment conflict, 422 unknown product /
  invalid payload (event **not** claimed, so a corrected payload can be retried),
  503 webhook disabled, 500 unhandled (logged, generic body).
- Till: checkout failures surface inline; the sale is not written when the domain
  rejects it, and a failed event application never leaves partial rows (single
  transaction).
- Admin app: errors render as text next to the action; data already on screen is
  retained.

## 12. Security boundaries

1. **Till ↔ server**: device token + device-id binding on every event.
2. **Admin ↔ Supabase**: JWT + RLS; the service-role key never leaves the server
   or CI.
3. **Provider ↔ server**: HMAC over the raw body, constant-time compare.
4. **Database ↔ client**: clients never write canonical tables; only RPCs and
   sanctioned triggers mutate protected state.
5. **Secrets**: env/secret store only; `.env` is git-ignored and never in a bundle.

## 13. Testing and deployment

- Unit/domain: Vitest (109 passing, 1 skipped).
- Server: JUnit 5 over embedded PostgreSQL 18.6 — HTTP integration, sync, pull,
  contracts, events, money, Phase 4.3 workflows, admin migrations, clean replay
  with rollbacks.
- Admin app: Vitest over pure modules (summary, product management, auth gate).
- E2E: `scripts/e2e-supabase.ts` — 43 checks against a real Supabase project,
  self-seeding and self-cleaning.
- Deployment: `gradlew installDist`/jar for the server behind a reverse proxy
  (TLS is deployment work), migrations applied by `supabase db query --file` or
  the JDBC tool; production is currently **NO-GO** pending the gates in
  `docs/production-readiness.md`.
