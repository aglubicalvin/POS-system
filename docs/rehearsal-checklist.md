# Rehearsal on 28 December, rollout on 29 and 30 December

The rehearsal is a whole trading day in the shop, on the shop's own PCs, with made-up
customers. It runs against the **staging** project, never against production. Work through
the lists in order and tick what you saw yourself. If something doesn't go as written, note
the time, the till and what the screen said, and go on.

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
- [ ] In Supabase, under Authentication, **new sign-ups are off**. There is one admin account
      and one manager account, each with its row in `profiles`.
- [ ] The products file and the opening stock file are filled in
      ([`import/README.md`](import/README.md)), and somebody else has checked ten prices.
- [ ] A payroll report with made-up names is ready as CSV, with these columns: staff number,
      name, amount.
- [ ] The server PC has Node.js 24, a second disk or a USB drive for the backups, and never
      sleeps. Every PC's network is set to **Private**.
- [ ] Every receipt printer has paper and a fixed address ([`printing.md`](printing.md)).
- [ ] A phone with mobile data is at hand, for when the shop's internet is cut on purpose.

## 2. Setting up (08:00, about an hour)

| # | Step | What must come out |
| --- | --- | --- |
| 1 | Install the till on the server PC (`install-windows.md`, steps 1 to 4), with the shop's brand pack | it prints the address for the other tills; the shop's own logo and name are on the screen |
| 2 | Make the full-screen till window on every PC (step 5) and pair the other tills | each till has its own name, and asks who is logging in |
| 3 | Restart **every** PC | the till opens by itself, full screen, still paired. Nobody had to log in to Windows on the server PC for the others to work |
| 4 | Connect the shop to **staging** (step 6) | the server's log says where the records go; the menu says "Last synced" with a time |
| 5 | Import the products, then the opening stock | ten prices, their VAT and their stock are right on the till |
| 6 | Make one cashier and one manager under Staff & PINs | both can log in on every till |
| 7 | In the office pages, set the interest rate to **2.5** percent a month | "New contracts now pay 2.5% a month." |

- [ ] All seven steps came out as written.

## 3. The shop's day (09:00 to 13:00)

### Selling, on every till

- [ ] A cash sale with change. The receipt prints, with the shop's name, the VAT and the change.
- [ ] A MoMo sale and a card sale, each with its reference. The same reference a second time is refused.
- [ ] A discount above the cashier's limit asks for a manager's PIN.
- [ ] A refund of one item. The stock goes up again.
- [ ] Three tills sell the last piece of one product at the same moment: one sale goes through.
- [ ] A cashier sees no Hire purchase and no Payroll deductions tab.

### Hire purchase (admin, in the office pages on the server PC)

Use a TV at GHS 3,000.00 **without VAT**, and compare every figure with this table:

| | Contract A | Contract B |
| --- | --- | --- |
| Tax on the item | none | 20%, a second product at GHS 3,000.00 |
| Months, rate | 12, 2.5% | 12, 2.5% |
| Deposit | none | 500.00, cash |
| Price | 3,000.00 | 3,000.00 |
| Tax | 0.00 | 600.00 |
| Interest | 900.00 | 900.00 |
| Total | 3,900.00 | 4,500.00 |
| Financed | 3,900.00 | 4,000.00 |
| Instalments | 12 × 325.00 | 11 × 333.33, then 333.37 |

- [ ] Both contracts show exactly these figures, before and after saving.
- [ ] Record GHS 100.00 in cash on contract A. The first instalment is part paid, and 225.00 is still due.
- [ ] Record a MoMo payment **without** a transaction number: refused. With one: accepted. The same number again: refused.
- [ ] Reverse the cash payment, with a reason. The first instalment is open again, and the payment stays in the list, marked as reversed.
- [ ] Set the interest rate to 3 percent. Contracts A and B don't change. Set it back.
- [ ] Waive one instalment with a reason. The balance goes down, but "received" doesn't.
- [ ] A contract that started three months ago with nothing paid shows as defaulted; one that started two months ago shows a warning.
- [ ] The manager signs in to the office pages: contracts can be read, but there is no button to make one or to record money.

### Payroll deductions (admin, in the office pages)

Import the made-up report for this month: one line that matches exactly, one that is too
small, one that is too big, and one with a staff number nobody has.

