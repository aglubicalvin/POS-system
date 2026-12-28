import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Staff who leave, and PINs that somebody else knows: an admin turns a person off or gives
 * them a new PIN. Both count at once, on every till. All data is fake.
 */
describe('staff: turning somebody off, and a new PIN', () => {
  let shop: Shop;
  let cashier: TillClient;
  let manager: TillClient;
  let admin: TillClient;
  let ama: string;

  const till = (n = 0) => new TillClient(shop.base, shop.tills[n]!.credential);
  const loginAs = (userId: string, pin: string, n = 0) => till(n).call('POST', '/api/login', { userId, pin });
  const change = (client: TillClient, body: object) => client.call('POST', '/api/staff', body);
  const listed = async (userId: string) => (await admin.call('GET', '/api/staff')).body.staff.find((s: any) => s.userId === userId);
  const logged = () =>
    (shop.db.prepare("SELECT action, actor_id, entity_id, details FROM audit_log WHERE action LIKE 'user.%' ORDER BY seq").all() as any[])
      .map((row) => ({ ...row, details: JSON.parse(row.details) }));

  beforeEach(async () => {
    shop = await startShop();
    ama = shop.tills[0]!.cashier.user_id;
    cashier = await till().login(ama, PINS.cashier[0]);
    manager = await till().login(shop.manager.user_id, PINS.manager);
    admin = await till().login(shop.admin.user_id, PINS.admin);
  });
  afterEach(() => shop.close());

  it('only an admin sees the list and changes it, and no PIN is in it, not even its hash', async () => {
    for (const client of [cashier, manager]) {
      expect((await client.call('GET', '/api/staff')).status).toBe(403);
      expect((await change(client, { userId: ama, isActive: false })).status).toBe(403);
      expect((await change(client, { userId: ama, pin: '9753' })).status).toBe(403);
    }
    expect((await till().call('GET', '/api/staff')).status).toBe(401);
    const { status, body } = await admin.call('GET', '/api/staff');
    expect(status).toBe(200);
    expect(body.staff).toHaveLength(5);
    expect(await listed(ama)).toEqual({ userId: ama, fullName: 'Cashier 1', role: 'cashier', isActive: true });
    expect(logged()).toEqual([]);
  });

  it('somebody who is turned off is out at once, on every till, and cannot log in again', async () => {
    const elsewhere = await till(1).login(ama, PINS.cashier[0]);
    const answer = await change(admin, { userId: ama, isActive: false });
    expect([answer.status, answer.body]).toEqual([200, { userId: ama, fullName: 'Cashier 1', role: 'cashier', isActive: false }]);
    for (const client of [cashier, elsewhere]) {
      const out = await client.call('GET', '/api/products');
      expect([out.status, out.body.code]).toEqual([401, 'login_ended']);
    }
    expect((await loginAs(ama, PINS.cashier[0])).body).toEqual({ ok: false, reason: 'inactive' });
    expect((await till().call('GET', '/api/users')).body.map((u: any) => u.userId)).not.toContain(ama);
    expect(await listed(ama)).toMatchObject({ isActive: false });
    expect((await manager.call('GET', '/api/products')).status).toBe(200);
  });

  it('a manager who is turned off approves nothing any more', async () => {
    await cashier.call('POST', '/api/shift', { openingFloat: 0 });
    await change(admin, { userId: shop.manager.user_id, isActive: false });
    const close = await cashier.call('POST', '/api/shift/close', {
      cashCount: 100_000,
      approval: { approverId: shop.manager.user_id, pin: PINS.manager, reason: 'counted twice' },
    });
    expect([close.status, close.body.code]).toEqual([403, 'approval_rejected']);
  });

  it('the shift of somebody who is turned off can still be closed by somebody else', async () => {
    await cashier.call('POST', '/api/shift', { openingFloat: 0 });
    await change(admin, { userId: ama, isActive: false });
    expect((await manager.call('POST', '/api/shift/close', { cashCount: 0 })).status).toBe(200);
  });

  it('turned on again, the same PIN works, and the log has both', async () => {
    await change(admin, { userId: ama, isActive: false });
    await change(admin, { userId: ama, isActive: true });
    expect((await cashier.call('GET', '/api/products')).status, 'the login from before stays ended').toBe(401);
    expect((await loginAs(ama, PINS.cashier[0])).status).toBe(200);
    expect(logged()).toEqual([
      { action: 'user.turned_off', actor_id: shop.admin.user_id, entity_id: ama, details: { fullName: 'Cashier 1', role: 'cashier' } },
      { action: 'user.turned_on', actor_id: shop.admin.user_id, entity_id: ama, details: { fullName: 'Cashier 1', role: 'cashier' } },
    ]);
  });

  it('the office hears of it, and the same change sent again changes and logs nothing', async () => {
    const queued = () => shop.db.prepare("SELECT payload FROM outbox WHERE event_type = 'user.upserted' AND aggregate_id = ?").all(ama) as Array<{ payload: string }>;
    await change(admin, { userId: ama, isActive: false });
    expect((await change(admin, { userId: ama, isActive: false })).status).toBe(200);
    expect(queued().map((row) => JSON.parse(row.payload).is_active)).toEqual([0]);
    expect(logged()).toHaveLength(1);
  });

  it('nobody turns themselves off, so there is always an admin left', async () => {
    const answer = await change(admin, { userId: shop.admin.user_id, isActive: false });
    expect([answer.status, answer.body.error]).toEqual([409, "You can't turn yourself off. Ask another admin."]);
    expect((await admin.call('GET', '/api/staff')).status).toBe(200);
  });

  it('a new PIN: the old one is dead, whoever was logged in with it is out, and a locked person is free', async () => {
    for (let i = 0; i < 5; i += 1) await loginAs(ama, '0000');
    expect((await loginAs(ama, PINS.cashier[0])).body.reason).toBe('locked');
    expect((await change(admin, { userId: ama, pin: '97531' })).status).toBe(200);
    expect((await cashier.call('GET', '/api/products')).status).toBe(401);
    expect((await loginAs(ama, PINS.cashier[0])).body.reason).toBe('bad-pin');
    expect((await loginAs(ama, '97531')).status).toBe(200);
    expect(logged()).toEqual([{ action: 'user.pin_changed', actor_id: shop.admin.user_id, entity_id: ama, details: { fullName: 'Cashier 1', role: 'cashier' } }]);
    expect(JSON.stringify(shop.db.prepare('SELECT * FROM outbox').all()) + JSON.stringify(logged())).not.toContain('97531');
  });

  it('an admin who changes their own PIN stays logged in here, and nowhere else', async () => {
    const elsewhere = await till(1).login(shop.admin.user_id, PINS.admin);
    expect((await change(admin, { userId: shop.admin.user_id, pin: '86420' })).status).toBe(200);
    expect((await admin.call('GET', '/api/staff')).status).toBe(200);
    expect((await elsewhere.call('GET', '/api/staff')).status).toBe(401);
  });

  it('refuses what cannot be right, and changes nothing', async () => {
    for (const [body, status, error] of [
      [{ userId: ama, pin: '123' }, 400, 'the PIN must be 4 to 8 digits'],
      [{ userId: ama, pin: 'abcd' }, 400, 'the PIN must be 4 to 8 digits'],
      [{ userId: ama, isActive: 'no' }, 400, 'isActive must be true or false'],
      [{ userId: ama }, 400, 'send isActive or pin'],
      [{ userId: 'nobody', isActive: false }, 404, 'This person is not in the staff list'],
    ] as const) {
      const answer = await change(admin, body);
      expect([answer.status, answer.body.error]).toEqual([status, error]);
    }
    expect((await loginAs(ama, PINS.cashier[0])).status).toBe(200);
    expect(logged()).toEqual([]);
  });
});
