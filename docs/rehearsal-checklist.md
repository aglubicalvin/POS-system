# Rehearsal on 28 December, rollout on 29 and 30 December

The rehearsal is a whole trading day in the shop, on the shop's own PCs, with made-up
customers. It runs against the **staging** project, never against production. Work through
the lists in order and tick what you saw yourself. If something doesn't go as written, note
the time, the till and what the screen said, and go on.

**No real sale goes into these tills on the 28th**, because the rehearsal's data is taken off
them afterwards. Either the shop is closed that day, or it sells to real customers the way it
does now, on paper.

How to install is in [`install-windows.md`](install-windows.md), how Supabase is set up in
`SETUP.md` §6 and §7. This page says what to try and what must come out.

## Who does what

| Person | Does |
| --- | --- |
| Admin (the owner) | installs, connects the shop, sets the interest rate, records hire purchase and payroll money |
| Manager | approves with a PIN, reads the till's hire purchase and payroll tabs, watches the sync |
| Cashier | sells, takes back, enters customers, closes the till |
| One more person | keeps the list, the clock and the calculator |

## 1. Before the day (by Sunday 27 December)

- [ ] Staging has every migration, and the check in `SETUP.md` §6 returns **no rows**.
- [ ] Nothing in staging comes from another till database, such as a trial. The office keeps **one**
      product list and refuses a code that it has from another database. In staging's SQL Editor this
      must say 0. If it doesn't, see "When the office refuses a product code" in
      [`install-windows.md`](install-windows.md):

```sql
select count(*) as products from public.products where sku not like '%-OLD-%';
```

- [ ] In Supabase, under Authentication, **new sign-ups are off**. There is one admin account
      and one manager account, each with its row in `profiles`.
- [ ] It is decided how real customers are served on the 28th, and who writes down what is
      really sold. Those pieces come off the opening stock on the 29th.
- [ ] The products file and the opening stock file are filled in
      ([`import/README.md`](import/README.md)), and somebody else has checked ten prices. Two
      products are for the hire purchase part: a TV at GHS 3,000.00 **without VAT**, at least four
      pieces, and a second product at GHS 3,000.00 with 20% VAT. If one of them is made up, note
      it here, because it must not get into the real shop: ______________________
- [ ] The made-up payroll report for December is ready as a CSV file with exactly these lines:

```csv
staff number,name,amount
REH-3,Kofi Rehearsal,325.00
REH-4,Esi Rehearsal,200.00
REH-5,Yaw Rehearsal,400.00
REH-9,Nobody Rehearsal,150.00
```

- [ ] The server PC has Node.js 24, a second disk or a USB drive for the backups, and never
      sleeps. Every PC's network is set to **Private**.
- [ ] Every receipt printer has paper and a fixed address ([`printing.md`](printing.md)).
- [ ] If the phone app is used: it shows the project that `admin-mobile/.env` names when it is started
      or built (`SETUP.md` §5). On the 28th that is staging, from the 29th on production, each with
      its `sb_publishable_…` key. Nothing in this list depends on the phone app.
- [ ] A spare PC with Node.js 24 and the till's code is there, to try a restore on.
- [ ] A phone with mobile data is at hand, for when the shop's internet is cut on purpose.

## 2. Setting up (08:00, about an hour)

| # | Step | What must come out |
| --- | --- | --- |
| 1 | Install the till on the server PC (`install-windows.md`, steps 1 to 4), with the shop's brand pack | it prints the address for the other tills; the shop's own logo and name are on the screen |
| 2 | Make the full-screen till window on every PC (step 5) and pair the other tills | each till has its own name, and asks who is logging in |
| 3 | Restart **every** PC | the till opens by itself, full screen, still paired. Nobody had to log in to Windows on the server PC for the others to work |
| 4 | Import the products, then the opening stock | ten prices, their VAT and their stock are right on the till |
| 5 | Only now connect the shop to **staging** (step 6 of the guide) | the server's log says where the records go; the menu says "Last synced" with a time; Sync shows nothing refused |
| 6 | Make one cashier and one manager under Staff & PINs | both can log in on every till |
| 7 | In the office pages, set the interest rate to **2.5** percent a month | "New contracts now pay 2.5% a month." |

- [ ] All seven steps came out as written.

## 3. The shop's day (09:00 to 13:00)

Nothing leaves the shop. Put what is "sold" on a table at the back, the contracts' TVs too, so
that the shelf can be counted at closing. It goes back afterwards.

### Selling, on every till

