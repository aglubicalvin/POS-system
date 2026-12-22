import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSupplier, receiveGoods } from '../src/domain/inventory.ts';
import { createProduct } from '../src/domain/products.ts';
import { refundSale, SaleError } from '../src/domain/sales.ts';
import { count, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Refunds to MoMo per network. Every refund method is one payment channel:
 * cash, card, bank transfer, MoMo MTN, MoMo Telecel, MoMo AT. A generic
 * `mobile_money` payout is the sale's one confirmed MoMo network; the parts of
 * a refund on one channel, plus what that channel already gave back, never go
 * over what the sale received on it (confirmed only). Amounts in pesewas.
 *
 * Products: CASE GHS 2.50, CAP GHS 0.50, PEN GHS 1.00.
 */

const WRITES = ['sales', 'sale_items', 'payments', 'stock_movements', 'audit_log', 'outbox', 'approvals', 'refund_lines', 'refund_details'];

describe('refunds to MoMo are capped per network', () => {
  let shop: Shop;
  let cashier: TillClient;
  let cashier2: TillClient;
  let manager: TillClient;
  const ids: Record<string, string> = {};

  beforeEach(async () => {
    shop = await startShop();
    const deviceId = shop.tills[0]!.deviceId;
    for (const [sku, price] of [['CASE', 250], ['CAP', 50], ['PEN', 100]] as const) {
      ids[sku] = createProduct(shop.db, { deviceId, sku, name: sku, unitPrice: price, costPrice: price / 2, taxRateBp: 0 }).product_id;
    }
    const supplier = createSupplier(shop.db, { deviceId, name: 'Phone Bits' });
    receiveGoods(shop.db, {
      deviceId,
      supplierId: supplier.supplier_id,
      receivedBy: shop.manager.user_id,
      reference: 'GRN-MOMO-1',
      lines: Object.values(ids).map((productId) => ({ productId, quantity: 50, unitCost: 25 })),
    });
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    cashier2 = await new TillClient(shop.base, shop.tills[1]!.credential).login(shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    manager = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
    expect((await cashier2.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
  });

  const approval = () => ({ approverId: shop.manager.user_id, pin: PINS.manager, reason: 'customer returned it' });
  const writes = () => WRITES.map((table) => count(shop.db, table));
  const momoBack = (saleId: string) =>
    (shop.db
      .prepare(
        `SELECT COALESCE(SUM(p.amount), 0) AS n FROM payments p JOIN sales r ON r.sale_id = p.sale_id
          WHERE r.original_sale_id = ? AND r.kind = 'refund' AND p.method = 'mobile_money'`,
      )
      .get(saleId) as { n: number }).n;

  /** Sell, confirm every MoMo part, and return the sale with its line ids by SKU. */
  async function sell(lines: Array<[string, number]>, payments: unknown[]) {
    const sold = await cashier.call('POST', '/api/checkout', {
      lines: lines.map(([sku, quantity]) => ({ productId: ids[sku], quantity })),
      payments,
    });
    expect(sold.status).toBe(201);
    const saleId = sold.body.saleId as string;
    const pending = shop.db
      .prepare("SELECT payment_id FROM payments WHERE sale_id = ? AND method = 'mobile_money' AND status = 'pending'")
      .all(saleId) as Array<{ payment_id: string }>;
    for (const p of pending) {
      const confirmed = await manager.call('POST', `/api/payments/${p.payment_id}/confirm`, { approval: { ...approval(), reason: 'checked MoMo' } });
      expect(confirmed.status).toBe(200);
    }
    const detail = await cashier.call('GET', `/api/sales/${saleId}`);
    const items: Record<string, string> = {};
    for (const item of detail.body.items as any[]) items[item.sku] = item.itemId;
    return { saleId, items };
  }

  const refund = (till: TillClient, saleId: string, lines: Array<[string, number]>, payouts: unknown[]) =>
    till.call('POST', `/api/sales/${saleId}/refund`, {
      lines: lines.map(([itemId, quantity]) => ({ itemId, quantity })),
      payouts,
      approval: approval(),
    });

  /** The reviewer's sale: GHS 1.00 cash + GHS 2.00 confirmed MTN MoMo, for a CASE (2.50) and a CAP (0.50). */
  const reviewerSale = () =>
    sell([['CASE', 1], ['CAP', 1]], [
      { method: 'cash', amount: 100 },
      { method: 'momo_mtn', amount: 200, reference: 'MP-REVIEW-1' },
    ]);

  it('API: the reviewer case, 2.00 generic MoMo + 0.50 MTN MoMo for a 2.50 item, is refused and writes nothing', async () => {
    const sale = await reviewerSale();
    const before = writes();
    const reply = await refund(cashier, sale.saleId, [[sale.items.CASE!, 1]], [
      { refundMethod: 'mobile_money', amount: 200, reference: 'RF-GEN-1' },
      { refundMethod: 'momo_mtn', amount: 50, reference: 'RF-MTN-1' },
    ]);
    expect(reply.status).toBe(400);
    expect(reply.body.error).toMatch(/MoMo \(MTN\)/);
    expect(writes()).toEqual(before);
    expect(momoBack(sale.saleId)).toBe(0);
  });

  it('domain: the reviewer case is refused by refundSale and writes nothing', async () => {
    const sale = await reviewerSale();
    const before = writes();
    expect(() =>
      refundSale(shop.db, {
        deviceId: shop.tills[0]!.deviceId,
        saleId: sale.saleId,
        userId: shop.manager.user_id,
        reason: 'customer returned it',
        lines: [{ itemId: sale.items.CASE!, quantity: 1 }],
        refundMethods: [
          { method: 'mobile_money', provider: null, amount: 200, reference: 'RF-GEN-D' },
          { method: 'mobile_money', provider: 'manual:mtn', amount: 50, reference: 'RF-MTN-D' },
        ],
      }),
    ).toThrow(SaleError);
    expect(writes()).toEqual(before);
  });

  it('a generic MoMo payout goes to the sale\'s one MoMo network and is capped by it', async () => {
    const sale = await reviewerSale();
    const before = writes();
    const tooMuch = await refund(cashier, sale.saleId, [[sale.items.CASE!, 1]], [
      { refundMethod: 'mobile_money', amount: 250, reference: 'RF-GEN-2' },
    ]);
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toMatch(/only GHS 2\.00 can still be refunded to MoMo \(MTN\)/);
    expect(writes()).toEqual(before);

    const ok = await refund(cashier, sale.saleId, [[sale.items.CASE!, 1]], [
      { refundMethod: 'mobile_money', amount: 200, reference: 'RF-GEN-3' },
      { refundMethod: 'cash', amount: 50 },
    ]);
    expect(ok.status).toBe(201);
    const recorded = shop.db
      .prepare("SELECT provider, amount FROM payments WHERE sale_id = ? AND method = 'mobile_money'")
      .all(ok.body.refundSaleId);
    expect(recorded).toEqual([{ provider: 'manual:mtn', amount: 200 }]);
  });

  it('two parts on the same MoMo network are refused and write nothing', async () => {
    const sale = await reviewerSale();
    const before = writes();
    const reply = await refund(cashier, sale.saleId, [[sale.items.CASE!, 1]], [
      { refundMethod: 'momo_mtn', amount: 150, reference: 'RF-MTN-2A' },
      { refundMethod: 'momo_mtn', amount: 100, reference: 'RF-MTN-2B' },
    ]);
    expect(reply.status).toBe(400);
    expect(reply.body.error).toMatch(/MoMo \(MTN\)/);
    expect(writes()).toEqual(before);
  });

  it('Telecel and AT are not interchangeable', async () => {
    const sale = await sell([['PEN', 3]], [{ method: 'momo_telecel', amount: 300, reference: 'MP-TEL-1' }]);
    const before = writes();
    const toAt = await refund(cashier, sale.saleId, [[sale.items.PEN!, 1]], [
      { refundMethod: 'momo_at', amount: 100, reference: 'RF-AT-1' },
    ]);
    expect(toAt.status).toBe(400);
    expect(toAt.body.error).toMatch(/not paid by MoMo \(AT\)/);
    expect(writes()).toEqual(before);
    const toTelecel = await refund(cashier, sale.saleId, [[sale.items.PEN!, 1]], [
      { refundMethod: 'momo_telecel', amount: 100, reference: 'RF-TEL-1' },
    ]);
    expect(toTelecel.status).toBe(201);
  });

  it('a generic MoMo payout is refused when the sale was paid on two MoMo networks, or on none', async () => {
    const twoNetworks = await sell([['PEN', 3]], [
      { method: 'momo_mtn', amount: 150, reference: 'MP-TWO-1' },
      { method: 'momo_telecel', amount: 150, reference: 'MP-TWO-2' },
    ]);
    const cashOnly = await sell([['PEN', 1]], [{ method: 'cash', amount: 100 }]);
    const before = writes();

    const ambiguous = await refund(cashier, twoNetworks.saleId, [[twoNetworks.items.PEN!, 1]], [
      { refundMethod: 'mobile_money', amount: 100, reference: 'RF-GEN-4' },
    ]);
    expect(ambiguous.status).toBe(400);
    expect(ambiguous.body.error).toMatch(/more than one MoMo network/);

    const none = await refund(cashier, cashOnly.saleId, [[cashOnly.items.PEN!, 1]], [
      { refundMethod: 'mobile_money', amount: 100, reference: 'RF-GEN-5' },
    ]);
    expect(none.status).toBe(400);
    expect(none.body.error).toMatch(/not paid by MoMo/);
    expect(writes()).toEqual(before);

    // Naming the network works.
    const named = await refund(cashier, twoNetworks.saleId, [[twoNetworks.items.PEN!, 1]], [
      { refundMethod: 'momo_telecel', amount: 100, reference: 'RF-TEL-2' },
    ]);
    expect(named.status).toBe(201);
  });

  it('earlier partial refunds count against the network, whichever name they were sent under', async () => {
    const sale = await sell([['PEN', 4]], [
      { method: 'cash', amount: 200 },
      { method: 'momo_mtn', amount: 200, reference: 'MP-PART-1' },
    ]);
    expect((await refund(cashier, sale.saleId, [[sale.items.PEN!, 1]], [
      { refundMethod: 'mobile_money', amount: 100, reference: 'RF-PART-1' },
    ])).status).toBe(201);
    expect((await refund(cashier, sale.saleId, [[sale.items.PEN!, 1]], [
      { refundMethod: 'momo_mtn', amount: 100, reference: 'RF-PART-2' },
    ])).status).toBe(201);
    const before = writes();
    for (const refundMethod of ['mobile_money', 'momo_mtn']) {
      const third = await refund(cashier, sale.saleId, [[sale.items.PEN!, 1]], [{ refundMethod, amount: 100, reference: 'RF-PART-3' }]);
      expect(third.status).toBe(400);
      expect(third.body.error).toMatch(/only GHS 0\.00 can still be refunded to MoMo \(MTN\)/);
    }
    expect(writes()).toEqual(before);
    expect(momoBack(sale.saleId)).toBe(200);
  });

  it('two tills refunding the same sale at once never give back more MoMo than was received', async () => {
    const sale = await sell([['PEN', 3]], [
      { method: 'cash', amount: 100 },
      { method: 'momo_mtn', amount: 200, reference: 'MP-RACE-1' },
    ]);
    // Each alone fits (2.00 and 1.00 of the 2.00 MoMo); together they do not.
    const replies = await Promise.all([
      refund(cashier, sale.saleId, [[sale.items.PEN!, 2]], [{ refundMethod: 'momo_mtn', amount: 200, reference: 'RF-RACE-A' }]),
      refund(cashier2, sale.saleId, [[sale.items.PEN!, 1]], [{ refundMethod: 'mobile_money', amount: 100, reference: 'RF-RACE-B' }]),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([201, 400]);
    expect(momoBack(sale.saleId)).toBeLessThanOrEqual(200);
    expect(count(shop.db, 'refund_lines')).toBe(1);
  });
});