- [ ] The preview says which lines match. Only the one that matches exactly is ready to be recorded; the others need a decision.
- [ ] Import the **same file again**: nothing changes.
- [ ] Record the money of the matching line, with the bank's transaction number and the whole transfer. That month is paid.
- [ ] Count the line that is too small, with a reason, and record it. That month is **part paid**, and the rest is still due.
- [ ] Set aside the line nobody has, with a reason.
- [ ] Take back the line that was recorded first. The month is open again, the line needs a decision again, and that part of the transfer can be used again.
- [ ] Nothing that is not marked as paid counts as received anywhere.

### Customers and their private details

- [ ] A cashier enters a customer with a Ghana card number and a witness. The till asks for a manager's PIN first.
- [ ] Afterwards the till shows the numbers masked, for the manager too.
- [ ] The manager opens the full details in the office pages. The activity log has a line for it, with the name and the time.

### The till's own tabs (manager)

- [ ] Hire purchase shows both contracts with the columns of the paper form, the balance, the next due date and the warnings.
- [ ] Payroll deductions shows this month. Neither tab has a button that changes anything.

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
| 8 | Restore last night's backup on a spare PC (`install-windows.md`, "Disaster recovery") | the sales up to the backup are there |

- [ ] All eight came out as written.

## 5. Closing time: the figures must agree (16:00)

- [ ] Every till is cashed up. Counted cash and expected cash agree, or the difference is explained.
- [ ] The till's sales report for the day, the Z-reports together, and the dashboard in the phone app show the **same total**.
- [ ] Sync shows nothing that waits, and nothing that was refused.
- [ ] Hire purchase cash lies in its own envelope. **It is not part of the till's cash-up:** the office records it, the drawer doesn't know it. Its total equals the cash payments of the day in the office pages.
- [ ] The stock of three products is counted by hand and agrees with the till.

## 6. The decision (17:00)

Go on 29 December only if each of these is true. Anything else can be fixed later.

- [ ] Every till sells, prints and survives a restart.
- [ ] The figures of contracts A and B are right to the pesewa, and the same report twice changed nothing.
- [ ] No sale was lost or doubled when the internet was cut.
- [ ] A cashier saw no hire purchase money and no private details.
- [ ] A backup was restored on another PC.

If only the sync fails, the shop can still open: the tills sell without it, and hire purchase
and payroll work in the office pages. The records wait on the server PC until it is mended.

## 7. From rehearsal to rollout (29 December, before opening)

### Production, once

- [ ] A paid Supabase plan, with daily backups. The free one has none, and pauses after a quiet week.
- [ ] One named person is in charge of the release, and has approved production.
- [ ] It is decided how long phone numbers, Ghana card numbers and the activity log are kept
      (`production-readiness.md` §4.4 and §4.5), and whether the shop is registered with the
      Data Protection Commission.
- [ ] The accountant has confirmed that the interest carries no VAT.
- [ ] Every migration is applied, the check in `SETUP.md` §6 returns no rows, and new sign-ups are off.
- [ ] Only the new kind of API keys (`sb_publishable_…`) is in use.
- [ ] The admin's and the manager's accounts work, and the real interest rate is set.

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
once more.

- [ ] The till is empty: no sales, no staff but the first admin.
- [ ] The brand pack is named in the new settings too (`install-windows.md`, step 3), and the shop's logo is on the screen.
- [ ] The other tills are paired again. The old pairing belonged to the rehearsal.
- [ ] The shop is connected to **production**, with a shop key of its own. The rehearsal's key is disconnected in staging.
- [ ] The real products, opening stock, staff and PINs are in. No PIN from the rehearsal is used again.
- [ ] One sale of a cheap item, its receipt, and a refund of it. Both reach the office.

### The first two days

- [ ] At noon and at closing, the manager looks at "Last synced" and at what was refused.
- [ ] At closing, the figures are compared as in part 5.
- [ ] The newest backup is copied to a drive that leaves the shop.
- [ ] The paper forms are still filled in and signed. The paper is the proof if anything is unclear.

**To go back:** the tills need nothing from the internet. If the office pages or the sync cause
trouble, take `sync` out of `till.config.json` and restart the service; the shop sells on, and
hire purchase goes on paper for the day. If the till itself fails, sell on paper and restore
the last backup (`install-windows.md`).