- [ ] Before the shift is opened, a sale is refused, and the till says to open the shift. Nothing is saved, and the cart stays.
- [ ] Open the shift with the cash that is in the drawer. The same sale now goes through.
- [ ] A cash sale with change. The receipt prints, with the shop's name, the VAT and the change.
- [ ] A MoMo sale, a card sale and a bank transfer sale, each with its reference. The same reference a second time is refused.
- [ ] Under Products, the manager stops selling one product: it is gone from the Sell page. "Sell again" brings it back.
- [ ] Under Staff & PINs, the admin turns one cashier off: they are logged out with the next thing they do, and can't log in. After "Turn on" they can. A new PIN works at once, and the old one no longer does.
- [ ] A discount above the cashier's limit asks for a manager's PIN.
- [ ] A refund of one item. The stock goes up again.
- [ ] Three tills sell the last piece of one product at the same moment: one sale goes through.
- [ ] A cashier sees no Hire purchase and no Payroll deductions tab.

### Hire purchase (admin, in the office pages on the server PC)

Enter five customers under Customers, with the staff numbers REH-1 to REH-5 and made-up names.
Every contract starts on **28 November 2026**, so its first instalment is due on 28 December. A
contract can't start more than 31 days ago.

REH-1 gets contract A and REH-2 contract B. Compare every figure with this table. REH-3, REH-4
and REH-5 each get the same as contract A, for the payroll part.

| | Contract A | Contract B |
| --- | --- | --- |
| Item | the TV without VAT | the second product, with 20% VAT |
| Months, rate | 12, 2.5% | 12, 2.5% |
| Deposit | none | 500.00, cash |
| Price | 3,000.00 | 3,000.00 |
| Tax | 0.00 | 600.00 |
| Interest | 900.00 | 900.00 |
| Total | 3,900.00 | 4,500.00 |
| Financed | 3,900.00 | 4,000.00 |
| Instalments | 12 × 325.00 | 11 × 333.33, then 333.37 |

- [ ] Both contracts show exactly these figures, before and after saving.
- [ ] Record GHS 100.00 in cash on contract A. Instalment 1 is part paid: 225.00 is still owed.
- [ ] Record GHS 225.00 as mobile money **without** a transaction number: refused. With one: instalment 1 is paid. The same number again: refused.
- [ ] Reverse the cash payment, with a reason. Instalment 1 owes 100.00 again, because the mobile money still counts. The cash payment stays in the list, marked as reversed.
- [ ] Set the interest rate to 3 percent. No contract changes. Set it back to 2.5.
- [ ] Waive instalment 12 of contract A, with a reason. The balance goes from 3,675.00 to 3,350.00. What was received stays 225.00.
- [ ] Late payment, with the help of the SQL below. Run once, contract B shows "Warning: a month late". Run a second time, it shows "Defaulted: two months late". The till's Hire purchase tab says the same after its next sync.
- [ ] The manager signs in to the office pages: contracts can be read, but there is no button to make one or to record money.

No contract can be old enough to be late yet, so staging gets some help. In **staging's** SQL
Editor, this makes contract B one month older each time it runs:

```sql
-- STAGING ONLY
update public.hire_purchase_payments p
   set due_date = (p.due_date - interval '1 month')::date
  from public.hire_purchase_contracts c join public.customers k using (customer_id)
 where p.contract_id = c.contract_id and k.staff_number = 'REH-2';
```

### Payroll deductions (admin, in the office pages)

Import the report from part 1 for **December 2026**, once the five contracts are made. The bank
transfer that came with it has the number BANK-1 and is GHS 1,075.00 in all.

- [ ] The preview says that REH-3 matches. REH-4 and REH-5 need a decision, because 325.00 is due, and so does REH-9, because no customer has this number.
- [ ] Import the **same file again**: nothing changes.
- [ ] Record the line of REH-3, with BANK-1 and the whole transfer of 1,075.00. December is **paid**.
- [ ] Count the line of REH-4, with a reason, and record it with the same transfer. December is **part paid**: 125.00 is still due.
- [ ] Count the line of REH-5, with a reason, and record it with the same transfer. December is paid, and the extra 75.00 is on January's instalment.
- [ ] Set aside the line of REH-9, with a reason. Its 150.00 count nowhere.
- [ ] Take back the line of REH-3, with a reason. December is open again, the line needs a decision again, and its 325.00 of the transfer can be used again.
- [ ] Nothing that is not recorded counts as received anywhere.

### Customers and their private details

- [ ] A cashier enters a customer with a Ghana card number and a witness. The till asks for a manager's PIN first.
- [ ] Afterwards the till shows the numbers masked, for the manager too.
- [ ] The manager opens the full details in the office pages. The activity log has a line for it, with the name and the time.
- [ ] If the office pages have it: the manager adds a photo of a signed form, opens it and removes it again. The activity log has a line for each.

No page shows the office's activity log yet. This does, in the project's SQL Editor (it only
reads). Nobody's card number, address or telephone may be in it:

