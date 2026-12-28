# Installing the till on a shop's Windows PCs

One PC in the shop is the **till server**: it runs the till as a Windows
service and keeps the database. The other tills are browsers on PCs on the same
private network; they need nothing installed.

Every command here is for an **administrator PowerShell** (Start, type
PowerShell, right-click, *Run as administrator*) on the till server PC, except
the full-screen till window (step 5), which each till PC sets up for itself.

## Before you start

- Windows 10 or 11, plugged into the shop's **wired or private** network. Never
  guest Wi-Fi or any network customers can join: PINs travel over plain HTTP
  inside the shop.
- A second disk or a USB drive for backups, with a drive letter (for example
  `E:`). Not a mapped network drive: services cannot see those.
- Power settings: the server PC must **never sleep** while plugged in
  (Settings > System > Power). Set Windows Update **active hours** to the
  shop's opening hours so it never restarts during trading.

## Install

1. Unpack or clone the till code to `C:\BusinessStore\pos` (not under
   `C:\Users`: the service cannot read there).
2. See what the installer will do, without changing anything:

   ```powershell
   cd C:\BusinessStore\pos
   powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1 -WhatIf
   ```

3. Install. Add `-InstallNode` if Node.js 24 is not installed yet (it installs
   the newest Node 24 with winget, not whatever "LTS" means that day):

   ```powershell
   powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1 -InstallNode
   ```

   The first time, it runs the till setup: answer the shop name, press Enter
   for the database folder (it goes in `C:\ProgramData\BusinessStore\data`),
   the till name, **y** if other tills will connect, the backup folder (for
   example `E:\till-backups`), and the first admin's name and PIN.

   For the shop's own logo, name and colours, name its brand pack in the settings, still as
   administrator. Without it the tills show a neutral "Business Store Till":

   ```powershell
   $f = 'C:\ProgramData\BusinessStore\till.config.json'
   $c = Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json
   $c | Add-Member brand 'stan-prestige-plus' -Force
   [IO.File]::WriteAllText($f, ($c | ConvertTo-Json -Depth 9))
   Restart-Service BusinessStoreTill
   ```

4. It prints the address for the other tills, for example
   `http://192.168.1.20:8787`. Keep it for the next step.

5. On **every till PC, the server PC too**, make the till open by itself, full
   screen. Sign in to the one Windows account that PC will always use and open a
   normal PowerShell, not an administrator one. On the server PC:

   ```powershell
   cd C:\BusinessStore\pos
   powershell -ExecutionPolicy Bypass -File scripts\windows\till-window.ps1 -Server http://127.0.0.1:8787
   ```

   On each other till PC, bring `scripts\windows\till-window.ps1` over on a USB
   drive (here `E:`) and give it the address from step 4:

   ```powershell
   powershell -ExecutionPolicy Bypass -File E:\till-window.ps1 -Server http://192.168.1.20:8787
   ```

   Then open **Business Store Till** on the desktop. On the other till PCs, an
   admin pairs the till there, once, with their PIN.

6. Once the products are in and right, connect the shop to Supabase, for the office pages and to
   send its records there:

   ```powershell
   cd C:\BusinessStore\pos
   $env:TILL_CONFIG = 'C:\ProgramData\BusinessStore\till.config.json'
   npm run till:connect
   Restart-Service BusinessStoreTill
   ```

   It saves the answers only if Supabase accepts them. There is no shop key yet, so press
   Enter there. Then open `http://127.0.0.1:8787/office` on this PC, sign in as an admin, make
   a shop key under Settings, and run the last two commands again to give it that key. See
   *Connect the till* in `SETUP.md`.

   From then on this till database and that project belong together. The office keeps one product
   list, and refuses a product code that it has from another till database. So put mistakes right
   on the till, restore a backup if the database is lost, and never connect a till that was started
   again from empty to the same project.

No `npm install` is needed: the till uses only what is built into Node.js.

### What the installer sets up, and why

