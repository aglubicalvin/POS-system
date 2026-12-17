import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/** A missing payment reference is explained in the words on the slip or the customer's phone. */
describe('"needs a reference" wording', () => {
  let shop: Shop;
  let cashier: TillClient;
  beforeAll(async () => {
    shop = await startShop();
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
  });
  afterAll(() => shop.close());

  it.each([
    ['card', 'Card payment: enter the approval code printed on the card machine slip'],
    ['bank_transfer', "Bank transfer: enter the bank's transaction reference"],
    ['momo_mtn', "MTN MoMo payment: enter the transaction ID from the customer's MoMo message"],
    ['momo_telecel', "Telecel Cash payment: enter the transaction ID from the customer's Telecel Cash message"],
    ['momo_at', "AT Money payment: enter the transaction ID from the customer's AT Money message"],
  ])('%s without a reference', async (method, message) => {
    const reply = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: shop.products.water.product_id, quantity: 1 }],
      payments: [{ method, amount: 150, reference: '  ' }],
    });
    expect(reply.status).toBe(400);
    expect(reply.body.error).toBe(message);
  });
});
