# API — API Documentation

Two APIs serve this system:

1. **Device API** — Kotlin/Ktor server, used by tills. Base URL
   `http://<server>:8080`, no version prefix (single-tenant, versioned by deploy).
2. **Admin API** — Supabase PostgREST + RPCs, used by the admin mobile app and
   scripts. Base `https://<project-ref>.supabase.co`, REST root `/rest/v1`,
   auth `/auth/v1`.

Versioning strategy: the device API is additive-only; breaking changes are a new
path (e.g. `/sync/v2`) deployed alongside. Supabase migrations are immutable once
applied; changes ship as new numbered files.

## 1. Device API endpoints

| Method | Path | Auth | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | none | Liveness `{status:"ok",service:"business-store-server"}` |
| POST | `/devices` | optional `X-Enrollment-Secret` | Register a till, returns device id + bearer token |
| POST | `/sync` | device bearer | Apply a batch of events |
| GET | `/sync/pull` | device bearer | Relay other devices' events since cursor |
| GET | `/reports/daily` | device bearer | Daily sales for `from`,`to`,`deviceId` |
| GET | `/reports/stock` | device bearer | Stock levels |
| GET | `/reports/review-queue` | device bearer | Movements requiring review |
| GET | `/reports/discrepancies` | device bearer | Sales whose client total ≠ server total |
| POST | `/payments/mobile-money/initiate` | device bearer | Create/lookup a pending MoMo payment |
| POST | `/payments/mobile-money/webhook` | HMAC `X-Momo-Signature` | Provider callback (no device token) |
| GET | `/payments/mobile-money/{paymentId}` | device bearer | Payment status |

### POST /devices

```json
// request
{ "storeId": "store-accra-01", "name": "TILL-1", "model": "tablet", "deviceId": "optional-uuid" }
// 201
{ "deviceId": "uuid", "token": "raw-token-shown-once", "expiresAt": "2026-12-01T00:00:00Z" }
```

Rules: 401 when `POS_ENROLLMENT_SECRET` is set and the header does not match
(constant-time compare). The raw token is never stored — only its hash.

### POST /sync

```json
{ "events": [ { "eventId": "uuid", "deviceId": "uuid", "seq": 41,
  "eventType": "sale.created", "aggregateId": "sale-uuid", "payload": { } } ] }
```

```json
// 200
{ "results": [ { "eventId": "uuid", "status": "applied", "seq": 41 } ] }
```

- 403 if any event claims another `deviceId` (one till cannot forge another's
  movements).
- 422 `unknown product` / `invalid event payload` — the event is **not** claimed,
  so a corrected payload can be resent after the catalog syncs.
- Idempotent: re-sending an applied event returns `duplicate` and changes nothing.
- Ordering: per-device `seq`; gaps are buffered in `pending_events` until filled.

Event types: `sale.created`, `payment.updated`, `product.upserted`,
`user.upserted`, `goods_received.created`, `stock.adjusted`, `shift.*`,
`audit.appended` (see `contract/events.json`, generated).

### GET /sync/pull

Query: `since` = JSON map `{sourceDeviceId: lastSeq}` (URL-encoded), `limit` 1–1000
(default 200). Response `{ "events": [ envelope… ] }`, store-scoped and
authenticated. Invalid `since`/`limit` ⇒ 400.

### Reports

`GET /reports/daily?from=YYYY-MM-DD&to=YYYY-MM-DD&deviceId=…` →
`[{deviceId, day, salesCount, revenue, discounts, tax, refunds, grossProfit}]`.
Missing `from` ⇒ 400.

### Mobile money

```json
// initiate
{ "paymentId": "pay-uuid", "saleId": "sale-uuid", "amount": 10050,
  "msisdn": "233244000000", "provider": "mtn-momo" }
// 201 new / 200 existing
{ "paymentId": "pay-uuid", "status": "pending", "providerRef": "…", "created": true }
```

Webhook: raw body + `X-Momo-Signature` HMAC. `503` when `MOMO_WEBHOOK_SECRET` is
unset (refuse unsigned callbacks), `401` on bad signature, `409` on a conflicting
terminal state.

## 2. Admin API (PostgREST)

Every read is RLS-gated. The public key alone reaches no table or view: requests
without a sign-in are **refused** (`0010`). It can run two functions, `till_push` and
`till_pull`, and both ask for the shop's secret first (`0014`).

