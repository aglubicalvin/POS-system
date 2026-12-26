# Importing the shop's products and opening stock

An admin imports two CSV files from **Data import** in the menu (in the old
look: **Manage**): first the products, then how many of each are on the shelf. Both are
previewed before anything is saved.

Customers and hire purchase contracts are **not** imported. Customers are typed in under
**Customers**, on the till or in the office pages, and an admin makes each contract in the
office pages. A form for paper agreements that already run comes in January.

## The files

| File | Columns | Template | 10-row example |
| --- | --- | --- | --- |
| Products | `sku`, `name`, `price` (required); `barcode`, `vat`, `serial_tracked`, `cost`, `low_stock` (optional) | [products-template.csv](products-template.csv) | [products-example.csv](products-example.csv) |
| Opening stock | `sku`, `quantity` | [opening-stock-template.csv](opening-stock-template.csv) | [opening-stock-example.csv](opening-stock-example.csv) |

| Column | What to write | Example |
| --- | --- | --- |
| `sku` | The shop's own product code: letters, digits and `. _ / -`, at most 40 characters, different for every product | `EXT-4W` |
| `barcode` | The number under the barcode, if it has one | `6001234500017` |
| `name` | What the receipt shows, at most 80 characters | `Extension board 4-way` |
| `price` | Selling price in GHS, VAT on top | `45.00`, `45`, `1,250.00` |
| `vat` | VAT percent added at the till: `15`, `12.5`, or `0`/blank for none | `15` |
| `serial_tracked` | `yes` if each unit has its own serial number (TVs, phones), else `no` | `yes` |
| `cost` | What the shop pays per unit, in GHS (for reports) | `30.00` |
| `low_stock` | Warn when stock falls to this many | `5` |
| `quantity` | Units on the shelf today, a whole number | `24` |

Columns can be in any order. Column names are not case-sensitive. Comma- or
semicolon-separated files both work, as Excel saves them.

## Excel and barcodes

Excel shows long numbers as `6.00123E+12` and drops leading zeros (`0012345`
becomes `12345`). Either change corrupts the barcode, so before you type or
paste barcodes:

1. Select the whole `barcode` column.
2. Right-click > **Format Cells** > **Text** > OK.
3. Type or paste the barcodes again.
4. Save with **File > Save As > CSV UTF-8 (Comma delimited)**.

The import refuses a barcode that looks changed by Excel (`1.23457E+12`) and
says which line it is on.

## Steps at the shop

1. Fill in the products file from the template. Keep a copy.
2. **Data import**: choose **Products**, choose the file, press **Preview**.
   Every row is listed. A row with a problem is red, and says what is wrong and
   on which line of the file.
3. If any row has a problem, nothing is saved. Fix the file in the
   spreadsheet, save it, and preview again.
4. When every row looks good, press **Import**.
5. Do the same with the opening stock file (choose **Opening stock**). Each
   product gets its starting stock as a stocktake. A product that already has
   stock (from a delivery or an earlier import) is refused: use **Receive
   stock** for it instead.
6. Check a few products on the till screen: price, VAT and stock.

A file can only be imported once, even under another name. The till says when
it was imported and by whom. Every import is in the audit log.

## Limits

- At most 5,000 rows and 5 MB per file. Split a bigger catalogue into several
  files.
- The import adds products. It does not change existing ones: change prices
  in the phone app (one product at a time) for now.
- Barcode and serial-tracked are kept on the till PC (they are not yet part of
  the data synced to the server).
- Imported barcodes can be scanned at the till: a USB barcode scanner (set
  to type the code and press Enter) scanning into the search box adds the
  product. The till does not ask for serial numbers yet: the flag is kept so
  that can follow.
