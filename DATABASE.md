# DATABASE — Database Design

PostgreSQL 18 (Supabase). Canonical DDL: `server/src/main/resources/db/schema.sql`
(recorded as migration `0000 baseline_schema`). Admin extensions live in
`supabase/migrations/0001`–`0016`. The till uses a parallel SQLite dialect in
`src/db/schema.ts`; the two are kept field-identical by `tests/schema.test.ts`.

Verified fingerprint after 0009 (measured on two projects): **30 tables, 6 views,
20 policies, 12 functions, 5 triggers, 60 foreign keys, 111 CHECK constraints,
68 UNIQUE constraints, 0 sequences, 0 tables without a primary key.**
`0010` adds one policy (21), 5 functions (17) and 3 triggers, and turns on row level
security for the 14 tables that had none, so all 30 have it (checked by
`CleanReplayMigrationTest`; not yet measured on a project). `ProbeState` counts each
trigger once now: 3 after 0009, 6 after `0010`. The 5 above counted their events.
`0011` adds 4 tables, 4 policies, 22 functions and a trigger;
`0012` adds 4 tables, 1 view, 12 policies, 18 functions and 4 triggers;
`0013` adds 2 tables and 13 functions; `0014` adds 1 table and 19 functions;
`0015` adds 1 table, 1 policy and 1 function; `0016` adds 1 table, 5 functions and 1 trigger.

## 1. Table structures

### Canonical POS (21)

| Table | Key | Purpose |
| --- | --- | --- |
| `devices` | `device_id` text | Registered tills, store scope, token expiry |
| `device_tokens` | `token_hash` | Hashed bearer tokens (never the raw token) |
| `users` | `user_id` text | Cashiers/managers/admins, PIN + password **hashes** only |
| `suppliers` | `supplier_id` | Purchase counterparties |
| `products` | `product_id` | Catalog: price, cost, `tax_rate_bp`, low-stock threshold, media |
| `goods_received` / `goods_received_items` | `grn_id`, `item_id` | Receiving headers/lines |
| `shifts` | `shift_id` | Cash float, expected vs counted, variance |
| `sales` | `sale_id` | Receipt number, totals, kind (`sale/void/refund`), sync state |
| `sale_items` | `item_id` | Line: qty, unit price, discount, tax, `price_source` |
| `payments` | `payment_id` | Method, amount, status, provider ref, `blocked` (0009) |
| `stock_movements` | `movement_id` | Append-only ledger with reason codes |
| `stock_on_hand` | `product_id` | Materialised cache, rebuildable from movements |
| `receipt_counters` | (`device_id`,`day`) | Gapless per-device receipt numbers |
| `outbox` | `event_id` | Pending events, idempotency key, attempts |
| `processed_events` | `event_id` | Applied events with result payload |
| `approvals` | `approval_id` | Requester, approver, action, entity, reason |
| `audit_log` | `audit_id` | Hash-chained (`prev_hash`, `hash`), append-only |
| `device_sync_state` | `device_id` | Contiguous ack watermark, last hash |
| `pending_events` | (`device_id`,`seq`) | Buffered gap events |
| `rejected_events` | (`device_id`,`seq`) | Permanently invalid payloads |

### Admin extensions (20)

| Table | Key | Purpose |
| --- | --- | --- |
| `profiles` | `id` → `auth.users` | Role, `is_active`, `mfa_required`, `is_supervisor` |
| `product_categories` | `product_id` | One category per product |
| `product_price_audit` | `audit_id` | Old/new price, changed_by, reason |
| `customers` | `customer_id` uuid | Staff number, company, phone, payment preference |
| `customer_private_details` | `customer_id` | Ghana card number, district or station; reached only through functions that log it |
| `hire_purchase_witnesses` | `witness_id` | One per contract: name, phone, Ghana card, address, when the paper form was signed; a removed one keeps only its ID; reached the same way |
| `hire_purchase_form_photos` | `photo_id` | The photo of the signed form, as a JPEG of up to 500 KB, and who added it; one for each witness, reached the same way. A removed photo leaves an empty row, so the same request can't bring it back |
| `shop_keys` | `key_id` | Till servers that may send records: name, a hash of the secret, when it last called; reached only through functions |
| `payroll_deductions` | `deduction_id` | One row per customer per month: what the instalments due that month add up to, what came off the salary for it, and whether that makes it part paid or paid |
| `payroll_reports` | `report_id` | Each import of the employer's report that brought something new; discarded ones keep the reason |
| `payroll_report_lines` | `line_id` | Staff number, name and amount as reported; matched, for review, set aside or paid |
| `payroll_receipts` | `request_id` | Money from the employer: day, bank number, what the transfer brought in, what these lines are of it, who recorded it |
| `payroll_transfer_corrections` | `request_id` | Each time the whole amount of a bank transfer was put right: from, to, why, by whom |
| `payroll_take_backs` | `request_id` | Each time the money of a line was taken back: how much, from which receipt, why, by whom |
| `hire_purchase_contracts` | `contract_id` | Product and its name when sold, rate, tax, interest, total, deposit, duration, balance, status |
| `hire_purchase_payments` | `hp_payment_id` | Installment schedule: due, paid and waived amounts of each |
| `hire_purchase_receipts` | `payment_id` → `payments` | Money received on a contract: which day, who recorded it, request ID, the payroll line it came from |
| `hire_purchase_allocations` | (`payment_id`,`hp_payment_id`) | Which installments a payment paid, and how much of each |
| `hire_purchase_reversals` | `payment_id` → `hire_purchase_receipts` | A payment or deposit that was taken back: how much, why, by whom, when |
| `hp_settings` | one row | The monthly rate for new contracts |
| `approval_queues` | `queue_id` | Supervisor queue for escalated faults |
| `faults` | `fault_id` text | Sale/payment fault with lifecycle + `payment_blocked` |

