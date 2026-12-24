import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, get, run, type Db } from '../src/db/db.ts';
import { checkout } from '../src/domain/checkout.ts';
import { queueCustomerEntry, readCustomerEntry } from '../src/domain/customer-details.ts';
import { newUuid } from '../src/domain/ids.ts';
import { confirmPayment, createPayment } from '../src/domain/payments.ts';
import { updateProduct } from '../src/domain/products.ts';
import { Sealer } from '../src/domain/sealed-payload.ts';
import { createUser } from '../src/domain/users.ts';
import { ShopSync, type ShopSyncOptions } from '../src/sync/shop-sync.ts';
import { FakeSupabase, SHOP_KEY } from './helpers/fake-supabase.ts';
import { onHand, seedShopDb } from './helpers/shop.ts';

/**
 * The till server keeps Supabase up to date: every till's records arrive once, whatever the
 * network does, and selling never waits for it. `FakeSupabase` stands in for the project.
 */
let shop: ReturnType<typeof seedShopDb>;
let db: Db;
let supabase: FakeSupabase;
let log: string[];

beforeEach(async () => {
  shop = seedShopDb(':memory:');
  db = shop.db;
  supabase = new FakeSupabase();
  await supabase.start();
  log = [];
});

afterEach(async () => {
  await supabase.stop();
  db.close();
});

const sync = (options: ShopSyncOptions = {}) =>
  new ShopSync(db, supabase.client(), { deviceId: shop.tills[0]!.deviceId, log: (line) => log.push(line), ...options });

/** One cash sale on a till; gives back the sale's ID. */
function sell(till: number, productId = shop.products.water.product_id, quantity = 1): string {
  const { deviceId, cashier } = shop.tills[till]!;
  const { sale } = checkout(db, { deviceId, cashierId: cashier.user_id, lines: [{ productId, quantity }] });
  confirmPayment(db, createPayment(db, { saleId: sale.sale_id, method: 'cash', amount: sale.total }).payment_id);
  return sale.sale_id;
}

const arrived = (eventType: string) => supabase.savedOf(eventType).map((event) => event.aggregateId);
const inOneHour = () => new Date(Date.now() + 3_600_000).toISOString();
const queued = () => get<{ n: number }>(db, 'SELECT COUNT(*) AS n FROM outbox')!.n;

