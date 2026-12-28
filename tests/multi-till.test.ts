import { afterEach, describe, expect, it } from 'vitest';
import { count, onHand, openShifts, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Launch run A, phase 1: one till server, three till PCs on the shop network.
 * Each till is its own paired device; they sell from one database at once.
 * Nothing may be sold twice, lost, or answered from another till's sale.
 */
let shop: Shop | undefined;
afterEach(async () => {
  await shop?.close();
  shop = undefined;
});

async function threeTills(s: Shop): Promise<TillClient[]> {
  return Promise.all(
    s.tills.map((till, index) => new TillClient(s.base, till.credential).login(till.cashier.user_id, PINS.cashier[index]!)),
  );
}

const sellOne = (productId: string, extra: Record<string, unknown> = {}) => ({
  lines: [{ productId, quantity: 1 }],
  paymentMethod: 'cash',
  ...extra,
});

describe('a browser on the shop network', () => {
  it('gets the app page, but no API until the till is paired', async () => {
    shop = await startShop();
    const stranger = new TillClient(shop.base, undefined);
    expect((await fetch(shop.base)).status).toBe(200);
    for (const [method, path, body] of [
      ['GET', '/api/users', undefined],
      ['POST', '/api/login', { userId: shop.admin.user_id, pin: PINS.admin }],
      ['GET', '/api/products', undefined],
      ['POST', '/api/checkout', sellOne(shop.products.water.product_id)],
    ] as const) {
      const reply = await stranger.call(method, path, body);
      expect(reply.status, `${method} ${path}`).toBe(401);
      expect(reply.body.code).toBe('device_not_paired');
    }
    const forged = new TillClient(shop.base, `${shop.tills[0]!.deviceId}.not-the-secret`);
    expect((await forged.call('GET', '/api/users')).status).toBe(401);
  });

  it('is paired by an admin PIN only, and becomes a till of its own', async () => {
    shop = await startShop();
    const browser = new TillClient(shop.base, undefined);
    const admins = await browser.call('GET', '/api/pair/admins');
    expect(admins.status).toBe(200);
    expect(admins.body).toEqual([{ userId: shop.admin.user_id, fullName: 'Esi Admin' }]);

    const wrong = await browser.call('POST', '/api/pair', { name: 'TILL-4', adminId: shop.admin.user_id, pin: '0000' });
    expect(wrong.status).toBe(401);
    const manager = await browser.call('POST', '/api/pair', { name: 'TILL-4', adminId: shop.manager.user_id, pin: PINS.manager });
    expect(manager.status).toBe(403);
    const devicesBefore = count(shop.db, 'devices');

    const paired = await browser.call('POST', '/api/pair', { name: 'TILL-4', adminId: shop.admin.user_id, pin: PINS.admin });
    expect(paired.status).toBe(201);
    expect(paired.body.deviceName).toBe('TILL-4');
    expect(count(shop.db, 'devices')).toBe(devicesBefore + 1);
    const action = shop.db.prepare("SELECT action, actor_id FROM audit_log WHERE action = 'device.paired'").get() as {
      actor_id: string;
    };
    expect(action.actor_id).toBe(shop.admin.user_id);
    // The secret is stored hashed only.
    expect(JSON.stringify(shop.db.prepare('SELECT * FROM device_pairings').all())).not.toContain(
      paired.body.credential.split('.')[1],
    );

    const till4 = new TillClient(shop.base, paired.body.credential);
    expect((await till4.call('GET', '/api/users')).status).toBe(200);
    await till4.login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await till4.call('POST', '/api/shift', { openingFloat: 0 })).status).toBe(200);
    const sale = await till4.call('POST', '/api/checkout', sellOne(shop.products.water.product_id));
    expect(sale.status).toBe(201);
    const row = shop.db.prepare('SELECT device_id FROM sales WHERE sale_id = ?').get(sale.body.saleId) as { device_id: string };
    expect(row.device_id).toBe(paired.body.deviceId);
  });

  it('cannot reuse another till\'s session token', async () => {
    shop = await startShop();
    const [till1] = await threeTills(shop);
    const till2NoSession = new TillClient(shop.base, shop.tills[1]!.credential);
    till2NoSession.token = till1!.token;
    const reply = await till2NoSession.call('GET', '/api/products');
    expect(reply.status).toBe(401);
  });

  it('ends a session after the idle limit', async () => {
    shop = await startShop({ sessionIdleMs: 1_000 });
    const till1 = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await till1.call('GET', '/api/products')).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    expect((await till1.call('GET', '/api/products')).status).toBe(401);
  });
});