| What | Choice | Why |
| --- | --- | --- |
| Service | **WinSW** v2.15.0, service `BusinessStoreTill` | A real Windows service: starts on boot with nobody logged in, restarts the till 10 s after a crash, rolls its logs by size. One small program, used by Jenkins on Windows for years. The installer downloads it from GitHub and refuses it unless its SHA-256 matches the one GitHub publishes for that release. Node itself cannot be a service (it does not answer Windows' service manager), so something must wrap it; NSSM is no longer maintained, and node-windows adds a dependency that wraps WinSW anyway. |
| Runs | `node.exe scripts\till.ts` directly | No npm in between, so stopping the service stops the till and frees port 8787. |
| Account | `NT SERVICE\BusinessStoreTill` | Its own least-privilege account, not SYSTEM: a server other PCs can reach should hold no more rights than it needs. It can change only the data folder and the backup folder. |
| Privileges | Only `SeChangeNotifyPrivilege` (WinSW `requiredPrivileges`) | Windows strips every other privilege from the service's process, so it is never treated as elevated. |
| Data | `C:\ProgramData\BusinessStore` | Outside the code folder, so updating the code never touches the data. Readable only by Administrators, SYSTEM and the service (it holds PIN hashes and sales). |
| Firewall | One inbound rule, TCP 8787, **Private** profile, **local subnet** only, for `node.exe` | Other tills in the shop can connect; nothing from outside the shop's network can. Only added if setup was told other tills will connect. |
| Logs | `C:\ProgramData\BusinessStore\logs` | 10 MB per file, 8 kept. A failed daily backup shows as `BACKUP FAILED` here and under Backups in the menu. |

If the installer warns that the network is **Public**, other tills cannot
connect until it is set to Private: Settings > Network & internet > (the
network) > Private network. The installer does not change this for you.

If it warns that a firewall rule **blocks** node.exe (someone once answered a
Windows firewall prompt with "Cancel"), remove that rule in *Windows Defender
Firewall with Advanced Security*: a block rule wins over the till's allow rule.

### The full-screen till window

- It opens each time that account signs in to Windows, and the till is still
  paired.
- **Use one Windows account on each till PC**, the same one every day. Staff say
  who they are with their own PIN, in the till. A second Windows account on that
  PC is a second till: paired under the same name, each one cancels the other's
  pairing; under another name, one drawer's cash is counted in two shifts.
- It has its own browser profile. A till paired in an ordinary browser window
  has to be paired once more here. Give it the **same till name**, so that its
  shifts and sales stay together and the old pairing is cancelled.
- It opens the till in the new look. To go back to the old look on one PC, close the
  till there, run the same command again with `-Look old` at the end, and open the
  till. That PC then keeps the old look, also after a restart. `-Look new` brings
  the new look back the same way.
- If the till PCs share a Microsoft account that backs the desktop up to OneDrive,
  turn that backup off on them. Otherwise one PC's shortcut replaces the others',
  with the wrong address in it.
- In that profile Edge never offers to save a PIN, never remembers what was typed
  into a form, and never signs in to a Microsoft account. An ordinary browser
  window does offer to save PINs, so don't use one as a till.
- **Don't use Edge's kiosk mode** (`msedge --kiosk`) or a private window for a
  till. Both forget the pairing every time they close, so every till would need an
  admin PIN again after each restart.
- Full screen is not a lock: F11, or holding Esc, leaves it and Alt+F4 closes it.
  Open it again from the desktop.
- If the server PC is started after a till, that till shows an error page and
  tries again by itself. F5 tries at once.

## Stop and start

```powershell
Stop-Service BusinessStoreTill
Start-Service BusinessStoreTill
Get-Service BusinessStoreTill
```

Stopping lets a sale in progress finish (15 s), then ends the till. Even a
power cut cannot leave half a sale: every sale is one database transaction,
written with SQLite's write-ahead log and full sync.

## Updating the till

In this order. Database changes only go forward: once a newer version has
opened the database, an older version may not be able to, so the backup in
step 2 is the way back.

```powershell
Stop-Service BusinessStoreTill
cd C:\BusinessStore\pos
$env:TILL_CONFIG = 'C:\ProgramData\BusinessStore\till.config.json'
npm run till:backup
```

Then replace the code in `C:\BusinessStore\pos` with the new version (keep the
`service` folder), and:

```powershell
Start-Service BusinessStoreTill
Get-Service BusinessStoreTill
```

Press **F5** once on every till: a page that was already open still runs the
old version. Then open a shift and sell one item before the shop opens. If the till will not start,
see the logs, and to go back: stop the service, put the old code back, and
restore the backup from step 2 (below).

## Backup and restore

Backups are daily, automatic, kept 30 days, in the folder given at setup; an
admin can also press **Backups > Back up now** in the menu. To restore (see the README for
what it checks):

```powershell
Stop-Service BusinessStoreTill
cd C:\BusinessStore\pos
$env:TILL_CONFIG = 'C:\ProgramData\BusinessStore\till.config.json'
npm run till:restore
Start-Service BusinessStoreTill
```

### Disaster recovery: a new server PC

If the server PC is lost or replaced, restore the last backup onto the new PC
**before** installing. With Node.js 24 installed and the code in
`C:\BusinessStore\pos`, in an administrator PowerShell:

```powershell
cd C:\BusinessStore\pos
$env:TILL_CONFIG = 'C:\ProgramData\BusinessStore\till.config.json'
npm run till:restore
```

It asks four things:

1. **Backup file:** the newest `till-<date>T<time>Z.sqlite` on the USB drive.
   It checks the file before changing anything.
2. **Folder for the till database:** type `C:\ProgramData\BusinessStore\data`.
3. **Let other tills on the shop network connect to this PC?** **y** if the
   shop has other till PCs (almost always), as at setup.
4. **Daily backup folder:** the USB drive or second disk, for example
   `E:\till-backups`.

It writes `till.config.json` with those answers, this PC's till and the shop
name from the backup. The answers can also be given up front:

```powershell
npm run till:restore -- --shop-network=yes --backup-dir=E:\till-backups
```

Then install. The installer sees the settings and does not run setup again;
because the till is on the shop network, it adds the firewall rule:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1
```

If `till.config.json` lacks the shop network or backup setting (for example,
a restore made before this was fixed), the installer asks for them, or takes
`-ShopNetwork Yes` and `-BackupDir E:\till-backups` (`-BackupDir none` to have
no backup folder), and writes them. Check with `-WhatIf` first: it shows the
settings it would write and the firewall rule it would add.

**A config left by an older restore.** A restore made before restore asked
these questions wrote `"host": "127.0.0.1"` and no `backupDir`. The installer
sees a host and does not ask about the shop network, so that till would only
answer on this PC and the other tills could not reach it. Check the file:

```powershell
Get-Content C:\ProgramData\BusinessStore\till.config.json
```

If it shows `"host": "127.0.0.1"` and the shop has other till PCs, or
`"backupDir": null`, run the installer with both settings given (check with
`-WhatIf` first, then run it again without `-WhatIf`):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1 -ShopNetwork Yes -BackupDir E:\till-backups -WhatIf
```

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1 -ShopNetwork Yes -BackupDir E:\till-backups
```

It writes `"host": "0.0.0.0"` and the backup folder into `till.config.json`
and adds the Private-network firewall rule for port 8787. If the till service
is already running, the installer restarts it so it reads the new settings
(the tills see the server drop for a few seconds: do it outside a sale).

The other till PCs keep their pairing. If one asks to pair again, an admin
pairs it. Sales made after the backup was taken are not in it. A product that was added after it
isn't either, but the office has it: read the next part before you add it again.

### When the office refuses a product code

A manager sees it on the Sync page, which opens from the **Last synced** line at the foot of the
menu: *product code WATER-500 is already on another product*. The office has that code from another
till database: from a trial, from a till that was started again, or from the till as it was after
the backup you restored. The sales and the stock of that product wait, and nothing of them is lost.

**Until it is solved, make no hire purchase contract for that item.** The office would take it from
its old product, and the till would go on counting one too many. If a contract was made already,
take that piece off the stock on the till, with the contract as the reason.

Give the office's old product another code, in the SQL Editor of the project that the shop is
connected to. Its sales and contracts stay with it. Do it only for a code that the Sync page shows
as refused:

```sql
update public.products set sku = sku || '-OLD-' || left(product_id, 8), is_active = false
where sku = 'WATER-500';
```

Then press **Try again now** on the Sync page. What waited is sent.

After a trial, a whole list of codes is in the way. Then do it for all of them, but only **before**
the new till is connected for the first time:

```sql
update public.products set sku = sku || '-OLD-' || left(product_id, 8), is_active = false
where sku not like '%-OLD-%';
```

## Remove

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\install-till.ps1 -Uninstall
```

Removes the service and the firewall rule. The data and backups stay.

To take the full-screen till window off a till PC, in a normal PowerShell:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\windows\till-window.ps1 -Remove
```

The till stays paired. To forget that too, close the till and delete the folder
the script names.

## Test on the shop's real PCs before opening

These could not be tested on the development PC (no administrator rights there,
and the brief allowed no lasting changes):

- [ ] The installer, for real, on the server PC: service installed, running as
      `NT SERVICE\BusinessStoreTill`, the till answers on port 8787.
- [ ] `sc qprivs BusinessStoreTill` lists only `SeChangeNotifyPrivilege`.
- [ ] Reboot the server PC: the till is back without anyone logging in.
- [ ] End `node.exe` in Task Manager: the till is back within about 10 s.
- [ ] On each till PC: set up the full-screen till window (step 5), pair, log in,
      sell.
- [ ] Restart each till PC and sign in to Windows: the till opens full screen by
      itself and asks who is logging in, not for pairing. Edge never offers to save
      a PIN.
- [ ] Three tills selling at the same moment on the real network; the last
      unit of a product sells once.
- [ ] A PC on guest Wi-Fi (if the shop has one) cannot open the till.
- [ ] Back up now with the USB drive in; unplug it and check Backups in the
      menu shows the failure; plug it back and back up again.
- [ ] A restore drill on a spare PC from last night's backup, following
      "Disaster recovery: a new server PC": the installer adds the firewall
      rule, the other tills can reach it, and the next daily backup lands in
      the backup folder.
- [ ] Pull the plug on the server PC during a sale; after restart the sale is
      either complete or not there, never half.
- [ ] The PC does not sleep, and Windows Update does not restart it during
      opening hours.
- [ ] Run the installer again with the till running (for example with
      `-BackupDir` set to another folder): it says "Restarting the till", and
      Backups in the menu shows the new folder.
- [ ] Node.js on the server PC reports v24 (`node -v`).
