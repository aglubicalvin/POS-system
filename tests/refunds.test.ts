import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectedCash } from '../src/domain/shifts.ts';
import { count, onHand, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Refunds and voids at the till. Every refund needs a manager's PIN and a
 * reason, is logged, puts stock back, records how the money went back (cash,
 * or to the customer's original MoMo/card/bank with a reference) and prints a
 * refund receipt. Money logic: what goes back can never exceed what was
 * actually received, and the same items can never be refunded twice.
 */

const WRITES = ['sales', 'sale_items', 'payments', 'stock_movements', 'audit_log', 'outbox', 'approvals', 'refund_lines'];

describe('refunds and voids', () => {
  let shop: Shop;
  let cashier: TillClient;
  let printerJobs: Buffer[];
  let printer: Server;
  const sockets = new Set<Socket>();

  beforeEach(async () => {
    printerJobs = [];
    printer = createServer((socket) => {
      sockets.add(socket);
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => printerJobs.push(Buffer.concat(chunks)));
    });
    await new Promise<void>((done) => printer.listen(0, '127.0.0.1', () => done()));
    const port = (printer.address() as { port: number }).port;
    shop = await startShop({}, { printers: () => ({ 'TILL-1': { type: 'network', host: '127.0.0.1', port } }) });
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((done) => printer.close(() => done()));
  });

  const water = () => shop.products.water.product_id;
  const manager = (reason = 'customer returned it') => ({ approverId: shop.manager.user_id, pin: PINS.manager, reason });
  const writes = () => WRITES.map((table) => count(shop.db, table));
  const shiftId = async () => (await cashier.call('GET', '/api/shift')).body.shiftId as string;

  async function sell(quantity: number, payments: unknown[] = [{ method: 'cash', amount: 150 * quantity }], lines?: unknown[]) {
    const sold = await cashier.call('POST', '/api/checkout', { lines: lines ?? [{ productId: water(), quantity }], payments });
    expect(sold.status).toBe(201);
    const detail = await cashier.call('GET', `/api/sales/${sold.body.saleId}`);
    expect(detail.status).toBe(200);
    return { saleId: sold.body.saleId as string, receiptNumber: sold.body.receiptNumber as string, items: detail.body.items as any[] };
  }

  it('a partial cash refund: stock back, money out of the drawer, reason and approver kept, logged, refund receipt printed', async () => {
    const sale = await sell(3);
    const drawer = expectedCash(shop.db, await shiftId());
    const stock = onHand(shop.db, water());

    const refund = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, {
      lines: [{ itemId: sale.items[0].itemId, quantity: 1 }],
      refundMethod: 'cash',
      approval: manager('leaking sachet'),
    });
    expect(refund.status).toBe(201);
    expect(refund.body).toMatchObject({ refundedTotal: 150, method: 'cash', originalReceipt: sale.receiptNumber });

    expect(onHand(shop.db, water())).toBe(stock + 1);
    expect(expectedCash(shop.db, await shiftId())).toBe(drawer - 150);
    const paidOut = shop.db.prepare('SELECT method, amount, status FROM payments WHERE sale_id = ?').all(refund.body.refundSaleId);
    expect(paidOut).toEqual([{ method: 'cash', amount: 150, status: 'confirmed' }]);
    expect(shop.db.prepare('SELECT reason, approved_by, requested_by FROM refund_details WHERE refund_sale_id = ?').get(refund.body.refundSaleId)).toEqual({
      reason: 'leaking sachet',
      approved_by: shop.manager.user_id,
      requested_by: shop.tills[0]!.cashier.user_id,
    });
    const audit = shop.db.prepare("SELECT actor_id, details FROM audit_log WHERE action = 'sale.refunded'").get() as { actor_id: string; details: string };
    expect(audit.actor_id).toBe(shop.tills[0]!.cashier.user_id);
    expect(JSON.parse(audit.details)).toMatchObject({ reason: 'leaking sachet', approverId: shop.manager.user_id, method: 'cash', refundedTotal: 150 });
    expect(count(shop.db, 'approvals')).toBe(1);

    const printed = await cashier.call('POST', `/api/sales/${refund.body.refundSaleId}/print`);
    expect(printed.body).toMatchObject({ printed: true, copy: false });
    const text = printerJobs[0]!.toString('latin1');
    expect(text).toContain('REFUND RECEIPT');
    expect(text).toContain(`Refund of: ${sale.receiptNumber}`);
    expect(text).toContain('Reason:  leaking sachet');
    expect(text).toContain('Approved: Kofi Manager');
    expect(text).toMatch(/Refunded in cash {2,}GHS 1\.50/);
  });

  it('the same items can never be refunded twice: what is left shrinks, and asking for more is refused with nothing written', async () => {
    const sale = await sell(3);
    const itemId = sale.items[0].itemId;
    expect((await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId, quantity: 2 }], refundMethod: 'cash', approval: manager() })).status).toBe(201);
    expect((await cashier.call('GET', `/api/sales/${sale.saleId}`)).body.items[0]).toMatchObject({ quantity: 3, refunded: 2, refundable: 1 });

    const before = writes();
    const again = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId, quantity: 2 }], refundMethod: 'cash', approval: manager() });
    expect(again.status).toBe(400);
    expect(again.body.error).toMatch(/only 1 of WATER can still be refunded \(2 already refunded\)/);
    expect(writes()).toEqual(before);

    expect((await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() })).status).toBe(201);
    expect((await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() })).status).toBe(400);
  });

  it('a discount is given back in proportion, and refunding every item one by one returns exactly what was paid', async () => {
    // 3 x 1.50 with 0.20 off the line (within the cashier's 5%) = 4.30 paid; thirds of 0.20 do not divide evenly.
    const sale = await sell(3, [{ method: 'cash', amount: 430 }], [{ productId: water(), quantity: 3, discount: 20 }]);
    const itemId = sale.items[0].itemId;
    const refunded: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const reply = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() });
      expect(reply.status).toBe(201);
      refunded.push(reply.body.refundedTotal);
    }
    expect(refunded.reduce((a, b) => a + b, 0)).toBe(430);
  });

  it('a refund needs a manager PIN and a reason; a cashier cannot approve one; nothing is written when it is refused', async () => {
    const sale = await sell(1);
    const body = { lines: [{ itemId: sale.items[0].itemId, quantity: 1 }], refundMethod: 'cash' };
    const before = writes();

    const none = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, body);
    expect(none.status).toBe(403);
    expect(none.body.code).toBe('approval_required');
    const wrongPin = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { ...body, approval: { ...manager(), pin: '0000' } });
    expect(wrongPin.status).toBe(403);
    expect(wrongPin.body.code).toBe('approval_rejected');
    const noReason = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { ...body, approval: manager('  ') });
    expect(noReason.status).toBe(400);
    const byCashier = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, {
      ...body,
      approval: { approverId: shop.tills[1]!.cashier.user_id, pin: PINS.cashier[1], reason: 'mine' },
    });
    expect(byCashier.status).toBe(403);
    expect(writes()).toEqual(before);
  });

  it('money goes back the way it came: to the original MoMo with a reference, never to a method the customer did not use', async () => {
    const sale = await sell(2, [{ method: 'momo_mtn', amount: 300, reference: 'MP240001' }]);
    const payment = shop.db.prepare('SELECT payment_id FROM payments WHERE sale_id = ?').get(sale.saleId) as { payment_id: string };
    const managerClient = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    expect((await managerClient.call('POST', `/api/payments/${payment.payment_id}/confirm`, { approval: manager('checked the MoMo account') })).status).toBe(200);
    const line = { lines: [{ itemId: sale.items[0].itemId, quantity: 1 }], approval: manager() };
    const before = writes();

    const toCard = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { ...line, refundMethod: 'card', reference: 'X1' });
    expect(toCard.status).toBe(400);
    expect(toCard.body.error).toMatch(/this sale was not paid by card/);
    const noRef = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { ...line, refundMethod: 'momo_mtn' });
    expect(noRef.status).toBe(400);
    expect(noRef.body.error).toMatch(/MoMo refund needs the transaction ID of the money sent back/);
    const sameRef = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { ...line, refundMethod: 'momo_mtn', reference: 'MP240001' });
    expect(sameRef.status).toBe(400);
    expect(sameRef.body.error).toMatch(/reference MP240001 was already used/);
    expect(writes()).toEqual(before);

    const ok = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { ...line, refundMethod: 'momo_mtn', reference: 'RF-77120' });
    expect(ok.status).toBe(201);
    expect(shop.db.prepare('SELECT method, provider, provider_ref, amount, status FROM payments WHERE sale_id = ?').get(ok.body.refundSaleId)).toEqual({
      method: 'mobile_money',
      provider: 'manual:mtn',
      provider_ref: 'RF-77120',
      amount: 150,
      status: 'confirmed',
    });
    // A MoMo refund does not take cash out of the drawer.
    const shift = await shiftId();
    expect(expectedCash(shop.db, shift)).toBe(5_000);
  });

  it('a refund can never exceed what was received: MoMo still unconfirmed is not refundable yet', async () => {
    const sale = await sell(2, [{ method: 'cash', amount: 100 }, { method: 'momo_mtn', amount: 200, reference: 'MP240002' }]);
    const before = writes();
    const all = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, {
      lines: [{ itemId: sale.items[0].itemId, quantity: 2 }],
      refundMethod: 'cash',
      approval: manager(),
    });
    expect(all.status).toBe(400);
    expect(all.body.error).toMatch(/only GHS 1\.00 can still be refunded in cash.*GHS 2\.00 of MoMo is not confirmed/);
    expect(writes()).toEqual(before);
  });

  it('voiding a completed sale refunds everything not yet refunded; a second void finds nothing left', async () => {
    const sale = await sell(2);
    await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId: sale.items[0].itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() });
    const stock = onHand(shop.db, water());

    const voided = await cashier.call('POST', `/api/sales/${sale.saleId}/void`, { refundMethod: 'cash', approval: manager('wrong customer') });
    expect(voided.status).toBe(201);
    expect(voided.body.refundedTotal).toBe(150);
    expect(onHand(shop.db, water())).toBe(stock + 1);
    const detail = (await cashier.call('GET', `/api/sales/${sale.saleId}`)).body;
    expect(detail.items[0]).toMatchObject({ refunded: 2, refundable: 0 });
    expect(detail.refunds).toHaveLength(2);

    const again = await cashier.call('POST', `/api/sales/${sale.saleId}/void`, { refundMethod: 'cash', approval: manager() });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatch(/nothing left to refund/);
  });

  it('voiding an unfinished cart needs no PIN, writes no sale, and is logged', async () => {
    const before = ['sales', 'payments', 'stock_movements'].map((t) => count(shop.db, t));
    const reply = await cashier.call('POST', '/api/cart/void', { lines: [{ productId: water(), quantity: 4 }] });
    expect(reply.status).toBe(200);
    expect(['sales', 'payments', 'stock_movements'].map((t) => count(shop.db, t))).toEqual(before);
    const audit = shop.db.prepare("SELECT actor_id, details FROM audit_log WHERE action = 'cart.voided'").get() as { actor_id: string; details: string };
    expect(audit.actor_id).toBe(shop.tills[0]!.cashier.user_id);
    expect(JSON.parse(audit.details)).toMatchObject({ lines: [{ productId: water(), quantity: 4 }] });
  });

  it('a refund needs an open shift on this till, and lands in that shift, not the closed shift of the sale', async () => {
    const sale = await sell(1);
    const firstShift = await shiftId();
    const managerClient = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    expect((await cashier.call('POST', '/api/shift/close', { cashCount: 5_150 })).status).toBe(200);
    const closedExpected = expectedCash(shop.db, firstShift);

    const noShift = await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId: sale.items[0].itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() });
    expect(noShift.status).toBe(409);
    expect(noShift.body.error).toMatch(/open a shift/);

    await managerClient.call('POST', '/api/shift', { openingFloat: 1_000 });
    const refund = await managerClient.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId: sale.items[0].itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() });
    expect(refund.status).toBe(201);
    const secondShift = (await managerClient.call('GET', '/api/shift')).body.shiftId;
    expect(shop.db.prepare('SELECT shift_id FROM sales WHERE sale_id = ?').get(refund.body.refundSaleId)).toEqual({ shift_id: secondShift });
    expect(expectedCash(shop.db, firstShift)).toBe(closedExpected);
    expect(expectedCash(shop.db, secondShift)).toBe(1_000 - 150);
  });

  it('the sales report shows refunds separately from sales', async () => {
    const sale = await sell(2);
    await cashier.call('POST', `/api/sales/${sale.saleId}/refund`, { lines: [{ itemId: sale.items[0].itemId, quantity: 1 }], refundMethod: 'cash', approval: manager() });
    const managerClient = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    const report = await managerClient.call('GET', '/api/reports/sales');
    expect(report.status).toBe(200);
    expect(report.body.totals).toMatchObject({ sales: 300, refunds: 150, net: 150, received: 300, refundedCash: 150 });
    const kinds = report.body.sales.map((row: any) => [row.kind, row.total, row.refundOf ?? null]);
    expect(kinds).toContainEqual(['sale', 300, null]);
    expect(kinds).toContainEqual(['refund', 150, sale.receiptNumber]);
  });

  it('finding a sale by its receipt number, or the end of it', async () => {
    const sale = await sell(1);
    const exact = await cashier.call('POST', '/api/sales/find', { q: sale.receiptNumber });
    expect(exact.body.map((row: any) => row.saleId)).toEqual([sale.saleId]);
    const tail = await cashier.call('POST', '/api/sales/find', { q: ` ${sale.receiptNumber.slice(-4)} ` });
    expect(tail.body.map((row: any) => row.saleId)).toContain(sale.saleId);
    const recent = await cashier.call('POST', '/api/sales/find', {});
    expect(recent.body[0]).toMatchObject({ saleId: sale.saleId, receiptNumber: sale.receiptNumber, total: 150 });
    expect((await cashier.call('POST', '/api/sales/find', { q: '%' })).body, 'no wildcards').toEqual([]);
  });

  it('a search for a sale is read from the body only, needs a login, takes at most 64 characters, and saves nothing', async () => {
    const sale = await sell(1);
    const find = (body: unknown, client = cashier) => client.call('POST', '/api/sales/find', body);
    const saved = () => (shop.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const before = saved();

    expect((await cashier.call('GET', `/api/sales/find?q=${sale.receiptNumber}`)).status, 'the old address').toBe(404);
    expect((await cashier.call('POST', '/api/sales/find?q=nothing-like-it', {})).body, 'the address is not read').toHaveLength(1);
    expect((await find({ q: sale.receiptNumber }, new TillClient(shop.base, shop.tills[0]!.credential))).status, 'nobody logged in').toBe(401);
    expect((await find({ q: sale.receiptNumber }, new TillClient(shop.base, undefined))).status, 'a till that is not paired').toBeGreaterThanOrEqual(401);
    expect(await find({ q: 'a'.repeat(65) })).toEqual({ status: 400, body: { error: 'search for at most 64 characters of a receipt number' } });
    expect(await find({ q: ` ${'a'.repeat(64)} ` })).toEqual({ status: 200, body: [] });
    for (const q of [5, null, ['a'], { a: 1 }, true]) expect((await find({ q })).status, JSON.stringify(q)).toBe(400);
    expect(saved(), 'nothing was saved').toBe(before);
  });

  it('every role finds every till\'s sales, as before', async () => {
    const sale = await sell(1);
    const other = await new TillClient(shop.base, shop.tills[1]!.credential).login(shop.tills[1]!.cashier.user_id, PINS.cashier[1]!);
    const boss = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    for (const client of [cashier, other, boss]) {
      expect((await client.call('POST', '/api/sales/find', { q: sale.receiptNumber })).body).toEqual([
        { saleId: sale.saleId, receiptNumber: sale.receiptNumber, createdAt: expect.any(String), total: 150, status: 'completed', tillName: 'TILL-1', cashierName: 'Cashier 1' },
      ]);
    }
  });
});