## 2. Relationships (ER, core)

```mermaid
erDiagram
  devices ||--o{ device_tokens : has
  devices ||--o{ sales : records
  users ||--o{ sales : cashier
  users ||--o{ shifts : opens
  sales ||--o{ sale_items : contains
  sales ||--o{ payments : paid_by
  products ||--o{ sale_items : sold_as
  products ||--o| stock_on_hand : cached_as
  products ||--o{ stock_movements : moves
  suppliers ||--o{ goods_received : supplies
  goods_received ||--o{ goods_received_items : contains
  sales ||--o{ approvals : may_need
  profiles ||--o{ approval_queues : supervises
  customers ||--o{ sales : buys
  customers ||--o{ payroll_deductions : owes
  payroll_deductions ||--o{ hire_purchase_payments : adds_up
  payroll_reports ||--o{ payroll_report_lines : contains
  payroll_deductions ||--o{ payroll_report_lines : matched_by
  payroll_receipts ||--o{ payroll_report_lines : pays
  payroll_report_lines ||--o{ hire_purchase_receipts : brings
  customers ||--o| customer_private_details : has
  customers ||--o{ hire_purchase_contracts : signs
  hire_purchase_contracts |o--o| hire_purchase_witnesses : witnessed_by
  hire_purchase_witnesses ||--o{ hire_purchase_form_photos : signed_on
  hire_purchase_contracts ||--o{ hire_purchase_payments : schedules
  hire_purchase_contracts ||--o{ hire_purchase_receipts : receives
  payments ||--o| hire_purchase_receipts : is
  hire_purchase_receipts ||--o{ hire_purchase_allocations : splits_into
  hire_purchase_payments ||--o{ hire_purchase_allocations : paid_by
  products ||--o{ hire_purchase_contracts : financed
  sales ||--o{ faults : reported_on
  payments ||--o{ faults : blocks
  profiles ||--o{ faults : reports
```

## 3. Data types and money rules

- Money and quantities: `BIGINT` (pesewas / units). No `NUMERIC`, no floats.
- Tax: `tax_rate_bp` basis points (1250 = 12.5%).
- Hire purchase: the rules for interest, rounding, the schedule and late payment are
  at the top of `0011_hire_purchase_rules.sql`. Only the database works them out;
  pages ask `admin_quote_hire_purchase`.
- Money received on a contract: its confirmed `payments` without the ones in
  `hire_purchase_reversals`. A reversed payment is never changed or deleted, so
  whatever adds up `payments` has to leave those out.
- Time: `TIMESTAMPTZ` (the dashboard groups by UTC date).
- Identity: canonical tables use text ids supplied by the device (UUID strings);
  admin tables use `uuid` with `gen_random_uuid()`.
- Flexibility: sync payloads in JSONB (`outbox.payload`, `processed_events.payload`,
  `rejected_events.payload`, `audit_log.details`).

## 4. Indexing strategy

- Primary keys on every table (verified: 0 tables without a PK).
- Hot paths: `sales(device_id, created_at)`, `sale_items(sale_id)`,
  `payments(sale_id)`, `payments(status)`, `stock_movements(product_id, occurred_at)`,
  `outbox(status, device_id, seq)`, `audit_log(device_id, seq)`,
  `device_tokens(device_id)`.
- Admin: partial index on pending approval-queue rows; indexes on
  `faults(sale_id)`, `faults(payment_id)`, `faults(status)`.
