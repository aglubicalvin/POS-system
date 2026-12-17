import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakePrinter } from './helpers/fake-printer.ts';
import { count, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Cash-up: the cashier counts the drawer by note and coin, blind (the till
 * does not show what it expects until the count is in). A difference over the
 * shop's limit needs a manager PIN and a note. Every shift gets a Z-report:
 * sales by method, refunds, unconfirmed MoMo, and the variance.
 */

describe('cash-up and the Z-report', () => {
  let shop: Shop;
  let printer: FakePrinter;
  let cashier: TillClient;
  let manager: TillClient;
  let admin: TillClient;

  beforeEach(async () => {
    printer = await new FakePrinter().start();
    shop = await startShop({}, { shopName: 'Kwame Electricals', printers: () => ({ 'TILL-1': { type: 'network', host: '127.0.0.1', port: printer.port } }) });
    const credential = shop.tills[0]!.credential;
    cashier = await new TillClient(shop.base, credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    manager = await new TillClient(shop.base, credential).login(shop.manager.user_id, PINS.manager);
    admin = await new TillClient(shop.base, credential).login(shop.admin.user_id, PINS.admin);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
    await printer.stop();
  });

  const water = () => shop.products.water.product_id;
  const approval = (reason: string) => ({ approverId: shop.manager.user_id, pin: PINS.manager, reason });

  /** Cash 3.00 (+ the 50.00 float), MTN MoMo 1.50 unconfirmed, card 1.50, and a 1.50 cash refund: 51.50 expected. */
  async function aDayOfTrading() {
    const cash = await cashier.call('POST', '/api/checkout', { lines: [{ productId: water(), quantity: 2 }], payments: [{ method: 'cash', amount: 300 }] });
    await cashier.call('POST', '/api/checkout', { lines: [{ productId: water(), quantity: 1 }], payments: [{ method: 'momo_mtn', amount: 150, reference: 'MP-Z-1' }] });
    await cashier.call('POST', '/api/checkout', { lines: [{ productId: water(), quantity: 1 }], payments: [{ method: 'card', amount: 150, reference: 'AUTH-Z-1' }] });
    const items = (await cashier.call('GET', `/api/sales/${cash.body.saleId}`)).body.items;
    const refund = await cashier.call('POST', `/api/sales/${cash.body.saleId}/refund`, {
      lines: [{ itemId: items[0].itemId, quantity: 1 }],
      refundMethod: 'cash',
      approval: approval('leaking'),
    });
    expect(refund.status).toBe(201);
  }

  it('the count by note and coin is added up, kept with the shift, and the Z-report shows the day', async () => {
    await aDayOfTrading();
    // 51.50 = 2 x 20 + 1 x 10 + 1 x 1 cedi + 1 x 50 pesewas
    const closed = await cashier.call('POST', '/api/shift/close', { denominations: { '2000': 2, '1000': 1, '100': 1, '50': 1 } });
    expect(closed.status).toBe(200);
    expect(closed.body).toMatchObject({ cashCount: 5_150, expectedCash: 5_150, variance: 0 });

    const z = await cashier.call('GET', `/api/shifts/${closed.body.shiftId}/z-report`);
    expect(z.status).toBe(200);
    expect(z.body).toMatchObject({
      tillName: 'TILL-1',
      cashierName: 'Cashier 1',
      openingFloat: 5_000,
      sales: { count: 3, total: 600 },
      received: [
        { label: 'Card', amount: 150 },
        { label: 'Cash', amount: 300 },
      ],
      unconfirmedMomo: { count: 1, amount: 150 },
      notReceived: { count: 0, amount: 0 },
      refunds: { count: 1, total: 150, paidOut: [{ label: 'Cash', amount: 150 }] },
      expectedCash: 5_150,
      counted: 5_150,
      variance: 0,
      approvedBy: null,
    });
    expect(z.body.denominations).toEqual([
      { value: 2000, count: 2, amount: 4_000 },
      { value: 1000, count: 1, amount: 1_000 },
      { value: 100, count: 1, amount: 100 },
      { value: 50, count: 1, amount: 50 },
    ]);
  });

  it('a count that does not add up, an unknown note, or a broken count is refused and the shift stays open', async () => {
    const tries = [
      { denominations: { '2000': 2 }, cashCount: 4_100 },
      { denominations: { '30000': 1 } },
      { denominations: { '2000': -1 } },
      { denominations: { '2000': 1.5 } },
      { denominations: [2000] },
      {},
    ];
    const messages = [];
    for (const body of tries) {
      const reply = await cashier.call('POST', '/api/shift/close', body);
      expect(reply.status).toBe(400);
      messages.push(reply.body.error);
    }
    expect(messages[0]).toMatch(/the notes and coins add up to GHS 40\.00, not GHS 41\.00/);
    expect(messages[1]).toMatch(/GHS 300\.00 is not a Ghana cedi note or coin/);
    expect((await cashier.call('GET', '/api/shift')).body.shiftId).toBeTruthy();
    expect(count(shop.db, 'cash_counts')).toBe(0);
  });

  it('blind count: a difference over the limit needs a manager PIN and a note, and the till does not reveal the expected amount', async () => {
    await aDayOfTrading();
    const short = await cashier.call('POST', '/api/shift/close', { denominations: { '2000': 2 } });
    expect(short.status).toBe(403);
    expect(short.body.code).toBe('approval_required');
    expect(JSON.stringify(short.body)).not.toMatch(/5150|51\.50|expected/i);

    const approved = await cashier.call('POST', '/api/shift/close', { denominations: { '2000': 2 }, approval: approval('GHS 11.50 short, cashier recounted twice') });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ cashCount: 4_000, expectedCash: 5_150, variance: -1_150, approvedBy: shop.manager.user_id });
    const z = (await manager.call('GET', `/api/shifts/${approved.body.shiftId}/z-report`)).body;
    expect(z).toMatchObject({ variance: -1_150, approvedBy: 'Kofi Manager', note: 'GHS 11.50 short, cashier recounted twice' });
  });

  it('the variance limit is a shop setting: an admin or manager changes it (logged), a cashier cannot', async () => {
    expect((await cashier.call('GET', '/api/settings')).body).toMatchObject({ cashVarianceLimit: 500 });
    expect((await cashier.call('POST', '/api/settings/cash-variance-limit', { limit: 5_000 })).status).toBe(403);
    expect((await admin.call('POST', '/api/settings/cash-variance-limit', { limit: -1 })).status).toBe(400);
    expect((await admin.call('POST', '/api/settings/cash-variance-limit', { limit: 2_000 })).body).toEqual({ cashVarianceLimit: 2_000 });
    const logged = shop.db.prepare("SELECT details FROM audit_log WHERE action = 'setting.changed'").get() as { details: string };
    expect(JSON.parse(logged.details)).toMatchObject({ key: 'cash_variance_limit', oldValue: 500, newValue: 2_000 });

    // 10.00 short is now within the limit: no PIN needed.
    const closed = await cashier.call('POST', '/api/shift/close', { cashCount: 4_000 });
    expect(closed.status).toBe(200);
    expect(closed.body.variance).toBe(-1_000);
  });

  it('who may see a Z-report: the cashier of the shift and managers; not another cashier; only once the shift is closed', async () => {
    const shiftId = (await cashier.call('GET', '/api/shift')).body.shiftId;
    expect((await manager.call('GET', `/api/shifts/${shiftId}/z-report`)).status).toBe(409);
    await cashier.call('POST', '/api/shift/close', { cashCount: 5_000 });
    const other = await new TillClient(shop.base, shop.tills[1]!.credential).login(shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    expect((await other.call('GET', `/api/shifts/${shiftId}/z-report`)).status).toBe(403);
    expect((await manager.call('GET', `/api/shifts/${shiftId}/z-report`)).status).toBe(200);
    expect((await cashier.call('GET', '/api/shift')).body.lastClosedShiftId).toBe(shiftId);
  });

  it('the Z-report prints on this till', async () => {
    await aDayOfTrading();
    const closed = await cashier.call('POST', '/api/shift/close', { cashCount: 5_150 });
    const printed = await cashier.call('POST', `/api/shifts/${closed.body.shiftId}/z-report/print`);
    expect(printed.status).toBe(200);
    const text = printer.text(0);
    expect(text).toContain('Z-REPORT');
    expect(text).toContain('KWAME ELECTRICALS');
    expect(text).toMatch(/Sales \(3\) {2,}GHS 6\.00/);
    expect(text).toMatch(/Refunds \(1\) {2,}-GHS 1\.50/);
    expect(text).toMatch(/Unconfirmed MoMo \(1\) {2,}GHS 1\.50/);
    expect(text).toMatch(/Expected cash {2,}GHS 51\.50/);
    expect(text).toMatch(/Counted {2,}GHS 51\.50/);
    expect(text).toMatch(/Variance {2,}GHS 0\.00/);
  });
});
