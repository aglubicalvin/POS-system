import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { onHand, openShifts, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/** A product that the shop no longer sells, tax of at most 100%, and who sees what goods cost. */
describe('products: turned off, taxed and costed', () => {
  let shop: Shop;
  let cashier: TillClient;
  let manager: TillClient;
  let water: string;

  const edit = (body: object, client = manager) => client.call('POST', `/api/products/${water}`, body);
  const sell = () =>
    cashier.call('POST', '/api/checkout', { checkoutKey: randomUUID(), lines: [{ productId: water, quantity: 1 }], payments: [{ method: 'cash', amount: 150 }] });
  const skus = async () => (await cashier.call('GET', '/api/products')).body.map((p: any) => p.sku);
  const row = () => shop.db.prepare('SELECT is_active, version, tax_rate_bp, unit_price FROM products WHERE product_id = ?').get(water) as any;
  const audits = () => (shop.db.prepare("SELECT details FROM audit_log WHERE action = 'product.updated' ORDER BY seq").all() as any[]).map((r) => JSON.parse(r.details));

  beforeEach(async () => {
    shop = await startShop();
    openShifts(shop);
    water = shop.products.water.product_id;
    const at = (userId: string, pin: string) => new TillClient(shop.base, shop.tills[0]!.credential).login(userId, pin);
    cashier = await at(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    manager = await at(shop.manager.user_id, PINS.manager);
  });
  afterEach(() => shop.close());

  it('turned off, it is not in the catalog and cannot be sold; turned on, it can', async () => {
    const off = await edit({ isActive: false });
    expect([off.status, off.body.is_active]).toEqual([200, 0]);
    expect(await skus()).not.toContain('WATER');
    const refused = await sell();
    expect(refused.status).toBe(400);
    expect(refused.body.error).toBe('WATER is not sold any more: take it out of the cart');
    const on = await edit({ isActive: true });
    expect([on.status, on.body.is_active]).toEqual([200, 1]);
    expect(await skus()).toContain('WATER');
    expect((await sell()).status).toBe(201);
    expect(audits().map((d) => d.isActive)).toEqual([{ from: true, to: false }, { from: false, to: true }]);
  });

  it('what was sold before can still be refunded, and its stock comes back', async () => {
    const sale = (await sell()).body;
    await edit({ isActive: false });
    const before = onHand(shop.db, water);
    const { items } = (await cashier.call('GET', `/api/sales/${sale.saleId}`)).body;
    const refund = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, {
      refundKey: randomUUID(),
      lines: [{ itemId: items[0].itemId, quantity: 1 }],
      refundMethod: 'cash',
      approval: { approverId: shop.manager.user_id, pin: PINS.manager, reason: 'came back' },
    });
    expect(refund.status).toBe(201);
    expect(onHand(shop.db, water)).toBe(before + 1);
  });

  it('managers see every product in their list, also what is off; a cashier has no such list', async () => {
    await edit({ isActive: false });
    const { products } = (await manager.call('GET', '/api/products/all')).body;
    expect(products.find((p: any) => p.sku === 'WATER')).toEqual({
      productId: water, sku: 'WATER', name: 'WATER', unitPrice: 150, onHand: 1_000, isActive: false,
    });
    expect(products.find((p: any) => p.sku === 'LAST-ONE')).toMatchObject({ isActive: true });
    expect((await cashier.call('GET', '/api/products/all')).status).toBe(403);
    expect((await edit({ isActive: false }, cashier)).status).toBe(403);
  });

  it('the office hears of it at once, and the same change sent again is not a conflict', async () => {
    const queued = () => shop.db.prepare("SELECT payload FROM outbox WHERE event_type = 'product.upserted' AND aggregate_id = ? ORDER BY rowid DESC LIMIT 1").get(water) as { payload: string };
    expect((await edit({ isActive: false, version: 1 })).status).toBe(200);
    expect(JSON.parse(queued().payload)).toMatchObject({ is_active: 0, version: 2 });
    expect((await edit({ isActive: false, version: 1 })).status).toBe(200);
    expect(row().version).toBe(2);
    expect(audits()).toHaveLength(1);
    expect((await edit({ isActive: true, version: 1 })).status).toBe(409);
  });

  it('isActive is true or false, nothing else', async () => {
    for (const isActive of ['false', 0, null]) expect((await edit({ isActive })).status).toBe(400);
    expect(row().is_active).toBe(1);
  });

  it('a new product with the code of one that is off says so', async () => {
    await edit({ isActive: false });
    const again = await manager.call('POST', '/api/products', { sku: 'WATER', name: 'New water', unitPrice: 200 });
    expect([again.status, again.body.error]).toEqual([409, 'WATER is the code of WATER, which is turned off. Turn it on again instead of adding it.']);
  });

  it('tax is at most 100%, for a new product, a change and an import', async () => {
    const add = (sku: string, taxRateBp: number) => manager.call('POST', '/api/products', { sku, name: sku, unitPrice: 100, taxRateBp });
    expect((await add('T-100', 10_000)).status).toBe(201);
    expect((await add('T-101', 10_001)).status).toBe(400);
    expect((await edit({ taxRateBp: 10_000 })).status).toBe(200);
    const refused = await edit({ taxRateBp: 10_001 });
    expect([refused.status, refused.body.error]).toEqual([400, 'taxRateBp must be between 0 and 10000 basis points']);
    const admin = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.admin.user_id, PINS.admin);
    const preview = await admin.call('POST', '/api/import/products', { fileName: 'p.csv', dryRun: true, csv: 'sku,name,price,vat\nV-1,V one,1.00,100\nV-2,V two,1.00,150\n' });
    expect(preview.body.rows.map((r: any) => r.errors)).toEqual([[], ['vat "150" must be a percent like 15 or 12.5']]);
  });

  it('a product that has a higher tax already can still be turned off or get another price', async () => {
    shop.db.prepare('UPDATE products SET tax_rate_bp = 100000 WHERE product_id = ?').run(water);
    expect((await edit({ unitPrice: 175 })).status).toBe(200);
    expect((await edit({ isActive: false })).status).toBe(200);
    expect(row()).toMatchObject({ is_active: 0, unit_price: 175, tax_rate_bp: 100_000 });
    // A full edit that sends the same high rate back is accepted; raising it further is not.
    const full = await edit({ sku: 'WATER', name: 'WATER', unitPrice: 175, costPrice: 75, taxRateBp: 100_000, lowStockThreshold: 0, isActive: false, version: row().version });
    expect([full.status, full.body.tax_rate_bp]).toEqual([200, 100_000]);
    const raised = await edit({ taxRateBp: 100_001 });
    expect([raised.status, raised.body.error]).toEqual([400, 'taxRateBp must be between 0 and 10000 basis points']);
    expect(row().tax_rate_bp).toBe(100_000);
  });

  it('what goods cost is for managers and admins', async () => {
    const seen = async (client: TillClient) => (await client.call('GET', `/api/products/${water}`)).body;
    expect(await seen(cashier)).not.toHaveProperty('cost_price');
    expect(await seen(cashier)).toMatchObject({ sku: 'WATER', unit_price: 150 });
    expect(await seen(manager)).toMatchObject({ cost_price: 75 });
  });
});
