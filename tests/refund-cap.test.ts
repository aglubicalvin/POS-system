import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSupplier, receiveGoods } from '../src/domain/inventory.ts';
import { createProduct } from '../src/domain/products.ts';
import { count, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Refunds per payment method. Money can only go back the way it came, and to
 * each method never more than the sale received that way (MoMo: confirmed
 * only) minus what was already refunded to it. Amounts in pesewas: a pen is
 * GHS 1.00 (100).
 */

const WRITES = ['sales', 'sale_items', 'payments', 'stock_movements', 'audit_log', 'outbox', 'approvals', 'refund_lines'];

describe('refunds are capped per payment method', () => {
  let shop: Shop;
  let cashier: TillClient;
  let manager: TillClient;
  let pen: string;

  beforeEach(async () => {
    shop = await startShop();
    const deviceId = shop.tills[0]!.deviceId;
    pen = createProduct(shop.db, { deviceId, sku: 'PEN', name: 'Pen', unitPrice: 100, costPrice: 50, taxRateBp: 0 }).product_id;
    const supplier = createSupplier(shop.db, { deviceId, name: 'Pen Wholesale' });
    receiveGoods(shop.db, {
      deviceId,
      supplierId: supplier.supplier_id,
      receivedBy: shop.manager.user_id,
      reference: 'GRN-PEN-1',
      lines: [{ productId: pen, quantity: 50, unitCost: 50 }],
    });
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    manager = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
  });

  const approval = { approverId: '', pin: PINS.manager, reason: 'customer returned it' };
  const writes = () => WRITES.map((table) => count(shop.db, table));

  async function sellPens(quantity: number, payments: unknown[]) {
    const sold = await cashier.call('POST', '/api/checkout', { lines: [{ productId: pen, quantity }], payments });
    expect(sold.status).toBe(201);
    const detail = await cashier.call('GET', `/api/sales/${sold.body.saleId}`);
    return { saleId: sold.body.saleId as string, itemId: (detail.body.items as any[])[0].itemId as string };
  }

  function refund(saleId: string, itemId: string, quantity: number, method: string, reference?: string) {
    return cashier.call('POST', `/api/sales/${saleId}/refund`, {
      lines: [{ itemId, quantity }],
      refundMethod: method,
      ...(reference ? { reference } : {}),
      approval: { ...approval, approverId: shop.manager.user_id },
    });
  }

  it('cash 1.00 + card 2.00: a 3.00 card refund is refused, naming card and what can still go back to it', async () => {
    const sale = await sellPens(3, [
      { method: 'cash', amount: 100 },
      { method: 'card', amount: 200, reference: 'AUTH-CAP-1' },
    ]);
    const before = writes();
    const tooMuch = await refund(sale.saleId, sale.itemId, 3, 'card', 'RF-CARD-1');
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toMatch(/only GHS 2\.00 can still be refunded to card/);
    expect(writes()).toEqual(before);
  });

  it('cash 1.00 + card 2.00: 2.00 back to card and 1.00 back in cash are both allowed', async () => {
    const sale = await sellPens(3, [
      { method: 'cash', amount: 100 },
      { method: 'card', amount: 200, reference: 'AUTH-CAP-2' },
    ]);
    const toCard = await refund(sale.saleId, sale.itemId, 2, 'card', 'RF-CARD-2');
    expect(toCard.status).toBe(201);
    expect(toCard.body.refundedTotal).toBe(200);
    const toCash = await refund(sale.saleId, sale.itemId, 1, 'cash');
    expect(toCash.status).toBe(201);
    expect(toCash.body.refundedTotal).toBe(100);
  });

  it('cash refunds are capped against the cash received', async () => {
    const sale = await sellPens(3, [
      { method: 'cash', amount: 100 },
      { method: 'card', amount: 200, reference: 'AUTH-CAP-3' },
    ]);
    const before = writes();
    const tooMuch = await refund(sale.saleId, sale.itemId, 2, 'cash');
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toMatch(/only GHS 1\.00 can still be refunded in cash/);
    expect(writes()).toEqual(before);
  });

  it('repeated partial refunds can never exceed a method total', async () => {
    const sale = await sellPens(4, [
      { method: 'cash', amount: 200 },
      { method: 'card', amount: 200, reference: 'AUTH-CAP-4' },
    ]);
    expect((await refund(sale.saleId, sale.itemId, 1, 'card', 'RF-CARD-4A')).status).toBe(201);
    expect((await refund(sale.saleId, sale.itemId, 1, 'card', 'RF-CARD-4B')).status).toBe(201);
    const before = writes();
    const third = await refund(sale.saleId, sale.itemId, 1, 'card', 'RF-CARD-4C');
    expect(third.status).toBe(400);
    expect(third.body.error).toMatch(/only GHS 0\.00 can still be refunded to card/);
    expect(writes()).toEqual(before);
    // The cash part is still there to give back.
    expect((await refund(sale.saleId, sale.itemId, 2, 'cash')).status).toBe(201);
  });

  it('MoMo counts only confirmed money: an unconfirmed MoMo part cannot be refunded to MoMo or in cash', async () => {
    const sale = await sellPens(3, [
      { method: 'cash', amount: 100 },
      { method: 'momo_mtn', amount: 200, reference: 'MP-CAP-5' },
    ]);
    const before = writes();
    const toCash = await refund(sale.saleId, sale.itemId, 2, 'cash');
    expect(toCash.status).toBe(400);
    expect(toCash.body.error).toMatch(/only GHS 1\.00 can still be refunded in cash/);
    const toMomo = await refund(sale.saleId, sale.itemId, 1, 'momo_mtn', 'RF-MOMO-5');
    expect(toMomo.status).toBe(400);
    expect(toMomo.body.error).toMatch(/MoMo/);
    expect(writes()).toEqual(before);

    const payment = shop.db.prepare("SELECT payment_id FROM payments WHERE sale_id = ? AND method = 'mobile_money'").get(sale.saleId) as { payment_id: string };
    expect((await manager.call('POST', `/api/payments/${payment.payment_id}/confirm`, { approval: { ...approval, approverId: shop.manager.user_id, reason: 'checked the MoMo account' } })).status).toBe(200);
    const tooMuch = await refund(sale.saleId, sale.itemId, 3, 'momo_mtn', 'RF-MOMO-5');
    expect(tooMuch.status).toBe(400);
    expect(tooMuch.body.error).toMatch(/only GHS 2\.00 can still be refunded to MoMo/);
    expect((await refund(sale.saleId, sale.itemId, 2, 'momo_mtn', 'RF-MOMO-5')).status).toBe(201);
  });
});