describe('PIN guessing from the network', () => {
  it('is rate-limited per address before any PIN is checked, so it cannot lock out a manager', async () => {
    shop = await startShop();
    const till = new TillClient(shop.base, shop.tills[0]!.credential);
    const statuses: number[] = [];
    // Spread over several accounts so no single account's own lockout is what stops it.
    for (let attempt = 0; attempt < 12; attempt += 1) {
      const target = [shop.tills[0]!.cashier, shop.tills[1]!.cashier, shop.tills[2]!.cashier][attempt % 3]!;
      statuses.push((await till.call('POST', '/api/login', { userId: target.user_id, pin: '0000' })).status);
    }
    expect(statuses.slice(0, 10).every((status) => status === 401)).toBe(true);
    expect(statuses.slice(10)).toEqual([429, 429]);

    // Once limited, a manager PIN attempt is refused WITHOUT counting against the manager.
    const before = shop.db.prepare('SELECT failed_attempts FROM users WHERE user_id = ?').get(shop.manager.user_id);
    expect((await till.call('POST', '/api/login', { userId: shop.manager.user_id, pin: '0000' })).status).toBe(429);
    expect(shop.db.prepare('SELECT failed_attempts FROM users WHERE user_id = ?').get(shop.manager.user_id)).toEqual(before);
  });

  it('also limits pairing attempts', async () => {
    shop = await startShop();
    const browser = new TillClient(shop.base, undefined);
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push((await browser.call('POST', '/api/pair', { name: 'X', adminId: shop.admin.user_id, pin: '0000' })).status);
    }
    expect(statuses.at(-1)).toBe(429);
  });
});

describe('three tills selling at once', () => {
  it('the last unit is sold exactly once', async () => {
    shop = await startShop();
    openShifts(shop);
    const tills = await threeTills(shop);
    const replies = await Promise.all(tills.map((till) => till.call('POST', '/api/checkout', sellOne(shop!.products.lastOne.product_id))));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    for (const refused of replies.filter((r) => r.status !== 201)) expect(refused.body.error).toMatch(/not enough stock/);
    expect(onHand(shop.db, shop.products.lastOne.product_id)).toBe(0);
    expect(count(shop.db, 'sales')).toBe(1);
  });

  it('loses and doubles nothing over 30 concurrent sales', async () => {
    shop = await startShop();
    openShifts(shop);
    const tills = await threeTills(shop);
    const before = onHand(shop.db, shop.products.water.product_id);
    const replies = await Promise.all(
      Array.from({ length: 30 }, (_, i) => tills[i % 3]!.call('POST', '/api/checkout', sellOne(shop!.products.water.product_id))),
    );
    expect(replies.every((r) => r.status === 201)).toBe(true);
    expect(count(shop.db, 'sales')).toBe(30);
    expect(count(shop.db, 'payments')).toBe(30);
    expect(new Set(replies.map((r) => r.body.receiptNumber)).size).toBe(30);
    expect(onHand(shop.db, shop.products.water.product_id)).toBe(before - 30);
    const perDevice = shop.db.prepare('SELECT device_id, COUNT(*) AS n FROM sales GROUP BY device_id').all() as Array<{ n: number }>;
    expect(perDevice.map((row) => row.n)).toEqual([10, 10, 10]);
  });

  it('a card reference is used once across all tills, even at the same moment', async () => {
    shop = await startShop();
    openShifts(shop);
    const tills = await threeTills(shop);
    const water = shop.products.water.product_id;
    const card = (reference: string) => sellOne(water, { paymentMethod: undefined, payments: [{ method: 'card', amount: 150, reference }] });
    const replies = await Promise.all(tills.map((till) => till.call('POST', '/api/checkout', card('CARD-SAME-1'))));
    expect(replies.map((r) => r.status).sort()).toEqual([201, 400, 400]);
    expect((await tills[1]!.call('POST', '/api/checkout', card('card-same-1 '))).status).toBe(400);
    expect(count(shop.db, 'sales')).toBe(1);
  });
});

