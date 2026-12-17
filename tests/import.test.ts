import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { count, onHand, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Getting the shop's data in: products and opening stock from CSV files an
 * admin exports from a spreadsheet. A dry run (preview) shows every row and
 * every problem; nothing is saved if any row fails; a file can't be imported
 * twice by accident; every import is logged.
 */

const example = (name: string) => readFileSync(new URL(`../docs/import/${name}`, import.meta.url), 'utf8');
const WRITES = ['products', 'stock_movements', 'audit_log', 'outbox', 'product_details', 'imports'];

describe('CSV import', () => {
  let shop: Shop;
  let admin: TillClient;

  beforeEach(async () => {
    shop = await startShop();
    admin = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.admin.user_id, PINS.admin);
  });
  afterEach(() => shop.close());

  const writes = () => WRITES.map((table) => count(shop.db, table));
  const importProducts = (csv: string, dryRun: boolean, fileName = 'products.csv') =>
    admin.call('POST', '/api/import/products', { csv, dryRun, fileName });
  const importStock = (csv: string, dryRun: boolean, fileName = 'stock.csv') =>
    admin.call('POST', '/api/import/opening-stock', { csv, dryRun, fileName });

  it('the 10-row example: a dry run previews every row and saves nothing; the import saves them all and logs it', async () => {
    const csv = example('products-example.csv');
    const before = writes();
    const preview = await importProducts(csv, true);
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ dryRun: true, ok: true, summary: { rows: 10, ok: 10, errors: 0 } });
    expect(preview.body.rows[2]).toMatchObject({ line: 4, sku: 'CABLE-2.5', name: 'Cable, 2.5mm twin and earth (per metre)', price: 850, vatBp: 1500, serialTracked: false, errors: [] });
    expect(preview.body.rows[3]).toMatchObject({ sku: 'TV-LED-32', price: 250_000, serialTracked: true, barcode: '8806090123456' });
    expect(writes()).toEqual(before);

    const done = await importProducts(csv, false);
    expect(done.status).toBe(201);
    expect(done.body).toMatchObject({ dryRun: false, ok: true, summary: { rows: 10, ok: 10, errors: 0 } });
    const tv = shop.db
      .prepare('SELECT p.unit_price, p.tax_rate_bp, p.cost_price, p.low_stock_threshold, d.barcode, d.serial_tracked FROM products p JOIN product_details d ON d.product_id = p.product_id WHERE p.sku = ?')
      .get('TV-LED-32');
    expect(tv).toEqual({ unit_price: 250_000, tax_rate_bp: 1_500, cost_price: 190_000, low_stock_threshold: 1, barcode: '8806090123456', serial_tracked: 1 });
    expect(count(shop.db, 'products')).toBe(before[0]! + 10);
    const audit = shop.db.prepare("SELECT actor_id, details FROM audit_log WHERE action = 'import.completed'").get() as { actor_id: string; details: string };
    expect(audit.actor_id).toBe(shop.admin.user_id);
    expect(JSON.parse(audit.details)).toMatchObject({ kind: 'products', rows: 10, fileName: 'products.csv' });

    const listed = (await admin.call('GET', '/api/products')).body.find((p: any) => p.sku === 'TV-LED-32');
    expect(listed).toMatchObject({ barcode: '8806090123456', serialTracked: true });
  });

  it('the same file cannot be imported twice by accident, even with another name or Windows line endings', async () => {
    const csv = example('products-example.csv');
    expect((await importProducts(csv, false)).status).toBe(201);
    const before = writes();
    for (const again of [csv, csv.replace(/\r?\n/g, '\r\n')]) {
      const reply = await importProducts(again, false, 'copy of products.csv');
      expect(reply.status).toBe(409);
      expect(reply.body.error).toMatch(/this file was already imported on \d{4}-\d{2}-\d{2} by Esi Admin \(products\.csv\)/);
    }
    expect((await importProducts(csv, true)).status).toBe(409);
    expect(writes()).toEqual(before);
  });

  it('one bad row stops the whole import: every problem is listed by line, and nothing is saved', async () => {
    const csv = [
      'sku,barcode,name,price,vat,serial_tracked',
      'GOOD-1,,Good one,10.00,15,no',
      'BAD-PRICE,,Price with three decimals,12.505,15,no',
      'BAD-CODE,1.23457E+12,Barcode Excel changed,5.00,15,no',
      'NO-NAME,,,5.00,15,no',
      'GOOD-1,,Same SKU twice,5.00,15,no',
      'WATER,,Already in the shop,5.00,15,no',
      'BAD-VAT,,VAT not a number,5.00,abc,no',
      'BAD-SERIAL,,Serial maybe,5.00,15,maybe',
      'BAD-ZERO,0012,Leading zeros kept,5.00,15,no',
      'GOOD-2,,Good two,1,0,yes',
    ].join('\n');
    const before = writes();
    for (const dryRun of [true, false]) {
      const reply = await importProducts(csv, dryRun);
      expect(reply.status).toBe(dryRun ? 200 : 422);
      expect(reply.body.ok).toBe(false);
      expect(reply.body.summary).toEqual({ rows: 10, ok: 3, errors: 7 });
      const problems = Object.fromEntries(reply.body.rows.filter((r: any) => r.errors.length).map((r: any) => [r.line, r.errors.join('; ')]));
      expect(problems).toEqual({
        3: expect.stringMatching(/price .*12\.505.* like 12\.50/),
        4: expect.stringMatching(/barcode 1\.23457E\+12 looks changed by Excel: format the barcode column as Text/),
        5: expect.stringMatching(/name is required/),
        6: expect.stringMatching(/SKU GOOD-1 is also on line 2/),
        7: expect.stringMatching(/SKU WATER is already in the shop/),
        8: expect.stringMatching(/vat .*abc.* like 15 or 12\.5/),
        9: expect.stringMatching(/serial_tracked .*maybe.* yes or no/),
      });
    }
    expect(writes()).toEqual(before);
  });

  it('reads what spreadsheets write: a UTF-8 BOM, CRLF, quoted commas and quotes, semicolons, blank lines, headers in any order and case', async () => {
    const csv = '﻿Name;SKU;Price;VAT;Serial_Tracked;Barcode\r\n"Lamp ""Deluxe""";LAMP-D;1,250.00;12.5;Y;00123456\r\n\r\n';
    const reply = await importProducts(csv, true);
    expect(reply.body.ok).toBe(true);
    expect(reply.body.rows).toEqual([
      expect.objectContaining({ line: 2, sku: 'LAMP-D', name: 'Lamp "Deluxe"', price: 125_000, vatBp: 1_250, serialTracked: true, barcode: '00123456' }),
    ]);
  });

  it('a file without a required column is refused with the column named', async () => {
    const reply = await importProducts('sku,name\nA,B\n', true);
    expect(reply.status).toBe(400);
    expect(reply.body.error).toMatch(/the file has no "price" column: start from docs\/import\/products-template\.csv/);
  });

  it('opening stock: sets each product\'s starting stock, logged as a stocktake; refuses products that already have stock', async () => {
    expect((await importProducts(example('products-example.csv'), false)).status).toBe(201);
    const preview = await importStock(example('opening-stock-example.csv'), true);
    expect(preview.body).toMatchObject({ ok: true, summary: { rows: 10, ok: 10, errors: 0 } });
    const done = await importStock(example('opening-stock-example.csv'), false);
    expect(done.status).toBe(201);
    const tv = (shop.db.prepare("SELECT product_id FROM products WHERE sku = 'TV-LED-32'").get() as { product_id: string }).product_id;
    expect(onHand(shop.db, tv)).toBe(4);
    expect(shop.db.prepare("SELECT reason_code FROM stock_movements WHERE product_id = ?").all(tv)).toEqual([{ reason_code: 'stocktake' }]);
    expect((await importStock(example('opening-stock-example.csv'), false)).status).toBe(409);

    const before = writes();
    const bad = await importStock('sku,quantity\nWATER,5\nNOPE,1\nBULB-9W,2.5\nBULB-9W,0\n', false);
    expect(bad.status).toBe(422);
    const problems = Object.fromEntries(bad.body.rows.filter((r: any) => r.errors.length).map((r: any) => [r.line, r.errors.join('; ')]));
    expect(problems).toEqual({
      2: expect.stringMatching(/WATER already has stock movements: use Receive stock/),
      3: expect.stringMatching(/no product with SKU NOPE/),
      4: expect.stringMatching(/quantity .*2\.5.* whole number/),
      5: expect.stringMatching(/quantity .*0.* whole number/),
    });
    expect(writes()).toEqual(before);
  });

  it('only an admin may import; a huge body is refused before it is read in full', async () => {
    const manager = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    expect((await manager.call('POST', '/api/import/products', { csv: 'sku\n', dryRun: true })).status).toBe(403);
    const huge = await admin.call('POST', '/api/import/products', { csv: 'x'.repeat(6 * 1024 * 1024), dryRun: true });
    expect(huge.status).toBe(413);
  });
});
