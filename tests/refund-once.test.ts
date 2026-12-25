import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectedCash } from '../src/domain/shifts.ts';
import { count, onHand, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * A refund is recorded once, however often it is sent. The till says how many
 * refunds of the sale the cashier sees (`refundsSeen`); when the sale has another
 * number, nothing is recorded. It also gives the refund its id, and the sale lists
 * each refund with its id and what to give back: that is how the till finds out
 * about a refund whose answer got lost.
 * Amounts in pesewas: a bottle of water is GHS 1.50 (150).
 */
const WRITES = ['sales', 'sale_items', 'payments', 'stock_movements', 'audit_log', 'outbox', 'approvals', 'refund_lines'];

describe('a refund sent more than once', () => {
  let shop: Shop;
  let cashier: TillClient;
  let water: string;

  beforeEach(async () => {
    shop = await startShop();
    water = shop.products.water.product_id;
    cashier = await loginAt(0, shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
  });

  const loginAt = (till: number, userId: string, pin: string) => new TillClient(shop.base, shop.tills[till]!.credential).login(userId, pin);
  const approval = (changes: Record<string, unknown> = {}) => ({ approverId: shop.manager.user_id, pin: PINS.manager, reason: 'customer returned it', ...changes });
  const writes = () => WRITES.map((table) => count(shop.db, table));
  const refunds = () => (shop.db.prepare("SELECT COUNT(*) AS n FROM sales WHERE kind = 'refund'").get() as { n: number }).n;
  const drawer = async () => expectedCash(shop.db, (await cashier.call('GET', '/api/shift')).body.shiftId as string);

  /** Sell `quantity` bottles for cash; how the till asks for some of them back. */
  async function sell(quantity: number) {
    const sold = await cashier.call('POST', '/api/checkout', { lines: [{ productId: water, quantity }], paymentMethod: 'cash' });
    expect(sold.status).toBe(201);
    const saleId = sold.body.saleId as string;
    const detail = await cashier.call('GET', `/api/sales/${saleId}`);
    const itemId = (detail.body.items as any[])[0].itemId as string;
    const refund = (refundsSeen: unknown, bottles = 1, changes: Record<string, unknown> = {}) => ({
      refundId: randomUUID(),
      refundsSeen,
      payouts: [{ refundMethod: 'cash', amount: 150 * bottles }],
      approval: approval(),
      lines: [{ itemId, quantity: bottles }],
      ...changes,
    });
    const listed = async () => (await cashier.call('GET', `/api/sales/${saleId}`)).body.refunds as any[];
    return { saleId, listed, path: `/api/sales/${saleId}/refund`, refund };
  }

  it('is recorded once: sent again, nothing is added', async () => {
    const sale = await sell(3);
    const [cash, stock] = [await drawer(), onHand(shop.db, water)];
    const body = sale.refund(0);
    expect((await cashier.call('POST', sale.path, body)).status).toBe(201);
    const written = writes();

    const again = await cashier.call('POST', sale.path, body);
    expect([again.status, again.body.code]).toEqual([409, 'sale_changed']);
    expect(writes()).toEqual(written);
    expect(refunds()).toBe(1);
    expect(await drawer()).toBe(cash - 150);
    expect(onHand(shop.db, water)).toBe(stock + 1);
  });

  it('is recorded once when three arrive together', async () => {
    const sale = await sell(3);
    const replies = await Promise.all([1, 2, 3].map(() => cashier.call('POST', sale.path, sale.refund(0))));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(refunds()).toBe(1);
  });

  it('has the id the till gave it, and the sale lists it with what to give back', async () => {
    const sale = await sell(3);
    const body = sale.refund(0, 2);
    const given = await cashier.call('POST', sale.path, body);
    expect(given.status).toBe(201);
    expect(given.body).toMatchObject({ refundSaleId: body.refundId, refundedTotal: 300, payouts: [{ refundMethod: 'cash', amount: 300, reference: null }] });
    expect(await sale.listed()).toEqual([expect.objectContaining({ ...given.body, total: 300, reason: 'customer returned it' })]);
  });

  it('a refund split over two ways of paying is listed in full', async () => {
    const sold = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water, quantity: 2 }],
      payments: [{ method: 'cash', amount: 100 }, { method: 'card', amount: 200, reference: 'AUTH-ONCE-1' }],
    });
    expect(sold.status).toBe(201);
    const payouts = [{ refundMethod: 'cash', amount: 100 }, { refundMethod: 'card', amount: 200, reference: 'RF-ONCE-1' }];
    const given = await cashier.call('POST', `/api/sales/${sold.body.saleId}/void`, { refundId: randomUUID(), refundsSeen: 0, payouts, approval: approval() });
    expect(given.status).toBe(201);
    const detail = await cashier.call('GET', `/api/sales/${sold.body.saleId}`);
    expect(detail.body.refunds[0].payouts).toEqual([{ refundMethod: 'cash', amount: 100, reference: null }, payouts[1]]);
  });

  it('is told that the sale has changed before anything else: nothing left to void, the shift closed, a wrong PIN', async () => {
    const sale = await sell(2);
    const body = { refundId: randomUUID(), refundsSeen: 0, payouts: [{ refundMethod: 'cash', amount: 300 }], approval: approval() };
    expect((await cashier.call('POST', `/api/sales/${sale.saleId}/void`, body)).status).toBe(201);
    expect((await cashier.call('POST', '/api/shift/close', { cashCount: await drawer() })).status).toBe(200);
    const written = writes();
    for (const [path, again] of [
      [`/api/sales/${sale.saleId}/void`, body],
      [sale.path, sale.refund(0, 1, { approval: approval({ pin: '0000' }) })],
    ] as const) {
      const refused = await cashier.call('POST', path, again);
      expect([refused.status, refused.body.code]).toEqual([409, 'sale_changed']);
    }
    expect(writes()).toEqual(written);
  });

  it('after a refund from another till or window nothing is recorded until the cashier has seen it', async () => {
    const sale = await sell(4);
    const elsewhere = await loginAt(1, shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    const otherWindow = await loginAt(0, shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await elsewhere.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
    expect((await elsewhere.call('POST', sale.path, sale.refund(0))).status).toBe(201);
    const written = writes();
    for (const till of [cashier, otherWindow]) {
      const refused = await till.call('POST', sale.path, sale.refund(0));
      expect([refused.status, refused.body.code]).toEqual([409, 'sale_changed']);
    }
    expect(writes()).toEqual(written);
    expect((await cashier.call('POST', sale.path, sale.refund(1))).status).toBe(201);
    expect(refunds()).toBe(2);
  });

  it('refunds on purpose, each asked for with the earlier ones in sight, are all recorded', async () => {
    const sale = await sell(3);
    for (const seen of [0, 1, 2]) expect((await cashier.call('POST', sale.path, sale.refund(seen))).status).toBe(201);
    expect(refunds()).toBe(3);
    const other = await sell(1);
    expect((await cashier.call('POST', other.path, other.refund(0))).status).toBe(201);
  });

  it('a refused refund changes nothing: corrected, it goes through', async () => {
    const sale = await sell(3);
    expect((await cashier.call('POST', sale.path, sale.refund(0, 1, { approval: approval({ pin: '0000' }) }))).status).toBe(403);
    expect((await cashier.call('POST', sale.path, sale.refund(0, 9))).status).toBe(400);
    expect(refunds()).toBe(0);
    expect((await cashier.call('POST', sale.path, sale.refund(0))).status).toBe(201);
    expect(refunds()).toBe(1);
  });

  it('a number of refunds or an id that cannot be right is refused, and an id already used records nothing', async () => {
    const [sale, other] = [await sell(3), await sell(3)];
    const used = other.refund(0);
    expect((await cashier.call('POST', other.path, used)).status).toBe(201);
    const written = writes();
    for (const seen of [-1, 0.5, '0', null, {}]) {
      expect([seen, (await cashier.call('POST', sale.path, sale.refund(seen))).status]).toEqual([seen, 400]);
    }
    for (const refundId of ['', 'x', 5, null, {}, `${randomUUID()} `]) {
      expect([refundId, (await cashier.call('POST', sale.path, sale.refund(0, 1, { refundId }))).status]).toEqual([refundId, 400]);
    }
    // More than there are: the till shows a sale from before a backup was restored.
    expect((await cashier.call('POST', sale.path, sale.refund(1))).body.code).toBe('sale_changed');
    expect((await cashier.call('POST', sale.path, sale.refund(0, 1, { refundId: used.refundId }))).status).toBeGreaterThanOrEqual(400);
    expect(writes()).toEqual(written);
  });
});