describe('a repeated checkout key', () => {
  it('returns the original sale only to the same till and cashier', async () => {
    shop = await startShop();
    openShifts(shop);
    const [till1, till2] = await threeTills(shop);
    const cart = sellOne(shop.products.water.product_id, { checkoutKey: 'cart-key-0001' });
    const first = await till1!.call('POST', '/api/checkout', cart);
    expect(first.status).toBe(201);

    const again = await till1!.call('POST', '/api/checkout', cart);
    expect(again.status).toBe(200);
    expect(again.body.saleId).toBe(first.body.saleId);

    const otherTill = await till2!.call('POST', '/api/checkout', cart);
    expect(otherTill.status).toBe(409);
    expect(JSON.stringify(otherTill.body)).not.toContain(first.body.saleId);
    expect(JSON.stringify(otherTill.body)).not.toContain(first.body.receiptNumber);

    // Same till, a different cashier logged in.
    const otherCashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.manager.user_id, PINS.manager);
    const refused = await otherCashier.call('POST', '/api/checkout', cart);
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).not.toContain(first.body.saleId);
    expect(count(shop.db, 'sales')).toBe(1);
  });
});

describe('cash-up', () => {
  it('closes a shift exactly once when two requests arrive together', async () => {
    shop = await startShop();
    const [till1] = await threeTills(shop);
    expect((await till1!.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
    await till1!.call('POST', '/api/checkout', sellOne(shop.products.water.product_id));
    const replies = await Promise.all([
      till1!.call('POST', '/api/shift/close', { cashCount: 5_150 }),
      till1!.call('POST', '/api/shift/close', { cashCount: 5_150 }),
    ]);
    expect(replies.map((r) => r.status).sort()).toEqual([200, 409]);
    const ok = replies.find((r) => r.status === 200)!;
    expect(ok.body).toMatchObject({ expectedCash: 5_150, variance: 0 });
    expect((shop.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE action = 'shift.closed'").get() as { n: number }).n).toBe(1);
  });

  it('two tills close their own shifts at once, each with its own expected cash', async () => {
    shop = await startShop();
    const [till1, till2] = await threeTills(shop);
    await till1!.call('POST', '/api/shift', { openingFloat: 1_000 });
    await till2!.call('POST', '/api/shift', { openingFloat: 2_000 });
    await till1!.call('POST', '/api/checkout', sellOne(shop.products.water.product_id));
    await till2!.call('POST', '/api/checkout', { lines: [{ productId: shop.products.water.product_id, quantity: 2 }], paymentMethod: 'cash' });
    const [closed1, closed2] = await Promise.all([
      till1!.call('POST', '/api/shift/close', { cashCount: 1_150 }),
      till2!.call('POST', '/api/shift/close', { cashCount: 2_300 }),
    ]);
    expect(closed1).toMatchObject({ status: 200, body: { expectedCash: 1_150, variance: 0 } });
    expect(closed2).toMatchObject({ status: 200, body: { expectedCash: 2_300, variance: 0 } });
  });

  it('a short drawer needs a manager PIN to close', async () => {
    shop = await startShop();
    const [till1] = await threeTills(shop);
    await till1!.call('POST', '/api/shift', { openingFloat: 10_000 });
    const short = await till1!.call('POST', '/api/shift/close', { cashCount: 9_000 });
    expect(short.status).toBe(403);
    expect(short.body.code).toBe('approval_required');
    const approved = await till1!.call('POST', '/api/shift/close', {
      cashCount: 9_000,
      approval: { approverId: shop.manager.user_id, pin: PINS.manager, reason: 'counted twice' },
    });
    expect(approved).toMatchObject({ status: 200, body: { expectedCash: 10_000, variance: -1_000 } });
  });
});
