import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkout } from '../src/domain/checkout.ts';
import { voidSale } from '../src/domain/sales.ts';
import { salesHistory } from '../src/reports/sales.ts';
import { PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Sales history: the sales of some days, newest first. A cashier gets only their own,
 * whatever they ask for: the server decides. The figures are the sales report's. All data is fake.
 */
describe('sales history', () => {
  let shop: Shop;
  let first: TillClient;
  let second: TillClient;
  let manager: TillClient;

  const today = () => new Date().toISOString().slice(0, 10);
  const water = () => shop.products.water.product_id;
  const history = (client: TillClient, query: Record<string, string> = {}) => client.call('GET', `/api/sales/history?${new URLSearchParams(query)}`);
  const receipts = async (client: TillClient, query?: Record<string, string>) => (await history(client, query)).body.sales.map((s: any) => s.receiptNumber);
  const cash = (amount: number) => [{ method: 'cash', amount }];
  async function sell(client: TillClient, quantity = 1, payments: unknown[] = cash(150 * quantity)) {
    const sold = await client.call('POST', '/api/checkout', { lines: [{ productId: water(), quantity }], payments });
    expect(sold.status).toBe(201);
    return sold.body as { saleId: string; receiptNumber: string };
  }
  const refund = async (saleId: string, quantity: number) => {
    const { items } = (await first.call('GET', `/api/sales/${saleId}`)).body;
    const done = await first.call('POST', `/api/sales/${saleId}/refund`, {
      lines: [{ itemId: items[0].itemId, quantity }],
      refundMethod: 'cash',
      approval: { approverId: shop.manager.user_id, pin: PINS.manager, reason: 'brought back' },
    });
    expect(done.status).toBe(201);
  };
  /** A sale of water on some day, straight into the database. */
  const past = (at: string, till = 0) =>
    checkout(shop.db, { deviceId: shop.tills[till]!.deviceId, cashierId: shop.tills[till]!.cashier.user_id, at, lines: [{ productId: water(), quantity: 1 }] }).sale;

  beforeEach(async () => {
    shop = await startShop();
    const at = (till: number, userId: string, pin: string) => new TillClient(shop.base, shop.tills[till]!.credential).login(userId, pin);
    first = await at(0, shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    second = await at(1, shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    manager = await at(2, shop.manager.user_id, PINS.manager);
    for (const client of [first, second]) expect((await client.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });
  afterEach(() => shop.close());

  it('shows today by itself: time, receipt, items, total, how it was paid and who sold it', async () => {
    past('2026-01-05T10:00:00.000Z');
    const sale = await sell(first, 2);
    const { status, body } = await history(manager);
    expect(status).toBe(200);
    expect(body).toMatchObject({ today: today(), from: today(), to: today(), count: 1, more: false });
    expect(body.sales).toEqual([{
      saleId: sale.saleId,
      receiptNumber: sale.receiptNumber,
      createdAt: expect.stringContaining(today()),
      customer: null,
      items: [{ name: 'WATER', quantity: 2 }],
      total: 300,
      received: 300,
      unconfirmed: 0,
      outstanding: 0,
      payments: [{ label: 'Cash', amount: 300, status: 'confirmed' }],
      cashierName: 'Cashier 1',
      tillName: 'TILL-1',
      state: 'completed',
      givenBack: 0,
    }]);
  });

  it('a cashier gets only their own sales, and asking for somebody else is refused', async () => {
    const own = await sell(first);
    const other = await sell(second);
    expect((await history(first)).body).toMatchObject({ count: 1, sales: [{ saleId: own.saleId }] });
    expect((await history(second)).body).toMatchObject({ count: 1, sales: [{ saleId: other.saleId }] });
    // Neither by receipt number, nor by naming the cashier, nor by going on after that sale.
    for (const sale of (await history(first, { receipt: other.receiptNumber })).body.sales) expect(sale.cashierName).toBe('Cashier 1');
    const asked = await history(first, { cashier: shop.tills[1]!.cashier.user_id });
    expect([asked.status, asked.body.sales]).toEqual([403, undefined]);
    expect((await history(first, { after: other.saleId })).status).toBe(400);
    // The names of the staff are for the managers' filter.
    expect((await history(first)).body.cashiers).toBeUndefined();
    const nobody = new TillClient(shop.base, shop.tills[0]!.credential);
    expect((await history(nobody)).status).toBe(401);
  });

  it('managers and admins get everybody\'s, and can choose one cashier', async () => {
    const one = await sell(first);
    const two = await sell(second);
    const admin = await new TillClient(shop.base, shop.tills[2]!.credential).login(shop.admin.user_id, PINS.admin);
    for (const client of [manager, admin]) {
      const { body } = await history(client);
      expect(body.sales.map((s: any) => s.saleId)).toEqual([two.saleId, one.saleId]);
      expect(body.cashiers).toContainEqual({ userId: shop.tills[1]!.cashier.user_id, fullName: 'Cashier 2' });
      expect(JSON.stringify(body)).not.toMatch(/pin|hash/i);
      expect((await history(client, { cashier: shop.tills[1]!.cashier.user_id })).body).toMatchObject({ count: 1, sales: [{ saleId: two.saleId }] });
    }
  });

  it('MoMo that nobody has confirmed is marked, and not counted as received', async () => {
    const sale = await sell(first, 4, [{ method: 'cash', amount: 200 }, { method: 'momo_mtn', amount: 400, reference: 'MP-HIST-1' }]);
    const row = async () => (await history(first)).body.sales[0];
    expect(await row()).toMatchObject({
      total: 600, received: 200, unconfirmed: 400, outstanding: 0,
      payments: [{ label: 'Cash', amount: 200, status: 'confirmed' }, { label: 'MTN MoMo', amount: 400, status: 'pending' }],
    });
    const { payment_id: id } = shop.db.prepare("SELECT payment_id FROM payments WHERE sale_id = ? AND status = 'pending'").get(sale.saleId) as { payment_id: string };
    expect((await manager.call('POST', `/api/payments/${id}/not-received`, { approval: { approverId: shop.manager.user_id, pin: PINS.manager, reason: 'never came' } })).status).toBe(200);
    expect(await row()).toMatchObject({ total: 600, received: 200, unconfirmed: 0, outstanding: 400, payments: [{}, { label: 'MTN MoMo', status: 'failed' }] });
  });

  it('says what was given back: a part, everything, or the sale was voided', async () => {
    const part = await sell(first, 3);
    const all = await sell(first, 2);
    await refund(part.saleId, 1);
    await refund(all.saleId, 2);
    const voided = past(new Date().toISOString());
    voidSale(shop.db, { deviceId: shop.tills[0]!.deviceId, saleId: voided.sale_id, userId: shop.manager.user_id, reason: 'rung up twice' });
    const { body } = await history(manager);
    const states = Object.fromEntries(body.sales.map((s: any) => [s.receiptNumber, [s.state, s.givenBack]]));
    // The refunds and the void themselves aren't sales: only the three sales are in the list.
    expect(states).toEqual({
      [part.receiptNumber]: ['partly_refunded', 150],
      [all.receiptNumber]: ['refunded', 300],
      [voided.receipt_number]: ['voided', 0],
    });
    expect(body.count).toBe(3);
  });

  it('finds sales by day, receipt number and way of paying', async () => {
    const january = past('2026-01-05T23:59:59.999Z');
    past('2026-01-06T00:00:00.000Z');
    expect(await receipts(manager, { from: '2026-01-05', to: '2026-01-05' })).toEqual([january.receipt_number]);
    expect((await history(manager, { from: '2026-01-05', to: '2026-01-06' })).body.count).toBe(2);
    expect((await history(manager, { from: '2026-01-05' })).body).toMatchObject({ from: '2026-01-05', to: today(), count: 2 });

    const paidCash = await sell(first);
    const paidMomo = await sell(first, 1, [{ method: 'momo_telecel', amount: 150, reference: 'TC-HIST-1' }]);
    const both = await sell(first, 2, [{ method: 'cash', amount: 100 }, { method: 'momo_mtn', amount: 200, reference: 'MP-HIST-2' }]);
    expect(await receipts(manager, { method: 'cash' })).toEqual([both.receiptNumber, paidCash.receiptNumber]);
    expect(await receipts(manager, { method: 'mobile_money' })).toEqual([both.receiptNumber, paidMomo.receiptNumber]);
    expect(await receipts(manager, { method: 'card' })).toEqual([]);
    expect(await receipts(manager, { receipt: paidMomo.receiptNumber })).toEqual([paidMomo.receiptNumber]);
    expect(await receipts(manager, { receipt: paidMomo.receiptNumber.slice(-3), method: 'mobile_money' })).toEqual([paidMomo.receiptNumber]);
    // What somebody types is text to look for, not a pattern.
    expect(await receipts(manager, { receipt: '%' })).toEqual([]);
  });

  it('what makes no sense is refused in plain words', async () => {
    const errors = [
      [{ from: '2026-13-01' }, 'from must be a date like 2027-01-31'],
      [{ to: 'yesterday' }, 'to must be a date like 2027-01-31'],
      [{ from: '2026-01-06', to: '2026-01-05' }, 'The first day is after the last day.'],
      [{ method: 'beads' }, "unknown payment method 'beads'"],
      [{ receipt: '1'.repeat(65) }, 'search for at most 64 characters of a receipt number'],
      [{ after: 'nothing' }, 'That sale is not in this list. Search again.'],
    ] as const;
    for (const [query, error] of errors) expect(await history(manager, query)).toEqual({ status: 400, body: { error } });
  });

  it('50 at a time, newest first, and a sale made meanwhile moves nothing', async () => {
    const at = '2026-02-02T10:00:00.000Z'; // all in the same moment: the order still holds
    const made = Array.from({ length: 120 }, () => past(at).receipt_number).reverse();
    const day = { from: '2026-02-02', to: '2026-02-02' };
    const one = (await history(manager, day)).body;
    expect([one.count, one.more, one.sales.length]).toEqual([120, true, 50]);
    past(at);
    const two = (await history(manager, { ...day, after: one.sales[49].saleId })).body;
    const three = (await history(manager, { ...day, after: two.sales[49].saleId })).body;
    expect([two.more, three.more, three.sales.length]).toEqual([true, false, 20]);
    expect([one, two, three].flatMap((page) => page.sales.map((s: any) => s.receiptNumber))).toEqual(made);
  });

  it('a sale is refunded in full only when every item came back, also one that cost nothing', async () => {
    const free = (quantity: number) => checkout(shop.db, {
      deviceId: shop.tills[0]!.deviceId, cashierId: shop.manager.user_id,
      lines: [{ productId: water(), quantity: 2 }, { productId: shop.products.lastOne.product_id, quantity, discount: 10_000 * quantity }],
    }).sale;
    const sale = free(1);
    shop.db.prepare("INSERT INTO payments (payment_id, sale_id, method, amount, status, idempotency_key, created_at, updated_at) VALUES ('p-free', ?, 'cash', 300, 'confirmed', 'k-free', ?, ?)").run(sale.sale_id, sale.created_at, sale.created_at);
    await refund(sale.sale_id, 2);
    const row = async () => (await history(manager)).body.sales.find((s: any) => s.saleId === sale.sale_id);
    expect(await row()).toMatchObject({ state: 'partly_refunded', givenBack: 300 });
  });

  it('with 60,000 sales it answers fast: the tills wait for the till server meanwhile', async () => {
    const { db, tills } = shop;
    const numbers = 'WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60000)';
    const day = "'2026-03-0' || (1 + i % 9) || 'T10:00:00.000Z'";
    db.exec('BEGIN');
    db.prepare(`${numbers} INSERT INTO sales (sale_id, device_id, receipt_number, cashier_id, subtotal, total, status, created_at)
      SELECT 'many-' || i, ?, 'M-' || i, ?, 150, 150, CASE WHEN i % 9 = 0 THEN 'refunded' ELSE 'completed' END, ${day} FROM n`).run(tills[0]!.deviceId, tills[0]!.cashier.user_id);
    db.exec(`${numbers} INSERT INTO payments (payment_id, sale_id, method, amount, status, idempotency_key, created_at, updated_at)
      SELECT 'pay-' || i, 'many-' || i, 'cash', 150, 'confirmed', 'key-' || i, ${day}, ${day} FROM n`);
    db.exec('COMMIT');
    for (const query of [{ from: '2026-03-01', to: '2026-03-01' }, { from: '2026-01-01' }] as Array<Record<string, string>>) {
      const took: number[] = [];
      for (let i = 0; i < 3 && !(Math.min(...took) < 2_500); i += 1) {
        const started = performance.now();
        // Without the network: filling the table takes so long that an idle connection is closed.
        expect(salesHistory(db, { userId: tills[0]!.cashier.user_id, role: 'cashier' }, new URLSearchParams(query)).sales).toHaveLength(50);
        took.push(performance.now() - started);
      }
      // It was 7 seconds, and is a fraction of one. The best of three: a busy PC is no fault of the query.
      expect(Math.min(...took)).toBeLessThan(2_500);
    }
  }, 60_000);

  it('a last day far ahead, and a day that does not exist', async () => {
    const sale = await sell(first);
    expect(await receipts(manager, { to: '9999-12-31' })).toEqual([sale.receiptNumber]);
    expect(await history(manager, { from: '2026-02-30' })).toEqual({ status: 400, body: { error: 'from must be a date like 2027-01-31' } });
  });

  it('a full refund from before the till kept which items came back is a full refund', async () => {
    const sale = await sell(first, 2);
    await refund(sale.saleId, 2);
    shop.db.exec('DELETE FROM refund_lines');
    expect((await history(manager)).body.sales[0]).toMatchObject({ state: 'refunded', givenBack: 300 });
  });

  it('its figures are those of the sales report, and reading changes nothing', async () => {
    const sale = await sell(first, 3, [{ method: 'cash', amount: 50 }, { method: 'momo_at', amount: 400, reference: 'AT-HIST-1' }]);
    await sell(second, 2);
    const changes = () => (shop.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const before = changes();
    const listed = (await history(manager)).body.sales;
    expect(changes()).toBe(before);
    const report = (await manager.call('GET', `/api/reports/sales?from=${today()}&to=${today()}`)).body;
    const figures = (rows: any[]) => rows.map((s) => [s.receiptNumber, s.total, s.received, s.unconfirmed, s.outstanding]);
    expect(figures(listed)).toEqual(figures(report.sales));
    expect(listed.reduce((sum: number, s: any) => sum + s.received, 0)).toBe(report.totals.received);
    expect(listed.find((s: any) => s.saleId === sale.saleId).received).toBe(50);
  });
});