| Table/view | Method | Who |
| --- | --- | --- |
| `profiles` | SELECT | own row (any authenticated); all rows (admin) |
| `sales`, `sale_items`, `payments`, `products`, `stock_on_hand`, `stock_movements` (read-only), `approvals`, `audit_log`, `faults`, `approval_queues` | SELECT | admin (`is_admin()`); faults writes supervisor-only |
| `customers`, `hire_purchase_contracts`, `hire_purchase_payments`, `hire_purchase_receipts`, `hire_purchase_allocations`, `hire_purchase_reversals`, `hp_settings`, `payroll_deductions`, `payroll_reports`, `payroll_report_lines`, `payroll_receipts`, `payroll_transfer_corrections`, `payroll_take_backs` | SELECT | manager or admin (`is_manager()`) |
| `hire_purchase_overview`, `payroll_month_overview` | SELECT | manager or admin; `security_invoker` |
| the other five views | SELECT | made for admins; `security_invoker`, so anyone else gets only what the tables show them |
| `product_categories`, `product_price_audit` | SELECT | admin |
| `customers` | POST, PATCH | admin (the office page, which saves by `customer_id` with `Prefer: resolution=merge-duplicates`, and the phone app's form); a changed `staff_number` goes in `audit_log`, a changed `customer_id` is refused |
| `faults` | POST, PATCH | supervisor; refused if `payment_id` isn't a payment of `sale_id`; a fault sent for approval adds its `approval_queues` row |

`customer_private_details`, `hire_purchase_witnesses` and `hire_purchase_form_photos` can't be
read or written directly by anyone, the service key included: only through the `office_` functions below.

Since `0010` nothing else can be written directly, not even by an admin. Prices,
payments, contracts, instalments and payroll change only through the functions below, which
check the change and keep the balances in step.

`payroll_month_overview` has one line per customer per month. Its `state` is `expected`, `review`,
`matched`, `part_paid`, `paid`, `nothing_due` or `missing`. `part_paid` means that money came off
the salary for that month and something is still due; `paid`, that nothing is due any more.
`review` comes first: a line waiting for a decision shows as `review` even when the month is
already `part_paid`, `paid` or `matched`, also when the line was imported before the month had a
row of its own or before its customer was known (it is then found by staff number).
`received_amount` is the money: a paid month can also
have been paid partly by hand, or waived. In `customer_purchase_summary`, a row recorded by hand
without a sale before `0012` is counted only until that month's monthly row has money, so the
same month is not counted twice; a row tied to a sale (a contract's old row, or an ordinary
sale's) is always counted.

Example:

```
GET /rest/v1/dashboard_sales_daily?select=day,revenue,gross_profit&order=day.desc
Authorization: Bearer <user access token>
apikey: <anon key>
```

Filters: `?column=eq.value`, `select=a,b`, `order=col.asc`, `limit=`, `offset=`.
Unfiltered `PATCH`/`DELETE` are refused by PostgREST (`21000`).

### RPCs (all `SECURITY DEFINER`, `search_path = ""`, admin-gated)

| Function | Signature | Effect |
| --- | --- | --- |
| `is_admin()` | `() → boolean` | `role='admin' AND is_active` |
| `is_supervisor()` | `() → boolean` | admin **and** `is_supervisor` |
| `is_manager()` | `() → boolean` | manager or admin, active |
| `admin_update_product_price` | `(text, bigint, text)` | Update price + write price audit |
| `admin_set_product_category` | `(text, text)` | Trim, upsert category |
| `admin_update_product_media` | `(text, text, text, text)` | description/image/thumbnail |
| `admin_reconcile_mobile_money_payment` | `(text, text, bigint)` | Reference + amount + expected; idempotent, refuses mismatch |
| `admin_set_hp_rate` | `(integer)` | Monthly hire-purchase rate in basis points; contracts that exist keep theirs |
| `admin_quote_hire_purchase` | `(text, bigint, bigint, integer, date) → jsonb` | Price, tax, interest, total, financed and the schedule; saves nothing |
| `admin_create_hire_purchase_contract` | `(uuid, uuid, text, bigint, text, bigint, text, text, integer, date, bigint) → uuid` | Contract, schedule, sale, deposit and stock together; refused if the total isn't the one the admin saw |
| `admin_record_hp_payment` | `(uuid, uuid, bigint, text, text, date) → jsonb` | Money that came in; pays the oldest installment first, in part if need be. Anything but cash needs its transaction number |
| `admin_reverse_hp_payment` | `(uuid, text, text) → jsonb` | Take back a payment or deposit that never came or was typed in wrongly; needs a reason. The payment stays as it was, and what it had paid is owed again. Refuses money that came off a salary: take back its payroll line |
| `admin_waive_hp_installment` | `(uuid, uuid, text)` | Let the customer off what is still unpaid of one installment; needs a reason |
| `hp_refresh_status` | `(uuid = null)` | Bring one contract's status, or everyone's, in line with the calendar |
| `admin_create_hire_purchase_contract` (7 arguments), `admin_pay_hire_purchase_installment` | the phone app's old two | Refuse since `0011`: they know no interest |
| `admin_preview_payroll_report` | `(text, jsonb) → jsonb` | What each line of the employer's report would be; saves nothing |
| `admin_import_payroll_report` | `(uuid, text, text, jsonb) → jsonb` | Save a month's report: exact lines match, the rest go to the review list. Moves no money |
| `admin_resolve_payroll_line` | `(uuid, boolean, text, uuid = null)` | Count a line for a customer, or set it aside; each decision needs its own reason. What it replaces comes back to the review list once it no longer counts. When a contract cannot take the money, a refusal names the customer and says what to do next |
| `admin_mark_payroll_paid` | `(uuid, uuid[], date, text, bigint) → jsonb` | Matched lines as money received, out of one bank transfer; refused if they are more than it has left, if its whole amount is not the one from before, or if the instalments cannot take the whole line (a contract whose balance and instalments disagree, or that has lost its sale). A refusal saves nothing. When the instalments cannot take the whole line, the message names the customer, says to check their contracts first, and to set the line aside until the contract is corrected |
| `admin_take_back_payroll_line` | `(uuid, uuid, uuid, text)` | A line was recorded as received by mistake: reverse every payment it made, with a reason. It names the receipt that the admin saw, and is refused if the money was recorded anew since. The payments stay as they were, what they had paid is owed again, that part of the bank transfer is free, and the line waits for a decision |
| `admin_correct_payroll_transfer` | `(uuid, text, bigint, bigint, text)` | The whole amount of a bank transfer was typed wrong: correct it from that amount to the right one, with a reason. Never below what is recorded, and refused if somebody corrected it meanwhile |
| `admin_discard_payroll_report` | `(uuid, text)` | Take back a wrong file, while none of its money is recorded |
| `office_note_payroll_line` | `(uuid, text)` | A note on a line that waits for a decision; manager or admin |
| `office_read_private_details` | `(uuid) → jsonb` | One customer's Ghana card, district or station and witnesses, in full, and who added a photo of the signed form; manager or admin; each call goes in the activity log |
| `office_save_private_details` | `(uuid, text, text)` | Save the Ghana card and the district or station; `null` leaves a field, an empty text removes it; manager or admin |
| `office_save_witness` | `(uuid, uuid, uuid, text, text, text, text, date)` | A witness, before or after the contract is made; manager or admin |
| `office_remove_witness` | `(uuid)` | Remove a witness saved on the wrong contract or by mistake, for good, with the photo of the form; manager or admin |
| `office_save_form_photo` | `(uuid, uuid, text)` | Request ID, witness, and the photo of the signed form: a JPEG of up to 500 KB as base64. The same request again changes nothing, and it is refused while there is a photo; manager or admin; logged |
| `office_open_form_photo` | `(uuid) → text` | That photo, as base64; manager or admin; each call goes in the activity log |
| `office_remove_form_photo` | `(uuid, uuid)` | Witness and photo: remove that one for good; manager or admin; logged |
| `office_private_details_masked` | `(uuid = null) → jsonb` | The same details masked, for lists; manager or admin |
| `office_hp_list` | `() → jsonb` | Every contract with the paper form's columns, district or station in full; manager or admin; each call goes in the activity log |
| `admin_create_shop_key` | `(uuid, text) → text` | Connect a shop's till server. The answer is its secret, shown this once: the database keeps only a hash. The same request again gives the same key a new secret, until a till has used it |
| `admin_cancel_shop_key` | `(uuid)` | Disconnect it, from the next call on |
| `admin_shop_keys` | `() → jsonb` | The shops that are or were connected and when they last called, without the secrets |
| `process_approval_queues` | `(uuid)` | Process the caller's queue only |

```json
// POST /rest/v1/rpc/admin_reconcile_mobile_money_payment
{ "p_provider_ref": "MOMO-123", "p_payment_id": "pay-uuid", "p_amount": 10050 }
// 200 → { "matched": true, "reconciled_at": "…" }
// mismatch → error, row unchanged
```

Functions that make a contract, import a report, or record, reverse or correct money take a request ID made
by the page (`p_request_id`, a UUID). Sending the same request again changes nothing and gives the
first answer; the same ID with other figures is refused. One exception: an import that had nothing
new isn't remembered. Sent again after a newer report of that month, its lines go to the review list
as changes. No money moves.

```json
// POST /rest/v1/rpc/admin_quote_hire_purchase   (rate 2.5% a month, a GHS 3,000.00 TV)
{ "p_product_id": "tv", "p_quantity": 1, "p_deposit": 0, "p_months": 12, "p_start_date": "2026-12-29" }
// 200 → { "price": 300000, "tax": 0, "interest": 90000, "total": 390000, "financed": 390000,
//         "schedule": [{ "installment_no": 1, "due_date": "2027-01-29", "amount": 32500 }, …], … }
```

```json
// POST /rest/v1/rpc/admin_import_payroll_report   (amounts in pesewas)
{ "p_request_id": "…", "p_month": "2027-01", "p_file_name": "january.csv",
  "p_lines": [{ "staff_number": "00123", "full_name": "ESI ADDO", "amount": 32500 }] }
// 200 → { "already": 0, "matched": 1, "matched_amount": 32500, "review": 0, "report_id": "…" }
// the same request again → the same answer
// the same report in a new request → { "already": 1, "matched": 0, "matched_amount": 0, "review": 0, "report_id": null }
```

### What a till server calls (`0014`)

With the public key and the shop's secret, and no sign-in. A wrong or cancelled secret is a `401`.

| Function | Signature | Effect |
| --- | --- | --- |
| `till_push` | `(text, jsonb) → jsonb` | Save up to 200 records from the tills, in the order they happened. Each gets its own answer, so a bad one doesn't stop the rest |
| `till_pull` | `(text, timestamptz, text = null) → jsonb` | Stock that the office changed since then, and the copy of prices, hire purchase, payroll and customers for the tills. Private details are masked. Only the list of contracts has the telephone and the district or station, like the paper form: a till shows that list to managers and admins only |

```json
// POST /rest/v1/rpc/till_push
{ "p_secret": "shop_…",
  "p_events": [{ "eventId": "…", "deviceId": "…", "seq": 12, "eventType": "sale.created",
                 "aggregateId": "…", "payload": { … }, "createdAt": "2026-12-29T09:15:00.000Z" }] }
// 200 → { "at": "…", "results": [{ "eventId": "…", "status": "applied", "serverTotal": 10050, … }] }
```

| `status` | Meaning | What the till does |
| --- | --- | --- |
| `applied` | saved | done |
| `duplicate` | it was saved before; nothing changed | done |
| `waiting` | something it belongs to isn't there yet, `reason` says what | sends it again |
| `refused` | it can't be saved like this, `reason` says why | shows it to the manager |

The server works out every sale again. If its total differs, the sale is saved as the till
made it and marked for review. So is a sale that brought in more money than it cost, or from
which more came back than was sold.

A price can be changed on the till and in the office. The office's change counts until the till
has it, and no clock decides. The copy lists, for every item the office ever changed, the price
that counts and the office's last change (`changeId`). The till takes both over, and names that
change as `price_after` when it sends the product. If the office has changed the price again
since, the office's price stays.

Validation summary: amounts are positive bigints; references are matched exactly;
fault denials require `denial_reason`; fault transitions are guarded by trigger;
category strings are trimmed and non-empty; product ids must exist.

## 3. Auth API

- `POST /auth/v1/token?grant_type=password` — admin login.
- `POST /auth/v1/admin/users` / `DELETE /auth/v1/admin/users/{id}` — service role
  only (E2E seeding and cleanup).
- `POST /auth/v1/logout`, `POST /auth/v1/token?grant_type=refresh_token`.
- JWTs carry the subject; `auth.uid()` reads `request.jwt.claim.sub`.

## 4. Rate limiting, pagination

- Device API: **no rate limiting or body-size cap yet** (documented gap).
- PostgREST: platform defaults; admin app pages with `limit`/`offset`.
- `/sync/pull` is cursor-paginated; `/reports/*` is bounded by date range.

## 5. Webhooks

`POST /payments/mobile-money/webhook`. Requirements: HMAC over the **exact raw
body**, constant-time comparison, no device token, `503` when unconfigured,
`401` on mismatch, idempotent on replay. Payment initiation and provider
callbacks remain a separate milestone for live credentials.

## 6. File uploads

None. Product images are URLs (`image_url`, `thumbnail_url`), stored as text; the
app renders them remotely. There is no upload endpoint or storage bucket.

## 7. Errors

Device API: `{ "error": "message", "eventId": "optional" }` with 400/401/403/404/
409/422/500/503 as listed per endpoint. Supabase: `{code, message, details, hint}`
with Postgres SQLSTATE codes (`42501` permission denied, `21000` unfiltered
update, `23514` check violation, `P0001` raised transition error).