describe('sending the shop\'s records', () => {
  it('without internet the tills go on selling, and everything arrives later, once', async () => {
    await supabase.stop();
    const till = sync();
    const first = sell(0);
    await till.syncNow();
    expect(till.status()).toMatchObject({ lastSyncedAt: null, problem: expect.stringContaining('no internet'), refused: 0 });

    const second = sell(1);
    await till.syncNow();
    expect(onHand(db, shop.products.water.product_id)).toBe(998);

    await supabase.start();
    await till.syncNow();
    await till.syncNow();
    expect(arrived('sale.created')).toEqual([first, second]);
    expect(supabase.savedOf('payment.updated').map((event) => event.payload.saleId)).toEqual([first, second]);
    expect(till.status()).toMatchObject({ lastSyncedAt: expect.any(String), toSend: 0, problem: null });
    expect(log).toEqual([expect.stringContaining('no internet'), 'sync works again']);
  });

  it('a batch whose answer got lost is sent again, and nothing is saved twice', async () => {
    const sale = sell(0);
    supabase.fail = () => 'answer lost';
    const till = sync();
    await till.syncNow();
    const saved = supabase.saved.length;
    expect(arrived('sale.created')).toEqual([sale]);
    expect(till.status().toSend).toBe(saved);

    supabase.fail = () => undefined;
    await till.syncNow();
    expect(supabase.saved).toHaveLength(saved);
    expect(till.status()).toMatchObject({ toSend: 0, problem: null });
  });

  it('sends what every till did, in the order it happened, in as many batches as it takes', async () => {
    const sales = Array.from({ length: 70 }, (_, i) => sell(i % 3));
    await sync().syncNow();
    expect(arrived('sale.created')).toEqual(sales);
    expect(new Set(supabase.savedOf('sale.created').map((event) => event.deviceId)).size).toBe(3);
  });

  it('one refused record goes to the manager with the reason, and the others go on', async () => {
    const [before, bad, after] = [sell(0), sell(1), sell(2)];
    supabase.judge = (event) => (event.aggregateId === bad ? { status: 'refused', reason: 'the total does not add up' } : undefined);
    const till = sync();
    await till.syncNow();
    expect(arrived('sale.created')).toEqual([before, after]);
    expect(till.status()).toMatchObject({ toSend: 1, refused: 1, problem: null, lastSyncedAt: expect.any(String) });
    expect(till.problems()).toMatchObject([
      { what: expect.stringMatching(/^Sale /), till: 'TILL-2', refused: true, reason: 'the total does not add up' },
    ]);

    supabase.judge = () => undefined;
    await till.syncNow();
    expect(till.status().refused, 'not again at once').toBe(1);
    run(db, "UPDATE outbox SET sent_at = '2026-01-01T00:00:00.000Z' WHERE status = 'failed'");
    await till.syncNow();
    expect(arrived('sale.created'), 'but later by itself').toEqual([before, after, bad]);
    expect(till.problems()).toEqual([]);
  });

  it('the manager can have a refused record tried again at once', async () => {
    supabase.judge = (event) => (event.eventType === 'sale.created' ? { status: 'refused', reason: 'no' } : undefined);
    const sale = sell(0);
    const till = sync();
    await till.syncNow();
    supabase.judge = () => undefined;
    await till.retry();
    expect(arrived('sale.created')).toEqual([sale]);
  });

  it('a record that waits for another one gets through as soon as that one has', async () => {
    const sale = sell(0);
    supabase.judge = (event, saved) =>
      event.eventType === 'sale.created' && !saved.some((s) => s.eventType === 'payment.updated')
        ? { status: 'waiting', reason: 'waiting for the payment' }
        : undefined;
    const till = sync();
    await till.syncNow();
    expect(arrived('sale.created')).toEqual([sale]);
    expect(till.status().toSend).toBe(0);
  });

  it('a record that always fails steps aside, and the rest of its batch gets through', async () => {
    const [before, bad, after] = [sell(0), sell(0), sell(0)];
    supabase.fail = (events) => (events.some((event) => event.aggregateId === bad) ? 500 : undefined);
    const till = sync();
    await till.syncNow();
    expect(arrived('sale.created')).toEqual([before, after]);
    expect(till.problems()).toMatchObject([{ what: expect.stringMatching(/^Sale /), refused: true, reason: expect.stringContaining('500') }]);
  });

  it('a record that failed only once gets through in the same round', async () => {
    const [before, unlucky, after] = [sell(0), sell(0), sell(0)];
    let failedAlone = false;
    supabase.fail = (events) => {
      if (failedAlone || !events.some((event) => event.aggregateId === unlucky)) return undefined;
      failedAlone = events.length === 1;
      return 500;
    };
    const till = sync();
    await till.syncNow();
    expect(new Set(arrived('sale.created'))).toEqual(new Set([before, unlucky, after]));
    expect(till.status()).toMatchObject({ toSend: 0, refused: 0, problem: null });
  });

  it('many records in a row that always fail do not keep the others waiting for good', async () => {
    const till = sync();
    await till.syncNow();
    await supabase.stop();
    for (let i = 0; i < 7; i += 1) createUser(db, { fullName: `Helper ${i}`, role: 'cashier' });
    await till.syncNow(); // queues them, and finds no internet
    const sale = sell(0);
    await supabase.start();
    supabase.fail = (events) => (events.some((event) => event.eventType === 'user.upserted') ? 500 : undefined);
    for (let round = 0; round < 2; round += 1) await till.syncNow();
    expect(arrived('sale.created')).toEqual([sale]);
    expect(till.status()).toMatchObject({ toSend: 7, refused: 7, problem: null });
  });

  it('records that fail again and again hold up neither new ones nor one that failed only once', async () => {
    const till = sync();
    await till.syncNow();
    await supabase.stop();
    for (let i = 0; i < 7; i += 1) createUser(db, { fullName: `Helper ${i}`, role: 'cashier' });
    await till.syncNow(); // queues them, and finds no internet
    const sale = sell(0);
    await supabase.start();
    supabase.fail = (events) => (events.some((event) => event.eventType === 'user.upserted') ? 500 : undefined);
    let refused = 0;
    supabase.judge = (event) => (event.eventType === 'sale.created' && (refused += 1) === 1 ? { status: 'refused', reason: 'not now' } : undefined);
    for (let round = 0; round < 4; round += 1) {
      await till.syncNow();
      // Until the next round the ten minutes before another try are over.
      run(db, "UPDATE outbox SET sent_at = strftime('%Y-%m-%dT%H:%M:%fZ', sent_at, '-1 hour') WHERE status = 'failed'");
    }
    expect(arrived('sale.created')).toEqual([sale]);
    expect(till.status()).toMatchObject({ toSend: 7, problem: null });
  });

  it.each([['from the start', 0], ['halfway', 1]])('when Supabase itself is in trouble %s, no record gets the blame', async (_, before) => {
    const sales = Array.from({ length: 40 }, () => sell(0));
    let calls = 0;
    supabase.fail = () => ((calls += 1) > before ? 500 : undefined);
    const till = sync();
    await till.syncNow();
    expect(supabase.saved).toHaveLength(before * 50);
    expect(till.status()).toMatchObject({ refused: 0, problem: expect.stringContaining('500') });
    expect(till.problems()).toEqual([]);
    expect(calls, 'it soon stops trying').toBeLessThan(20);

    supabase.fail = () => undefined;
    await till.syncNow();
    expect(arrived('sale.created')).toEqual(sales);
    expect(till.status()).toMatchObject({ toSend: 0, refused: 0, problem: null });
  });

  it('the first time, with a year of payments to send, the tills can sell in between', async () => {
    const at = '2026-01-02T09:00:00.000Z';
    run(
      db,
      `WITH RECURSIVE n (i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 350)
       INSERT INTO payments (payment_id, sale_id, method, amount, status, idempotency_key, created_at, updated_at)
       SELECT 'old-' || i, ?, 'cash', 1, 'confirmed', 'old-' || i, ?, ? FROM n`,
      sell(0), at, at,
    );
    const till = sync();
    void till.syncNow();
    await till.stop();
    expect(queued(), 'it can be stopped before all of it is queued').toBeLessThan(200);

    let [last, most, going] = [queued(), 0, true];
    const all350 = till.syncNow().then(() => { going = false; });
    while (going) {
      most = Math.max(most, queued() - last);
      last = queued();
      await new Promise((next) => setImmediate(next));
    }
    await all350;
    expect(most, 'a sale never waits for more than these').toBeLessThanOrEqual(100);
    expect(supabase.savedOf('payment.updated')).toHaveLength(351);
  });

  it('a cancelled shop key is said in plain words, loses nothing, and is never shown', async () => {
    const sale = sell(0);
    supabase.shopKey = 'another';
    const till = sync();
    await till.syncNow();
    expect(till.status()).toMatchObject({ refused: 0, problem: expect.stringContaining('an admin can make a new key') });
    expect(JSON.stringify([log, till.status(), till.problems()])).not.toContain(SHOP_KEY);

    supabase.shopKey = SHOP_KEY;
    await till.syncNow();
    expect(arrived('sale.created')).toEqual([sale]);
  });

  it('staff arrive by name and role, and no PIN or password leaves the shop, not even its hash', async () => {
    await sync().syncNow();
    expect(supabase.savedOf('user.upserted').map((event) => [event.payload.full_name, event.payload.role])).toContainEqual(['Kofi Manager', 'manager']);
    expect(supabase.bodies.join('\n')).not.toMatch(/scrypt|argon2|hash|pin|password/i);
    // Nor does it lie in the queue, where it would stay after the PIN was changed.
    const inTheQueue = all<{ payload: string }>(db, "SELECT payload FROM outbox WHERE event_type = 'user.upserted'");
    expect(JSON.stringify(inTheQueue)).not.toMatch(/scrypt|argon2|hash|pin|password/i);
  });

  it('a change made on any screen is sent, once', async () => {
    const till = sync();
    await till.syncNow();
    const products = supabase.savedOf('product.upserted').length;
    // As the products screen does it: straight in the table.
    run(db, "UPDATE products SET name = 'Water 50cl', updated_at = ? WHERE product_id = ?", inOneHour(), shop.products.water.product_id);
    await till.syncNow();
    await till.syncNow();
    expect(supabase.savedOf('product.upserted').slice(products).map((event) => event.payload.name)).toEqual(['Water 50cl']);
  });

  it('a payment that waits for a check is sent, and so is the check', async () => {
    const { deviceId, cashier } = shop.tills[0]!;
    const { sale } = checkout(db, { deviceId, cashierId: cashier.user_id, lines: [{ productId: shop.products.water.product_id, quantity: 1 }] });
    const payment = createPayment(db, { saleId: sale.sale_id, method: 'mobile_money', amount: sale.total, provider: 'manual:mtn', providerRef: 'MM-1' });
    const till = sync();
    await till.syncNow();
    confirmPayment(db, payment.payment_id);
    await till.syncNow();
    expect(supabase.savedOf('payment.updated').map((event) => event.payload)).toMatchObject([
      { paymentId: payment.payment_id, status: 'pending', method: 'mobile_money', amount: sale.total, provider: 'manual:mtn', providerRef: 'MM-1' },
      { paymentId: payment.payment_id, status: 'confirmed', amount: sale.total },
    ]);
  });

  it('runs by itself, and stops at once even when an answer is on its way', async () => {
    const sale = sell(0);
    const till = sync({ everyMs: 10 });
    till.start();
    await expect.poll(() => arrived('sale.created')).toEqual([sale]);
    const next = sell(1);
    await expect.poll(() => arrived('sale.created')).toEqual([sale, next]);
    await till.stop();
    const aWhile = () => new Promise((done) => setTimeout(done, 100));
    await aWhile(); // for a call that was on its way
    const calls = supabase.bodies.length;
    await aWhile();
    expect(supabase.bodies).toHaveLength(calls);
  });
});

