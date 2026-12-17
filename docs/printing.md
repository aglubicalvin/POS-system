# Receipt printers

Receipts print on an 80 mm thermal receipt printer that understands ESC/POS
(almost all of them: Epson TM-T20/T82/T88, Xprinter XP-80, Star TSP100/143 in
ESC/POS mode, and the many unbranded "POS-80" printers).

Printing is done by the **till server PC**, never by the browser. Each till
can have its own printer, so TILL-2's receipts come out at TILL-2.

A sale never waits for, or depends on, the printer. If the printer is off, out
of paper or unplugged, the sale is still saved and the till shows
**Receipt NOT printed: (reason)** with a **Retry print** button. The first
receipt that actually prints is the original. Every later print of the same
sale is marked `*** COPY ***` at the top and the bottom. Every print is in the
audit log.

The same printer prints refund receipts and, when a shift is closed, the
shift's Z-report.

## Two ways to connect a printer

| Printer | Use when | In `till.config.json` |
| --- | --- | --- |
| **Network** (Ethernet/Wi-Fi, raw port 9100) | The printer has a network port. Best for tills that are browsers on other PCs: the server reaches the printer directly. | `{ "type": "network", "host": "192.168.1.50" }` (port 9100 unless you add `"port"`) |
| **Windows printer** (USB) | The printer is plugged into a PC by USB and installed in Windows. | `{ "type": "windows", "name": "POS-80" }` |

The Windows printer is sent the receipt **RAW**, through the print spooler,
by `scripts/windows/print-raw.ps1`. The printer driver never changes the
bytes. Printing a receipt from Notepad or with "Print test page" uses the
driver instead, so a working test page does not prove RAW printing works. Use
the till's own test (below).

## Set it up

1. **Give a network printer a fixed address.** Print its self-test page
   (usually: hold FEED while switching it on) to see its IP address. Reserve
   that address in the shop router (DHCP reservation), or set a fixed one with
   the maker's tool, so it does not change next week.
2. **For a USB printer on the server PC:** install the maker's driver, then
   look up the exact name in **Settings > Bluetooth & devices > Printers &
   scanners**.
3. **For a USB printer on another till PC** (a browser till): the server has
   to reach it. Either share the printer from that PC and add the share on the
   server PC (then use the name Windows gives it there), or, simpler, use a
   network printer for that till.
4. Add the printers to `till.config.json` next to the till's other settings,
   keyed by **till name** (as paired, e.g. `TILL-1`) or device id:

   ```json
   "printers": {
     "TILL-1": { "type": "windows", "name": "POS-80" },
     "TILL-2": { "type": "network", "host": "192.168.1.50" }
   }
   ```

5. Restart the till (`npm run till`, or the service: see
   [install-windows.md](install-windows.md), "Stop and start"). It prints
   `Receipt printers for TILL-1, TILL-2` when it starts. A mistake in the
   `printers` section stops the till with a message naming the till and the
   field.
6. **Test from the till:** make a small sale and check the receipt prints,
   then open **Find sale**, reprint it, and check that the reprint says COPY.

## When the till runs as a Windows service

The service runs as `NT SERVICE\BusinessStoreTill`, not as the person logged
in. A printer installed "for this user only" may not be visible to it. Install
the printer for all users (the normal way when you add it from Settings as an
administrator), and test printing **with the service running**, not only with
`npm run till` in a terminal.

## Known limits

- A network printer reports success when it has **taken** the receipt, not
  when the paper came out. A printer that is out of paper usually still takes
  it and prints nothing. Keep spare rolls, and reprint (as COPY) if a receipt
  was lost.
- If a network printer takes the receipt but never confirms it, the till says
  so and asks you to check whether it printed before pressing Retry. If it did
  print, a Retry would print a second **original**.
- Receipts are plain ASCII (no cedi sign): amounts print as `GHS 12.50`.
- Cash drawers that open from the printer's kick port are not opened by the
  till yet.
