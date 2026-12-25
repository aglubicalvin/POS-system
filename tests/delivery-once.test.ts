import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { count, onHand, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * A delivery is added to the stock once, however often it is sent. The till gives
 * it an id (`deliveryId`). If a delivery with that id is recorded already, nothing
 * is added, and the answer says which one is recorded.
 * The test shop has 1,000 bottles of water; one costs GHS 0.75 (75 pesewas).
 */
const WRITES = ['goods_received', 'goods_received_items', 'stock_movements', 'suppliers', 'audit_log', 'outbox'];

describe('a delivery sent more than once', () => {
  let shop: Shop;
  let manager: TillClient;
  let water: string;

  const loginAt = (till: number, userId: string, pin: string) => new TillClient(shop.base, shop.tills[till]!.credential).login(userId, pin);
  const writes = () => Object.fromEntries(WRITES.map((table) => [table, count(shop.db, table)]));
  const receive = (client: TillClient, body: unknown) => client.call('POST', '/api/stock/receive', body);
  const delivery = (changes: Record<string, unknown> = {}) => ({
    deliveryId: randomUUID() as string,
    productId: water,
    quantity: 10,
    unitCost: 75,
    supplierName: 'Volta Drinks',
    reference: 'INV-7',
    ...changes,
  });
  /** What the till answers when the delivery of 10 above is recorded already. */
  const recorded = (deliveryId: string) => ({
    code: 'delivery_recorded',
    error: 'this delivery is already recorded; nothing was added',
    grnId: deliveryId,
    productId: water,
    onHand: 1_010,
    recorded: { quantity: 10, productName: 'WATER', supplierName: 'Volta Drinks', reference: 'INV-7' },
  });

  beforeEach(async () => {
    shop = await startShop();
    water = shop.products.water.product_id;
    manager = await loginAt(0, shop.manager.user_id, PINS.manager);
  });
  afterEach(() => shop.close());

  it('is added once, and the second time the till says what is recorded', async () => {
    const body = delivery();
    const first = await receive(manager, body);
    expect([first.status, first.body]).toEqual([201, { grnId: body.deliveryId, productId: water, onHand: 1_010 }]);
    const written = writes();
    const again = await receive(manager, body);
    expect([again.status, again.body]).toEqual([409, recorded(body.deliveryId)]);
    expect(writes()).toEqual(written);
    expect(onHand(shop.db, water)).toBe(1_010);
  });

  it('is added once when three arrive together, also from another till', async () => {
    const body = delivery();
    const other = await loginAt(1, shop.admin.user_id, PINS.admin);
    const replies = await Promise.all([manager, manager, other].map((client) => receive(client, body)));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect(onHand(shop.db, water)).toBe(1_010);
  });

  it('sent again with other numbers adds nothing, and the answer names the one that is recorded', async () => {
    const body = delivery();
    expect((await receive(manager, body)).status).toBe(201);
    const written = writes();
    for (const change of [{ quantity: 12 }, { productId: shop.products.lastOne.product_id }, { supplierName: 'Somebody Else' }, { quantity: 0 }, { productId: 'gone' }]) {
      const again = await receive(manager, { ...body, ...change });
      expect([change, again.status, again.body]).toEqual([change, 409, recorded(body.deliveryId)]);
    }
    expect(writes()).toEqual(written);
  });

  it('another delivery is added, even with the same contents', async () => {
    expect((await receive(manager, delivery())).status).toBe(201);
    const second = await receive(manager, delivery());
    expect([second.status, second.body.onHand]).toEqual([201, 1_020]);
  });

  it('a refused delivery adds nothing: corrected, it goes through with the same id', async () => {
    const body = delivery();
    const written = writes();
    expect((await receive(manager, { ...body, quantity: 0 })).status).toBe(400);
    expect((await receive(manager, { ...body, supplierName: '' })).status).toBe(400);
    const cashier = await loginAt(0, shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await receive(cashier, body)).status).toBe(403);
    expect(writes()).toEqual(written);
    expect((await receive(manager, body)).status).toBe(201);
    expect(onHand(shop.db, water)).toBe(1_010);
  });

  it('an id that is not a UUID is refused, and a page from before the update sends none', async () => {
    const written = writes();
    for (const deliveryId of ['', 'x', 5, null, {}, `${randomUUID()} `]) {
      expect([deliveryId, (await receive(manager, delivery({ deliveryId }))).status]).toEqual([deliveryId, 400]);
    }
    expect(writes()).toEqual(written);
    expect((await receive(manager, delivery({ deliveryId: undefined }))).status).toBe(201);
    expect(onHand(shop.db, water)).toBe(1_010);
  });
});
