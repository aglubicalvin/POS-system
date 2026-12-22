---
name: hire-purchase-rules
description: Money and data rules for hire purchase, payroll deductions and customers in the POS (schedules, rounding, statuses, who may do what, the shop's paper forms). Load before designing, coding, testing or reviewing anything that touches hire purchase, payroll deductions, customers or instalments.
user-invocable: false
---

# Hire purchase and payroll deductions: the rules

These rules come from what already exists: `supabase/migrations/0005_customers_payroll_hirepurchase.sql`,
`supabase/migrations/0006_phase43_workflows.sql` (`admin_create_hire_purchase_contract`,
`admin_pay_hire_purchase_installment`), `src/domain/money.ts`, the Phase 4.3 brief in
`phase-4-3-customer-payroll-hirepurchase-pos-enhancements/README.md`, and the shop's
paper forms. Where something is not decided, it is listed under **Open decisions**:
never invent an answer to one. Ask the owner.

## Money

- All amounts are integer pesewas (`bigint` in SQL, `Minor` in TypeScript). Never floats.
- Money maths in the till goes through `src/domain/money.ts`. Don't write a second version.
- Rounding is half away from zero (`roundHalfAwayFromZero`). The SQL equivalent for the
  non-negative amounts used here is `floor(x + 0.5)`. Tax is in basis points (`tax_rate_bp`).

## A contract (as `admin_create_hire_purchase_contract` does it today)

1. `subtotal = retail_price × quantity`, with an overflow check.
2. `tax = round(subtotal × tax_rate_bp / 10000)`; `total = subtotal + tax`.
3. `deposit ≤ total`, else refuse. `financed = total − deposit`.
4. `base_instalment = financed ÷ duration_months` (integer division, rounds down).
5. Instalments are due monthly from `start_date + 1 month`. Every instalment is the base
   amount except the **last, which takes whatever remains**, so the schedule always adds
   up exactly to `financed`. Test that sum for awkward numbers (financed not divisible
   by the months, 1 month, deposit = total, deposit = 0).
6. A deposit is recorded as a confirmed cash payment with idempotency key
   `hp-deposit:<contract_id>`.
7. The financed balance is recorded as one `payroll_deductions` row
   (`deduction_month` = start month, status `pending`).
8. `financed = 0` makes the contract `completed` at once.

## Paying an instalment (`admin_pay_hire_purchase_installment`)

- Admins only. Paying one that is already `paid` does nothing (safe to retry).
- Only `pending` or `overdue` instalments are payable, on an `active` contract.
- An instalment can never exceed the contract's `remaining_balance`.
- The contract's balance drops by the amount; at zero it becomes `completed`.

## Statuses (CHECK constraints: don't add values without a migration)

| Table | Statuses |
| --- | --- |
| `hire_purchase_contracts` | `active`, `completed`, `defaulted`, `cancelled` |
| `hire_purchase_payments` | `pending`, `paid`, `overdue`, `waived` |
| `payroll_deductions` | `pending`, `processed`, `paid`, `cancelled` |
| `sales.payment_channel`, `customers.payment_method_preference` | `cash`, `ghana_card`, `payroll_deduction`, `momo` |

The admin view shows `overdue` when `end_date` has passed on an `active` contract.

## Safety rules that always apply

- **Money not received is never counted as received.** A payroll deduction counts as money
  in only when it is `paid`, never at `pending` or `processed`. The same holds for MoMo.
- **No double counting.** Importing or recording the same month's payroll file twice must
  change nothing the second time (use idempotency keys or unique constraints, and test it).
- **Every change to a contract, instalment or deduction is in the activity log**: who, when,
  what, and the approver.
- **Authorization lives in SQL** (`public.is_admin()`, RLS), not only in the UI. The till
  still refuses hire purchase today and tells cashiers to use the paper forms; keep that
  until the owner approves the till flow.
- **Customers are identified by `staff_number`** (unique) for payroll deduction.

## The shop's paper forms (STAN Prestige Plus)

- **Goods Received Form** columns: name of staff, staff no., district/station, telephone,
  item, brand, qty, unit price, interest, total amount, duration.
- Customer details also need the **Ghana card number**.
- **Witness**: name, phone, Ghana card number, digital address/house number, signature.

## Open decisions (ask the owner, never guess)

1. **Interest.** The paper form has an "interest" column, but the schema has no interest
   field: today `total` is price plus tax only. How is interest set (flat amount, percentage,
   per month?) and how is it rounded?
2. **Payroll deductions over time.** Today one `payroll_deductions` row holds the whole
   financed balance. Should there be one row per month per customer, matched to the
   employer's monthly payroll report?
3. **Customer and witness fields.** Ghana card number, district/station and the witness
   details are on the paper forms but not in `customers`. Where are they stored, and who
   may see them (personal data)?
4. **Defaulted.** What makes a contract `defaulted`, and who may waive an instalment?
5. **Till or admin app.** Which parts are done at the till (cashier) and which only in the
   admin app (admin)? Today all creation and payment is admin-only.
