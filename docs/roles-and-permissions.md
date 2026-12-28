# Roles and permissions

Three roles: `cashier`, `manager`, `admin`. Capabilities are declared once in
`src/domain/permissions.ts` and enforced in the domain layer, not in the UI — a
missed screen cannot grant a permission the domain refuses.

## Capability matrix

| Capability | Cashier | Manager | Admin |
| --- | :---: | :---: | :---: |
| `sale.create` | yes | yes | yes |
| `sale.discount` (within limit) | yes | yes | yes |
| `sale.discount.any` (no limit) | — | yes | yes |
| `price.override` (also: products on or off, and what goods cost) | — | yes | yes |
| `sale.void` | — | yes | yes |
| `sale.refund` | — | yes | yes |
| `stock.adjust` (small) | — | yes | yes |
| `stock.adjust.large` | — | — | yes |
| `stock.disburse` | — | yes | yes |
| `grn.receive` | yes | yes | yes |
| `supplier.manage` (the till's Suppliers page) | — | yes | yes |
| `shift.open` / `shift.close` | yes | yes | yes |
| `shift.approve` (variance) | — | yes | yes |
| `payment.reconcile` (confirming MoMo or marking it not received; cashiers see the list read-only) | — | yes | yes |
| `report.view` | yes | yes | yes |
| `report.sales` (till sales report) | — | yes | yes |
| `activity.view` (the till's Activity log page) | — | yes | yes |
| `user.manage` (add staff, turn them off or on, new PINs), `device.register` | — | register | yes |
| `settings.discount` (cashier discount limit) | — | yes | yes |

## Thresholds

| Rule | Value | Behaviour |
| --- | --- | --- |
| Cashier discount needing approval | above the till's discount limit: a setting, default 5% (`CASHIER_MAX_DISCOUNT_BP`), pending owner confirmation; compared in exact pesewas | `checkDiscount` returns `needsApproval`; the till asks for a manager PIN and logs the approval. Managers/admins change the limit ("Discount limit"); each change is logged as `setting.changed` |
| MoMo confirmed | any unconfirmed MoMo taken at the till | A manager or admin session (`payment.reconcile`) plus a manager PIN and a reason; logged as `payment.confirmed` with seller, approver and reason |
| MoMo marked not received | any unconfirmed MoMo taken at the till | The same: manager/admin session, manager PIN and reason; logged as `payment.failed`; the sale then counts as outstanding |
| Card, bank or MoMo reference | once per method (and MoMo network) in the till database | A second payment with the same reference is refused, also by a unique index (migration 0003) |
| Approval at use time | every approval | The approver's current role and active flag are re-checked when the approval is used; a demoted or deactivated approver's approval no longer counts |
| Cashier price change | any change | Needs a manager PIN and a reason; logged with old and new price |
| Large stock adjustment | above 10 units (`LARGE_ADJUSTMENT_QTY`) | Requires `stock.adjust.large` or an approval |
| Selling | every sale | Needs an open shift on that till, so that its cash is in a cash-up. Without one the till server answers `no_shift` and saves nothing |
| Tax rate | at most 100% (`MAX_TAX_RATE_BP`) | A product from before this limit keeps its rate until somebody changes it |
| Cash variance needing approval | above GHS 5.00 (`VARIANCE_APPROVAL_THRESHOLD`) | Shift cannot close without an approver |

## Why approvals are persisted, not booleans

`checkDiscount` returns *"allowed but needs approval"* rather than throwing, so
the UI can prompt for a manager PIN instead of dead-ending the cashier. The
approval itself is a row in `approvals` recording requester, approver, action and
reason. `assertApproval` re-checks that the approval exists, matches the action,
and belongs to the same device — a boolean passed from the client would not.

The approver's *role* is re-validated at use time from the database, so demoting
a user revokes their ability to sign off immediately.

## Notes on the current state

- A cashier PIN is bound to a device at enrolment (`users.device_id`). Presenting
  a valid PIN on another till returns `device-mismatch` without revealing whether
  the PIN was correct.
- Lockout: 5 failed attempts (`MAX_FAILED_ATTEMPTS`) locks the account for 15
  minutes (`LOCKOUT_MS`). A successful PIN clears the counter.
- An admin turns off somebody who leaves (Staff & PINs). They are logged out with their
  next request, on every till, and their PIN stops working for logins and approvals.
  Nobody can turn themselves off, so an admin is always left. A new PIN ends the logins
  made with the old one and lifts a lockout. Each change is in the audit log
  (`user.turned_off`, `user.turned_on`, `user.pin_changed`), never with the PIN.
- This is only about the tills. The office pages and the phone app have accounts of their
  own in Supabase, which have to be closed there (`AUTHENTICATION.md` §10).
- `mfa_enabled` is stored on the user and set for admins in fixtures, but no MFA
  challenge flow is implemented yet — see the roadmap.
