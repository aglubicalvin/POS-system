import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { count, onHand, openShifts, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * A database that is busy (another connection holds the write lock longer than
 * the till waits) is not a fault: the till answers 503 { retryable: true }, the
 * sale is not made, and the same checkout key resent later makes it exactly
 * once and then returns that same sale.
 */
describe('a busy database during checkout', () => {
  let shop: Shop;
  let cashier: TillClient;
  let blocker: DatabaseSync | undefined;

  beforeEach(async () => {
    shop = await startShop();
    openShifts(shop);
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    // Wait a short time for the lock, so the test does not take the full 5 s.
    shop.db.exec('PRAGMA busy_timeout = 200');
  });
  afterEach(async () => {
    if (blocker?.isOpen) {
      if (blocker.isTransaction) blocker.exec('ROLLBACK');
      blocker.close();
    }
    await shop.close();
  });

  const lock = () => {
    blocker = new DatabaseSync(shop.dbPath);
    blocker.exec('BEGIN IMMEDIATE');
  };
  const unlock = () => {
    blocker!.exec('ROLLBACK');
  };

  it('is a 503 the till may retry, never a 500; the retry with the same key sells once and replays the same receipt', async () => {
    const water = shop.products.water.product_id;
    const stock = onHand(shop.db, water);
    const body = { checkoutKey: 'busy-test-0001', lines: [{ productId: water, quantity: 2 }], paymentMethod: 'cash' };

    lock();
    const busy = await cashier.call('POST', '/api/checkout', body);
    expect(busy.status).toBe(503);
    expect(busy.body).toEqual({ code: 'busy', retryable: true, error: 'the till is busy: try again in a moment' });
    unlock();
    expect(count(shop.db, 'sales')).toBe(0);
    expect(onHand(shop.db, water)).toBe(stock);

    const sold = await cashier.call('POST', '/api/checkout', body);
    expect(sold.status).toBe(201);
    const again = await cashier.call('POST', '/api/checkout', body);
    expect(again.status).toBe(200);
    expect(again.body.receiptNumber).toBe(sold.body.receiptNumber);
    expect(again.body.replayed).toBe(true);
    expect(count(shop.db, 'sales')).toBe(1);
    expect(count(shop.db, 'payments')).toBe(1);
    expect(onHand(shop.db, water)).toBe(stock - 2);
  });

  it('any other write that finds the database busy is a 503 too', async () => {
    const manager = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    lock();
    const reply = await manager.call('POST', '/api/settings/discount-limit', { limitBp: 1000 });
    expect(reply.status).toBe(503);
    expect(reply.body.retryable).toBe(true);
    unlock();
  });
});