```sql
select a.occurred_at, coalesce(p.full_name, u.full_name, a.actor_id, 'the system') as who, a.action, a.details
from public.audit_log a
left join public.profiles p on p.id::text = a.actor_id left join public.users u on u.user_id = a.actor_id
order by a.occurred_at desc, a.seq desc limit 30;
```

### The till's own tabs (manager)

- [ ] Hire purchase shows the five contracts with the columns of the paper form, the balance, the next due date and the warnings.
- [ ] Payroll deductions shows December. Neither tab has a button that changes anything.

## 4. Breaking it on purpose (14:00 to 15:30)

| # | Do this | What must come out |
| --- | --- | --- |
| 1 | Pull the internet cable, then sell five items on two tills | selling goes on as usual; the menu says when it last synced, and that line stands out after an hour |
| 2 | Put the cable back | within five minutes the time is new, and the office has all five sales, each **once** |
| 3 | Pull the plug of the server PC in the middle of a sale, then start it again | the tills are back within a few minutes; the sale is whole or not there, never half |
| 4 | Switch a receipt printer off and sell | the sale is saved, the till says that the receipt didn't print, and "Retry print" works later |
| 5 | End `node.exe` in the Task Manager of the server PC | the till is back within about 10 seconds |
| 6 | Unplug the backup drive and press "Back up now" | Backups shows the failure; with the drive back it works again |
| 7 | Type a wrong PIN five times | that user is locked for 15 minutes, the others aren't |
| 8 | Restore the backup from step 6 on the spare PC (`install-windows.md`, "Disaster recovery"), and start the till there with `npm run till` | the products and this morning's sales are there |

- [ ] All eight came out as written.

## 5. Closing time: the figures must agree (16:00)

- [ ] Every till is cashed up. Counted cash and expected cash agree, or the difference is explained.
- [ ] The till's sales report for the day and the Z-reports together show the **same sales and the same refunds**.
- [ ] The office has the same refunds for the day. Its revenue is higher by the **hire purchase contracts made that day, at price and tax**, because the office makes those and no till does. For the five contracts that is GHS 15,600.00 (four times 3,000.00, and 3,600.00). Nothing else may differ. The query below shows the office's figures, and so does the dashboard in the phone app.
- [ ] Sync shows nothing that waits, and nothing that was refused.
- [ ] Hire purchase cash lies in its own envelope. **It is not part of the till's cash-up:** the office records it, the drawer doesn't know it. The office pages have no total of a day's cash, so write each payment on the envelope as it comes in: customer and amount. In the rehearsal it holds GHS 500.00, the deposit of contract B. The 100.00 that was reversed comes out again.
- [ ] The shelf's stock of three products is counted by hand and agrees with the till.

The office's figures, in the SQL Editor of the project that the shop is connected to (it only reads):

```sql
select day::date, sales_count, round(revenue / 100.0, 2) as revenue, round(refunds_total / 100.0, 2) as refunds
from public.dashboard_sales_daily order by day desc limit 3;
```

## 6. The decision (17:00)

Go on 29 December only if each of these is true. Anything else can be fixed later.

- [ ] Every till sells, prints and survives a restart.
- [ ] The figures of contracts A and B are right to the pesewa, and the same report twice changed nothing.
- [ ] No sale was lost or doubled when the internet was cut.
- [ ] A cashier saw no hire purchase money and no private details.
- [ ] A backup was restored on another PC.

If only the sync fails, the shop can still open: the tills sell without it, and their records
wait on the server PC until it is mended. But the office gets its products from the tills. Until
they have arrived there once, no hire purchase contract can be made, and new ones go on paper
(see "To go back", step 4).

## 7. From rehearsal to rollout (29 December, before opening)

Keep to this order: the office pages always show the project that the server PC belongs to.

### First, while the server PC still belongs to staging

- [ ] In the office pages under Settings, **disconnect the rehearsal's shop**. Later the same page shows production, and there the button would stop the real shop.

### Production, once

- [ ] A paid Supabase plan, with daily backups. The free one has none, and pauses after a quiet week.
- [ ] One named person is in charge of the release, and has approved production.
- [ ] It is decided how long phone numbers, Ghana card numbers and the activity log are kept
      (`production-readiness.md` §4.4 and §4.5), and whether the shop is registered with the
      Data Protection Commission.
- [ ] The accountant has confirmed that the interest carries no VAT.
- [ ] Every migration is applied, the check in `SETUP.md` §6 returns no rows, and new sign-ups are off.
- [ ] Only the new kind of API keys (`sb_publishable_…`) is in use.
- [ ] The admin's and the manager's accounts are made, each with its row in `profiles`.
- [ ] If the phone app is used, it is started or built again **for production**. Otherwise it would go
      on showing the rehearsal.