describe('customers typed in at a till', () => {
  const type = (sealer: Sealer, more: Record<string, unknown> = {}) => queueCustomerEntry(db, sealer, {
    entry: readCustomerEntry({ requestId: newUuid(), fullName: 'Esi Addo', ghanaCard: 'GHA1234567890', ...more }),
    deviceId: shop.tills[1]!.deviceId, enteredBy: shop.tills[1]!.cashier.user_id, approvedBy: shop.manager.user_id,
  });
  const kept = () => all<{ payload: string; status: string }>(db, "SELECT payload, status FROM outbox WHERE aggregate_type = 'customer' ORDER BY rowid");

  it('are opened only to be sent, and nothing of them stays on the till', async () => {
    const sealer = new Sealer(SHOP_KEY);
    const customerId = type(sealer);
    supabase.judge = (event) => (event.eventType === 'customer.private_saved' ? { status: 'refused', reason: 'no' } : undefined);
    const till = sync({ sealer });
    await till.syncNow();
    expect(supabase.savedOf('customer.added')[0]!.payload).toMatchObject({ customerId, fullName: 'Esi Addo' });
    expect(kept(), 'what is not saved yet stays, sealed').toEqual([{ payload: '{}', status: 'acked' }, { payload: expect.stringMatching(/^\{"sealed":"/), status: 'failed' }]);
    supabase.judge = () => undefined;
    await till.retry();
    expect(supabase.savedOf('customer.private_saved')[0]!.payload).toMatchObject({ customerId, ghanaCard: 'GHA-123456789-0' });
    expect(kept().map((row) => row.payload)).toEqual(['{}', '{}']);
  });

  it('after the shop key changed they are not sent as something nobody can read, but named to the manager', async () => {
    type(new Sealer(`shop_${'0'.repeat(64)}`));
    const sale = sell(0);
    const till = sync({ sealer: new Sealer(SHOP_KEY) });
    await till.syncNow();
    expect(arrived('sale.created')).toEqual([sale]);
    expect(supabase.bodies.join()).not.toContain('sealed');
    expect(till.problems()).toMatchObject(Array(2).fill({
      what: 'Customer details', refused: true, canRemove: true, reason: 'typed in before the shop key changed: remove it here and type it in again',
    }));
  });
});

describe('what the office changed', () => {
  const contract = (at: string, quantityDelta = -1) => ({
    changeId: `hp-${at}`, productId: shop.products.lastOne.product_id, quantityDelta, reasonCode: 'sale', refId: 'contract-sale', at,
  });

  it('nothing from before the first sync: a till starts with its own stock and prices', async () => {
    supabase.stock = [contract('2026-01-01T00:00:00.000Z')];
    await sync().syncNow();
    expect(supabase.pulls).toEqual([{ since: null, copyId: null }]);
    expect(onHand(db, shop.products.lastOne.product_id)).toBe(1);
  });

  it('the office and a till sell the last one: both count, once, and it is marked for a check', async () => {
    const till = sync();
    await till.syncNow();
    const last = shop.products.lastOne.product_id;
    sell(0, last);
    supabase.stock = [contract(inOneHour())];
    await till.syncNow();
    await till.syncNow();
    expect(onHand(db, last)).toBe(-1);
    expect(get(db, "SELECT quantity_delta, requires_review FROM stock_movements WHERE device_id = 'office'")).toEqual({ quantity_delta: -1, requires_review: 1 });
    expect(supabase.savedOf('stock.movement'), 'Supabase knows its own change').toEqual([]);
  });

  describe('prices: which one counts is decided in the office, and the till follows', () => {
    let water: string;
    let till: ShopSync;
    const price = () => get<{ unit_price: number }>(db, 'SELECT unit_price FROM products WHERE product_id = ?', water)!.unit_price;
    const counts = (amount: number, changeId = 'p1') => {
      supabase.copy = { ...supabase.copy, prices: [{ productId: water, price: amount, changeId }, { productId: 'not on this till', price: 1, changeId }] };
    };
    const sent = () => supabase.savedOf('product.upserted').filter((event) => event.aggregateId === water).map((event) => event.payload);

    beforeEach(async () => {
      water = shop.products.water.product_id;
      till = sync();
      await till.syncNow();
    });

    it('a price from the office is taken over at once, written down, and not sent back', async () => {
      const before = sent().length;
      // Two in a row, whatever the clocks say.
      for (const amount of [1_750, 175]) {
        counts(amount, `office-${amount}`);
        await till.syncNow();
        expect(price()).toBe(amount);
      }
      expect(sent()).toHaveLength(before);
      expect(all<{ details: string }>(db, "SELECT details FROM audit_log WHERE action = 'product.price_from_office' ORDER BY seq").map((row) => JSON.parse(row.details))).toEqual([
        { sku: 'WATER', oldPrice: 150, newPrice: 1_750, officeChange: 'office-1750' },
        { sku: 'WATER', oldPrice: 1_750, newPrice: 175, officeChange: 'office-175' },
      ]);
    });

    it('a price set on the till stays, until the office changes it once more', async () => {
      counts(175, 'office-1');
      await till.syncNow();
      supabase.judge = (event) => (event.aggregateId === water ? { status: 'refused', reason: 'not now' } : undefined);
      // As the products screen does it: straight in the table.
      run(db, 'UPDATE products SET unit_price = 180 WHERE product_id = ?', water);
      await till.syncNow();
      expect(price(), 'set after the till had the one from the office').toBe(180);
      counts(170, 'office-2');
      await till.syncNow();
      expect(price(), 'a refused record does not keep the office out').toBe(170);

      // The record says which change of the office the till had then, so the office can tell.
      supabase.judge = () => undefined;
      await till.retry();
      expect(sent().at(-1)).toMatchObject({ unit_price: 180, price_after: 'office-1' });
      expect(price()).toBe(170);
    });

    it('a record names the last change of the office, also one that left the price as it was', async () => {
      const deviceId = shop.tills[0]!.deviceId;
      expect(sent()[0]).toMatchObject({ unit_price: 150, price_after: null });
      counts(150, 'office-1');
      await till.syncNow();
      for (const change of [{ name: 'Still water' }, { unitPrice: 160 }]) {
        updateProduct(db, { deviceId, productId: water, ...change });
        await till.syncNow();
      }
      expect(sent().slice(1)).toMatchObject([
        { name: 'Still water', unit_price: 150, price_after: 'office-1' }, { unit_price: 160, price_after: 'office-1' },
      ]);
    });
  });

  describe('a product is sent as it stands, so an older record of it never arrives after a newer one', () => {
    const named = (name: string) => updateProduct(db, { deviceId: shop.tills[0]!.deviceId, productId: shop.products.water.product_id, name });
    const names = () => supabase.savedOf('product.upserted').map((event) => event.payload.name).filter((name) => name === 'Old name' || name === 'New name');

    it('one that was refused is not tried again once there is a newer one', async () => {
      supabase.judge = (event) => (event.payload.name === 'Old name' ? { status: 'refused', reason: 'not this one' } : undefined);
      const till = sync();
      named('Old name');
      await till.syncNow();
      expect(till.problems()).toHaveLength(1);
      named('New name');
      supabase.judge = () => undefined;
      await till.retry();
      expect(names()).toEqual(['New name']);
      expect(till.problems()).toEqual([]);
    });

    it.each(['refused', 'lost'] as const)('one that is on its way while somebody edits the product, and is %s', async (how) => {
      let first = true;
      const editNow = (name: unknown) => {
        if (name !== 'Old name' || !first) return false;
        first = false;
        named('New name');
        return true;
      };
      if (how === 'refused') supabase.judge = (event) => (editNow(event.payload.name) ? { status: 'refused', reason: 'not this one' } : undefined);
      else supabase.fail = (events) => (events.length === 1 && editNow(events[0]!.payload.name) ? 500 : undefined);
      const till = sync();
      await till.syncNow();
      named('Old name');
      await till.syncNow();
      await till.retry();
      expect(names()).toEqual(['New name']);
      expect(till.problems()).toEqual([]);
    });

  });

  it('the copy for managers is only in memory, and comes again only when it changed', async () => {
    supabase.copy = { contracts: [{ customer: 'Test Customer 77' }], payroll: [], customers: [], private: [], prices: [] };
    const till = sync();
    expect(till.copy()).toBeNull();
    await till.syncNow();
    expect(till.copy()?.data.contracts).toEqual([{ customer: 'Test Customer 77' }]);
    await till.syncNow();
    expect(supabase.pulls.at(-1)?.copyId).toBe(JSON.stringify(supabase.copy));
    expect(till.copy()?.data.contracts).toHaveLength(1);
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>) {
      expect(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()), name).not.toContain('Test Customer 77');
    }
  });

  it('a clock that is far off is reported', async () => {
    supabase.clockAheadMs = 10 * 60_000;
    const till = sync();
    await till.syncNow();
    expect(till.status().clockAheadMinutes).toBe(10);
  });
});
