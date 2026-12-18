import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSupplier, receiveGoods } from '../src/domain/inventory.ts';
import { createProduct } from '../src/domain/products.ts';
import { expectedCash } from '../src/domain/shifts.ts';
import { count, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * A refund split across the ways the customer paid: `payouts` lists each
 * method with its amount (and a reference for non-cash). Each part is capped
 * by its own method and the parts must add up to the refund. `preview: true`
 * returns the refund total and a suggested split (cash first) without writing.
 * Amounts in pesewas: a pen is GHS 1.00 (100), a phone GHS 3.00 (300).
 */

const WRITES = ['sales', 'sale_items', 'payments', 'stock_movements', 'audit_log', 'outbox', 'approvals', 'refund_lines'];

describe('refunds split across payment methods', () => {
  let shop: Shop;
  let cashier: TillClient;
  let manager: TillClient;
  const ids: Record<string, string> = {};

  beforeEach(async () => {
    shop = await startShop();
    const deviceId = shop.tills[0]!.deviceId;
    const make = (sku: string, unitPrice: number) =>
      createProduct(shop.db, { deviceId, sku, name: sku, unitPrice, costPrice: Math.round(unitPrice / 2), taxRateBp: 0 }).product_id;
    ids.pen = make('PEN', 100);
    ids.phone = make('PHONE', 300);
    const supplier = createSupplier(shop.db, { deviceId, name: 'Split Wholesale' });
    receiveGoods(shop.db, {
      deviceId,
      supplierId: supplier.supplier_id,
      receivedBy: shop.manager.user_id,
      reference: 'GRN-SPLIT-1',
      lines: [
        { productId: ids.pen, quantity: 50, unitCost: 50 },
        { productId: ids.phone, quantity: 5, unitCost: 150 },
      ],
    });
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    manager = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
  });

  const approval = () => ({ approverId: shop.manager.user_id, pin: PINS.manager, reason: 'customer returned it' });
  const writes = () => WRITES.map((table) => count(shop.db, table));
  const shiftId = async () => (await cashier.call('GET', '/api/shift')).body.shiftId as string;

  async function sell(productId: string, quantity: number, payments: unknown[]) {
    const sold = await cashier.call('POST', '/api/checkout', { lines: [{ productId, quantity }], payments });
    expect(sold.status).toBe(201);
    const detail = await cashier.call('GET', `/api/sales/${sold.body.saleId}`);
    return { saleId: sold.body.saleId as string, itemId: (detail.body.items as any[])[0].itemId as string };
  }

  const cashAndCard = () =>
    sell(ids.pen!, 3, [
      { method: 'cash', amount: 100 },
      { method: 'card', amount: 200, reference: 'AUTH-SPLIT-1' },
    ]);

  it('voids a sale paid 1.00 cash + 2.00 card: 1.00 out of the drawer and 2.00 back to the card', async () => {
    const sale = await cashAndCard();
    const drawer = expectedCash(shop.db, await shiftId());
    const voided = await cashier.call('POST', `/api/sales/${sale.saleId}/void`, {
      payouts: [
        { refundMethod: 'cash', amount: 100 },
        { refundMethod: 'card', amount: 200, reference: 'RF-SPLIT-1' },
      ],
      approval: approval(),
    });
    expect(voided.status).toBe(201);
    expect(voided.body.refundedTotal).toBe(300);
    expect(voided.body.payouts).toEqual([
      { refundMethod: 'cash', amount: 100, reference: null },
      { refundMethod: 'card', amount: 200, reference: 'RF-SPLIT-1' },
    ]);
    const paidBack = shop.db
      .prepare('SELECT method, amount, provider_ref, status FROM payments WHERE sale_id = ? ORDER BY method')
      .all(voided.body.refundSaleId);
    expect(paidBack).toEqual([
      { method: 'card', amount: 200, provider_ref: 'RF-SPLIT-1', status: 'confirmed' },
      { method: 'cash', amount: 100, provider_ref: null, status: 'confirmed' },
    ]);
    expect(expectedCash(shop.db, await shiftId())).toBe(drawer - 100);
  });

  it('refunds one item that was paid two ways (cash + confirmed MoMo)', async () => {
    const sale = await sell(ids.phone!, 1, [
      { method: 'cash', amount: 100 },
      { method: 'momo_mtn', amount: 200, reference: 'MP-SPLIT-2' },
    ]);
    const momo = shop.db.prepare("SELECT payment_id FROM payments WHERE sale_id = ? AND method = 'mobile_money'").get(sale.saleId) as { payment_id: string };
    expect((await manager.call('POST', `/api/payments/${momo.payment_id}/confirm`, { approval: { ...approval(), reason: 'checked MoMo' } })).status).toBe(200);

    const refund = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, {
      lines: [{ itemId: sale.itemId, quantity: 1 }],
      payouts: [
        { refundMethod: 'cash', amount: 100 },
        { refundMethod: 'momo_mtn', amount: 200, reference: 'RF-MOMO-2' },
      ],
      approval: approval(),
    });
    expect(refund.status).toBe(201);
    expect(refund.body.refundedTotal).toBe(300);
  });

  it('refuses a split whose parts do not add up to the refund, a part over its method, a missing reference, or a method twice', async () => {
    const sale = await cashAndCard();
    const before = writes();
    const attempt = (payouts: unknown[]) =>
      cashier.call('POST', `/api/sales/${sale.saleId}/void`, { payouts, approval: approval() });

    const short = await attempt([{ refundMethod: 'cash', amount: 100 }, { refundMethod: 'card', amount: 150, reference: 'RF-A' }]);
    expect(short.status).toBe(400);
    expect(short.body.error).toMatch(/the amounts add up to GHS 2\.50 but this refund is GHS 3\.00/);

    const overCash = await attempt([{ refundMethod: 'cash', amount: 200 }, { refundMethod: 'card', amount: 100, reference: 'RF-B' }]);
    expect(overCash.status).toBe(400);
    expect(overCash.body.error).toMatch(/only GHS 1\.00 can still be refunded in cash/);

    const noRef = await attempt([{ refundMethod: 'cash', amount: 100 }, { refundMethod: 'card', amount: 200 }]);
    expect(noRef.status).toBe(400);
    expect(noRef.body.error).toMatch(/card refund needs the reference/);

    const twice = await attempt([{ refundMethod: 'cash', amount: 100 }, { refundMethod: 'cash', amount: 200 }]);
    expect(twice.status).toBe(400);
    expect(twice.body.error).toMatch(/cash is listed twice/);

    const badAmount = await attempt([{ refundMethod: 'cash', amount: 1.5 }, { refundMethod: 'card', amount: 200, reference: 'RF-C' }]);
    expect(badAmount.status).toBe(400);
    expect(badAmount.body.error).toMatch(/amount must be a positive whole number of pesewas/);

    expect(writes()).toEqual(before);
  });

  it('previews a refund without writing: the total, what each method can still take, and a split (cash first)', async () => {
    const sale = await cashAndCard();
    const before = writes();
    const all = await cashier.call('POST', `/api/sales/${sale.saleId}/void`, { preview: true });
    expect(all.status).toBe(200);
    expect(all.body).toEqual({
      refundedTotal: 300,
      methods: [
        { refundMethod: 'cash', left: 100, suggested: 100 },
        { refundMethod: 'card', left: 200, suggested: 200 },
      ],
    });
    const one = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { preview: true, lines: [{ itemId: sale.itemId, quantity: 1 }] });
    expect(one.status).toBe(200);
    expect(one.body).toEqual({
      refundedTotal: 100,
      methods: [
        { refundMethod: 'cash', left: 100, suggested: 100 },
        { refundMethod: 'card', left: 200, suggested: 0 },
      ],
    });
    expect(writes()).toEqual(before);
  });
});
