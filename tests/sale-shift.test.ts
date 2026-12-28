import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { refundSale, voidSale } from '../src/domain/sales.ts';
import { expectedCash } from '../src/domain/shifts.ts';
import { count, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/** Every sale belongs to a shift: otherwise its cash is missing from what the drawer should hold. */
describe('a sale needs an open shift', () => {
  let shop: Shop;
  let cashier: TillClient;
  const TABLES = ['sales', 'payments', 'stock_movements', 'approvals', 'checkout_requests', 'outbox'];
  const rows = () => TABLES.map((table) => count(shop.db, table));
  const sell = (extra: object = {}, client = cashier) =>
    client.call('POST', '/api/checkout', {
      checkoutKey: randomUUID(),
      lines: [{ productId: shop.products.water.product_id, quantity: 2 }],
      payments: [{ method: 'cash', amount: 300 }],
      ...extra,
    });
  const open = (client = cashier) => client.call('POST', '/api/shift', { openingFloat: 5_000 });

  beforeEach(async () => {
    shop = await startShop();
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
  });
  afterEach(() => shop.close());

  it('without one nothing is sold or saved, however it is paid; with one it counts in the cash-up', async () => {
    const before = rows();
    for (const payments of [[{ method: 'cash', amount: 300 }], [{ method: 'bank_transfer', amount: 300, reference: 'BANK-9' }]]) {
      const refused = await sell({ payments });
      expect([refused.status, refused.body.code]).toEqual([409, 'no_shift']);
    }
    expect(rows()).toEqual(before);
    await open();
    const sold = await sell();
    expect(sold.status).toBe(201);
    const shiftId = (await cashier.call('GET', '/api/shift')).body.shiftId;
    expect(shop.db.prepare('SELECT shift_id FROM sales WHERE sale_id = ?').get(sold.body.saleId)).toEqual({ shift_id: shiftId });
    const closed = await cashier.call('POST', '/api/shift/close', { cashCount: 5_300 });
    expect(closed.body).toMatchObject({ expectedCash: 5_300, variance: 0 });
  });

  it("another till's shift is not this till's", async () => {
    const other = await new TillClient(shop.base, shop.tills[1]!.credential).login(shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    await open(other);
    expect((await sell()).body.code).toBe('no_shift');
    expect((await sell({}, other)).status).toBe(201);
  });

  it('a manager is not asked for a PIN before the shift is open', async () => {
    const lines = [{ productId: shop.products.water.product_id, quantity: 2, discount: 200 }];
    expect((await sell({ lines, payments: [{ method: 'cash', amount: 100 }] })).body.code).toBe('no_shift');
  });

  it('a sale that is saved already is still found after the shift is closed', async () => {
    await open();
    const body = { checkoutKey: randomUUID() };
    const sold = await sell(body);
    await cashier.call('POST', '/api/shift/close', { cashCount: 5_300 });
    const again = await sell(body);
    expect([again.status, again.body.saleId]).toEqual([200, sold.body.saleId]);
    expect(count(shop.db, 'sales')).toBe(1);
  });

  it('a refund against a shift that closed in the gap is refused and writes nothing', async () => {
    await open();
    const saleId = (await sell()).body.saleId;
    const shiftId = (await cashier.call('GET', '/api/shift')).body.shiftId;
    const { items } = (await cashier.call('GET', `/api/sales/${saleId}`)).body;
    await cashier.call('POST', '/api/shift/close', { cashCount: 5_300 });
    const before = rows();
    expect(() =>
      refundSale(shop.db, {
        deviceId: shop.tills[0]!.deviceId,
        saleId,
        userId: shop.manager.user_id,
        reason: 'brought back',
        lines: [{ itemId: items[0].itemId, quantity: 1 }],
        refundMethod: { method: 'cash' },
        shiftId,
      }),
    ).toThrow(/closed shift/);
    expect(rows()).toEqual(before);
    expect(expectedCash(shop.db, shiftId)).toBe(5_300);
  });

  it('a void needs an open shift, lands on that shift, and leaves the sale and its old shift alone', async () => {
    await open();
    const saleId = (await sell()).body.saleId;
    const firstShift = (await cashier.call('GET', '/api/shift')).body.shiftId;
    await cashier.call('POST', '/api/shift/close', { cashCount: 5_300 });
    const other = await new TillClient(shop.base, shop.tills[1]!.credential).login(shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    const before = rows();
    const body = { saleId, userId: shop.manager.user_id, reason: 'rung up twice' };
    expect(() => voidSale(shop.db, { ...body, deviceId: shop.tills[0]!.deviceId })).toThrow(/open a shift/);
    expect(rows()).toEqual(before);
    await open(other);
    const secondShift = (await other.call('GET', '/api/shift')).body.shiftId;
    const voidRow = voidSale(shop.db, { ...body, deviceId: shop.tills[1]!.deviceId });
    expect(voidRow).toMatchObject({ kind: 'void', shift_id: secondShift, original_sale_id: saleId });
    expect(shop.db.prepare('SELECT shift_id, status FROM sales WHERE sale_id = ?').get(saleId)).toEqual({ shift_id: firstShift, status: 'voided' });
    expect(expectedCash(shop.db, firstShift)).toBe(5_300);
  });
});