- Unique constraints double as indexes: `sales(device_id, receipt_number)`,
  `outbox(device_id, seq)`, `payments.idempotency_key`, `customers.staff_number`,
  `audit_log(device_id, seq)`, event/seq pairs on the sync tables.

## 5. Migrations

| File | Contents | Rollback |
| --- | --- | --- |
| `0000` (runtime) | Canonical schema from `schema.sql` | n/a (recreate) |
| `0001_admin_foundation` | profiles, `is_admin()`, 9 policies, 2 dashboard views | yes |
| `0002_product_management` | categories, price audit, 2 admin RPCs, catalog view | yes |
| `0003_dashboard_aggregation_and_authz` | fixed daily roll-up view, authz | yes |
| `0004_rpc_search_path_hardening` | `search_path = ""` on the RPCs | yes |
| `0005_customers_payroll_hirepurchase` | customers, payroll, hire purchase, MoMo channels, 2 views | yes |
| `0006_phase43_workflows` | inventory view, RPCs for contracts/installments/media, dashboard view refresh | **no** |
| `0007_mobile_money_reconciliation` | reconcile RPC, payments constraints | **no** |
| `0008_authorize_admin_policies` | retargets 15 admin policies to `authenticated` | yes |
| `0009_phase47_faults` | faults, approval_queues, supervisor role, block triggers | yes |
| `0010_lock_open_tables` | row level security on the last 14 tables, no table for the public key, direct writes only to `customers`, `payroll_deductions`, `faults` and `approval_queues`, new tables start closed; a fault blocks only a payment of its own sale; a changed staff number is logged | yes (the public key stays out) |
| `0011_hire_purchase_rules` | hire-purchase interest, part payments, receipts, reversals, late status, waiving, activity log, stock; open payroll deductions of older contracts are closed; the phone app's two old functions refuse | yes, until the first contract, payment, reversal or waiver made under it |
| `0012_payroll_deductions` | one deduction per customer per month from the instalments, the employer's report, review list, payroll money, read access for managers; the phone app no longer writes `payroll_deductions` | yes, until the first report is imported |
| `0013_private_details` | Ghana card, district or station and witnesses in tables nobody opens directly, masked lists, every view and change logged, also changes to a customer | yes, while no private detail is saved |
| `0014_till_sync` | the two functions of the till servers and the shop's secret; the dashboard leaves out voided sales and takes a refund's profit back | yes; the tills' records stay |
| `0015_payroll_take_back` | an admin takes back a payroll line that was recorded by mistake, with all its payments | yes, until the first line is taken back |
| `0016_signed_form_photos` | a photo of the signed form, for managers and admins only, each opening logged | yes, once every photo is removed |

Rules: apply in filename order, one transaction per file, record history after
each. `supabase db query --file` is the sanctioned path; the JDBC tools in
`server/tools` enforce the same discipline (read-only probe, transaction-scoped
apply). The 0006/0007 rollback gap is tracked in `docs/production-readiness.md`.

## 6. Seed data

- Tests build their own data: `seedServer()` (Kotlin), `tests/helpers.ts` (Vitest),
  and the E2E script seeds auth users, profiles, a cashier, a sale and a payment
  through the service role, then deletes them.
- `scripts/demo.ts` walks the till domain end to end.
- The admin app has no fixtures; it reads whatever the project contains.

## 7. Data integrity (verified 2026-11-01)

| Check | Result |
| --- | --- |
| Unvalidated foreign keys | 0 of 60 |
| Tables without a primary key | 0 |
| Orphan `profiles` (no `auth.users`) | 0 |
| Orphan `sales.cashier_id` | 0 |
| Orphan `payments.sale_id` | 0 |
| MD5 checksums, live vs backup (customers, sales, profiles, payments) | match |
| Sequences | 0 — all keys are client-supplied text or `gen_random_uuid()` |
| RLS enabled | on 16 of 30 tables (the other 14 were open until `0010`) |
| `search_path` pinned | 12/12 public functions |

The dev project was rebuilt from these migrations with its data preserved; the
**same row counts and checksums** were reproduced afterwards.

## 8. Performance considerations

- Checkout is local (SQLite) and the server only sees batched events, so the
  critical path has no network round trip.
- `stock_on_hand` is a cache; the movement ledger is the source of truth and can
  rebuild it, so a bad cache is recoverable without data loss.
- Sync pulls use per-source cursors (`since={deviceId: seq}`) and a bounded
  `limit` (≤1000), preventing full-table scans on catch-up.
- The dashboard view aggregates once per day instead of per line item
  (regression-tested by `AdminMigrationTest`).
- Known gaps: no partitioning or archival for `audit_log`/`stock_movements`, no
  connection-pool tuning for production, no query plan review under load.
