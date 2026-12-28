import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { count, onHand, openShifts, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/** A till that got no answer to a sale asks what became of it, before it sends any other sale. */
let shop: Shop | undefined;
afterEach(async () => {
  await shop?.close();
  shop = undefined;
});

const KEY = 'lost-answer-0001';
const cart = (s: Shop, checkoutKey: string) => ({ checkoutKey, lines: [{ productId: s.products.water.product_id, quantity: 1 }], paymentMethod: 'cash' });
const tillOf = (s: Shop, index: number) => new TillClient(s.base, s.tills[index]!.credential).login(s.tills[index]!.cashier.user_id, PINS.cashier[index]!);

describe('what became of a sale without an answer', () => {
  it('gives back the saved sale and who sold it, also to the next cashier, and saves nothing', async () => {
    shop = await startShop();
    openShifts(shop);
    const sold = await (await tillOf(shop, 0)).call('POST', '/api/checkout', cart(shop, KEY));
    expect(sold.status).toBe(201);
    const stock = onHand(shop.db, shop.products.water.product_id);

    const manager = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    for (let time = 0; time < 2; time += 1) {
      const reply = await manager.call('POST', '/api/checkout/settle', { checkoutKey: KEY });
      expect(reply.status).toBe(200);
      expect(reply.body).toMatchObject({ saved: true, receipt: { saleId: sold.body.saleId, receiptNumber: sold.body.receiptNumber, total: sold.body.total }, givenBack: 0 });
      expect(reply.body.soldBy).toBeTruthy();
      expect(reply.body.soldAt).toMatch(/^\d{4}-/);
    }
    expect([count(shop.db, 'sales'), onHand(shop.db, shop.products.water.product_id)]).toEqual([1, stock]);
  });

  it('refuses a sale that arrives after the till was told that it is not saved', async () => {
    shop = await startShop();
    openShifts(shop);
    const till = await tillOf(shop, 0);
    expect((await till.call('POST', '/api/checkout/settle', { checkoutKey: KEY })).body).toEqual({ saved: false });
    const late = await till.call('POST', '/api/checkout', cart(shop, KEY));
    expect([late.status, late.body.code]).toEqual([409, 'given_up']);
    expect((await till.call('POST', '/api/checkout/settle', { checkoutKey: KEY })).body).toEqual({ saved: false });
    expect(count(shop.db, 'sales')).toBe(0);
    expect((await till.call('POST', '/api/checkout', cart(shop, 'another-sale-0002'))).status).toBe(201);
  });

  it('says how much of the sale has been given back since', async () => {
    shop = await startShop();
    const till = await tillOf(shop, 0);
    expect((await till.call('POST', '/api/shift', { openingFloat: 10_000 })).status).toBe(200);
    const sold = await till.call('POST', '/api/checkout', cart(shop, KEY));
    const voided = await till.call('POST', `/api/sales/${sold.body.saleId}/void`, {
      refundId: randomUUID(),
      refundsSeen: 0,
      payouts: [{ refundMethod: 'cash', amount: sold.body.total }],
      approval: { approverId: shop.manager.user_id, pin: PINS.manager, reason: 'rung up again' },
    });
    expect(voided.status).toBe(201);
    expect((await till.call('POST', '/api/checkout/settle', { checkoutKey: KEY })).body).toMatchObject({ saved: true, givenBack: sold.body.total });
  });

  it('needs somebody logged in, and a key of the right form', async () => {
    shop = await startShop();
    const nobody = new TillClient(shop.base, shop.tills[0]!.credential);
    expect((await nobody.call('POST', '/api/checkout/settle', { checkoutKey: KEY })).status).toBe(401);
    const till = await tillOf(shop, 0);
    for (const checkoutKey of [undefined, null, '', 'short', 5, {}, "x' OR 1=1 --"]) {
      expect((await till.call('POST', '/api/checkout/settle', { checkoutKey })).status, String(checkoutKey)).toBe(400);
    }
  });
});