### An empty till

The rehearsal's sales must not get into the shop's books. On the server PC, in an
administrator PowerShell:

```powershell
Stop-Service BusinessStoreTill
New-Item -ItemType Directory C:\ProgramData\BusinessStore\rehearsal
Move-Item C:\ProgramData\BusinessStore\data, C:\ProgramData\BusinessStore\till.config.json C:\ProgramData\BusinessStore\rehearsal
```

Move the rehearsal's files out of the backup folder too, so that nobody restores one by
mistake. Then run the installer again: it finds no settings and asks the set-up questions
once more. The new settings know no printers and no brand pack, so bring those over:

```powershell
$dir = 'C:\ProgramData\BusinessStore'
$old = Get-Content "$dir\rehearsal\till.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
$new = Get-Content "$dir\till.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
foreach ($name in 'printers', 'brand') { if ($old.$name) { $new | Add-Member $name $old.$name -Force } }
[IO.File]::WriteAllText("$dir\till.config.json", ($new | ConvertTo-Json -Depth 9))
Restart-Service BusinessStoreTill
```

- [ ] The till is empty: no sales, no staff but the first admin. The shop's logo is on the screen.
- [ ] The spare PC from the restore has no `C:\ProgramData\BusinessStore` any more. If it ever has to take over, it would go on with the rehearsal's settings.
- [ ] The other tills are paired again, **under the same names as before**: the printers are kept by name. The old pairing belonged to the rehearsal.
- [ ] The rehearsal's made-up products (part 1) are out of **both** files. Under Products a product can only be turned off later, not taken away.
- [ ] The opening stock file is right as of this morning: what was really sold since the count, also on paper on the 28th, is taken off. A product with none left has no line there, because the import takes only 1 or more.
- [ ] The real products, opening stock, staff and PINs are in, and ten prices, their VAT and their stock are right. No PIN from the rehearsal is used again. **Until here, and only until here, you can start again from an empty till.**
- [ ] The query from part 1 that counts products says **0** in production's SQL Editor too.
- [ ] The shop is connected to **production** (`install-windows.md`, step 6), with a shop key of its own, and Sync shows nothing refused. From now on this till database and production belong together. Put a mistake right on the till: the office would refuse the same product codes from a new, empty one.
- [ ] The real interest rate is set in the office pages, which now show production. Without it no contract can be made.
- [ ] On **every** till: open the shift, then one sale of a cheap item, its receipt, and a refund of it. All of them reach the office.

### The first two days

- [ ] At noon and at closing, the manager looks at "Last synced" and at what was refused.
- [ ] At closing, the figures are compared as in part 5.
- [ ] The newest backup is copied to a drive that leaves the shop.
- [ ] The paper forms are still filled in and signed. The paper is the proof if anything is unclear.

**To go back:** the tills need nothing from the internet. If the office pages or the sync cause
trouble, the shop sells on without them, and hire purchase goes on paper for the day:

1. On the server PC, in an administrator PowerShell, take `sync` out of the settings. This keeps
   a copy first, because the settings hold the **only copy of the shop key**:

   ```powershell
   $dir = 'C:\ProgramData\BusinessStore'
   $now = Get-Content "$dir\till.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
   if ($now.sync) {
     Copy-Item "$dir\till.config.json" "$dir\till.config.with-sync.json"
     $now.PSObject.Properties.Remove('sync')
     [IO.File]::WriteAllText("$dir\till.config.json", ($now | ConvertTo-Json -Depth 9))
     Restart-Service BusinessStoreTill
   }
   ```

2. Sell on. What the tills would have sent waits on the server PC.
3. When it is mended, put the same `sync` back. Then everything that waited is sent:

   ```powershell
   $dir = 'C:\ProgramData\BusinessStore'
   $now = Get-Content "$dir\till.config.json" -Raw -Encoding UTF8 | ConvertFrom-Json
   $kept = Get-Content "$dir\till.config.with-sync.json" -Raw -Encoding UTF8 | ConvertFrom-Json
   if ($kept.sync) {
     $now | Add-Member sync $kept.sync -Force
     [IO.File]::WriteAllText("$dir\till.config.json", ($now | ConvertTo-Json -Depth 9))
     Restart-Service BusinessStoreTill
   }
   ```

   **Don't make a new shop key for this.** A Ghana card or a witness that was typed in at a till
   and not sent yet can be read only with the old one, and would have to be typed in again.
4. Enter every contract and every payment from the paper forms in the office pages. Nothing does
   that by itself. A payment takes its real date, and a contract its real start date, at most 31
   days back. But the deposit and the sale count on the day you type the contract in.

If the till itself fails, sell on paper and restore the last backup (`install-windows.md`).
