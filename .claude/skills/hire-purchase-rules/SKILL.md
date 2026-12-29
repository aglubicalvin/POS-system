---
name: hire-purchase-rules
description: Money and data rules for hire purchase, payroll deductions and customers in the POS (interest, schedules, rounding, reversals, statuses, who may do what, private details, the shop's paper forms). Load before designing, coding, testing or reviewing anything that touches hire purchase, payroll deductions, customers or instalments.
user-invocable: false
---

# Hire purchase and payroll deductions: the rules

The owner decided these on 22 and 23 December 2026. They are built in the migrations
`0011_hire_purchase_rules`, `0012_payroll_deductions`, `0013_private_details` and
`0015_payroll_take_back`. If a task needs a rule that isn't here, ask the owner: never invent one.

## Money

- All amounts are integer pesewas (`bigint` in SQL, `Minor` in TypeScript). Never floats.
- The figures of a contract are worked out **in SQL only**. A page shows them and sends back
  the total it showed, and the database refuses if that is no longer right.
- Everywhere else money goes through `src/domain/money.ts`. Rounding is half away from zero.

## A contract

1. `price = unit price × quantity`; `tax = price × tax_rate_bp / 10000`, on the price only.
2. `interest = price × monthly rate × months`, rounded once. No tax on the interest.
3. `total = price + tax + interest`; `financed = total − deposit`; `deposit ≤ total`.
4. The rate is in basis points. An admin sets it (`admin_set_hp_rate`), and each contract keeps
   the rate it was made with.
5. Instalments are due monthly from `start_date + 1 month`. All are `financed ÷ months`, rounded
   down, except the last, which takes what remains: the schedule always adds up to `financed`.
6. Example: GHS 3,000.00, 12 months, 2.5% a month: interest 900.00, total 3,900.00, 12 × 325.00.
   With 20% tax and a deposit of 500.00: financed 4,000.00, 11 × 333.33 and then 333.37.

## Money that comes in

- **Only money that was received counts.** A payment pays the oldest instalment first, also in part.
  Payroll money pays its own month first, then older months, then the next ones.
- MoMo, card and bank transfers need a transaction number, once per method. Only an employer's
  transfer can be on several payments, together never for more than it brought in.
- **Waiving** lowers what is owed. It is never counted as received. Admin only, with a reason.
- **Reversing** (`admin_reverse_hp_payment`): the payment stays as it was written and counts nowhere
  any more. What it had paid is owed again, and its number can be used again. Once per payment,
  admin only, with a reason. Whatever adds up `payments` has to leave out those in
  `hire_purchase_reversals`.
- Every function that saves money takes a request ID: the same request twice changes nothing.

## Late payment

The oldest instalment that isn't fully paid or waived decides, on the shop's date
(`public.shop_today()`): a warning one month after its due date, `defaulted` two months after it
(31 January: 28 February, 31 March). A defaulted contract still takes payments and becomes active
again once it is less than two months late.

## Payroll deductions

- One `payroll_deductions` row per customer and month, made from the schedule.
- The employer's monthly report is matched by staff number. The same report twice changes nothing.
- It counts as received only when an admin marks the line as paid, with the bank's transaction
  number and the whole amount of the transfer. One transfer never counts for more than it brought in.
- A line that matches nobody, or whose amount differs, waits for a decision. **Never adjust it
  automatically.** What came in is recorded, and the rest stays on that month.
- **Part paid**: some payroll money came in and something is still due. **Paid**: nothing is due.
- Payroll money is never reversed one payment at a time: an admin takes back the whole line
  (`admin_take_back_payroll_line`).

## Who may do what

| | Cashier | Manager | Admin |
| --- | :---: | :---: | :---: |
| Sees contracts, balances and payroll months | — | yes | yes |
| Makes contracts, records, waives or reverses money, imports and marks payroll | — | — | yes |
| Writes a note on a payroll line | — | yes | yes |
| Opens private details in full (office pages only) | — | yes | yes |
| Types in a customer, a Ghana card or a witness at the till | with a manager's PIN | yes | yes |
| Adds a customer's name and telephone, nothing else, at Sell (Calvin's decision of 29 December 2026; the shop owner still has to confirm it) | yes | yes | yes |

- The database decides this (`is_admin()`, `is_manager()`, row level security), not the page. The
  till's Hire purchase and Payroll deductions tabs only read a copy.
- **Private details** are the Ghana card, district or station, and the witness. No role can open
  their tables. Lists show them masked, on the till to everybody. One exception: the hire
  purchase list shows the district or station, a column of the paper form.
- Every change, and every view of private details, goes in the activity log with who and when,
  never with the value.

## Statuses (CHECK constraints: don't add values without a migration)

| Table | Statuses |
| --- | --- |
| `hire_purchase_contracts` | `active`, `completed`, `defaulted`, `cancelled` |
| `hire_purchase_payments` (instalments) | `pending`, `paid`, `overdue`, `waived` |
| `payroll_deductions` | `pending`, `processed`, `part_paid`, `paid`, `cancelled` |
| `payroll_report_lines.state` | `review`, `matched`, `paid`, `set_aside` |

## The shop's paper forms (STAN Prestige Plus)

- **Goods Received Form** columns: name of staff, staff no., district/station, telephone,
  item, brand, qty, unit price, interest, total amount, duration. Lists keep them in this order.
- **Witness**: name, phone, Ghana card number, digital address or house number, signature. The
  signed paper stays in the file; the system knows when it was signed and who checked it.

## Not decided or not built yet

- A form for the paper agreements that already run (January).
- How long private details, phone numbers and the activity log are kept
  (`docs/production-readiness.md` §4.4 and §4.5).
