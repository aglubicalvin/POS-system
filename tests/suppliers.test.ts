import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { count, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * The shop's suppliers: managers and admins look them up, add them and change them. A
 * cashier can't, whatever the screen shows: the server refuses. All data is fake.
 */
describe('suppliers', () => {
  let shop: Shop;
  let cashier: TillClient;
  let manager: TillClient;
  let admin: TillClient;
  const VOLTA = { name: 'Volta Drinks', phone: '030 000 0000', email: 'orders@volta.example' };

  const list = async (client = manager) => (await client.call('GET', '/api/suppliers')).body.suppliers;
  const save = (client: TillClient, body: unknown) => client.call('POST', '/api/suppliers', body);
  const find = async (supplierId: string) => (await list()).find((s: any) => s.supplierId === supplierId);
  /** As the page does it: the supplier as it is in the list now, with these changes. */
  const change = async (client: TillClient, supplierId: string, changes: object) => {
    const now = await find(supplierId);
    return save(client, { ...now, phone: now?.phone ?? '', email: now?.email ?? '', ...changes });
  };
  const deliver = (supplierName: string) =>
    manager.call('POST', '/api/stock/receive', { deliveryId: randomUUID(), productId: shop.products.water.product_id, quantity: 1, unitCost: 75, supplierName });
  const logged = () =>
    (shop.db.prepare("SELECT action, actor_id, entity_id, details FROM audit_log WHERE action LIKE 'supplier.%' ORDER BY seq").all() as any[]).map((row) => ({
      ...row,
      details: JSON.parse(row.details),
    }));

  beforeEach(async () => {
    shop = await startShop();
    const at = (userId: string, pin: string) => new TillClient(shop.base, shop.tills[0]!.credential).login(userId, pin);
    cashier = await at(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    manager = await at(shop.manager.user_id, PINS.manager);
    admin = await at(shop.admin.user_id, PINS.admin);
  });
  afterEach(() => shop.close());

  it('a cashier can neither read nor save them, and somebody not logged in even less', async () => {
    const before = count(shop.db, 'suppliers');
    expect((await cashier.call('GET', '/api/suppliers')).status).toBe(403);
    expect((await save(cashier, { supplierId: randomUUID(), ...VOLTA })).status).toBe(403);
    const nobody = new TillClient(shop.base, shop.tills[0]!.credential);
    expect((await nobody.call('GET', '/api/suppliers')).status).toBe(401);
    expect((await save(nobody, { supplierId: randomUUID(), ...VOLTA })).status).toBe(401);
    expect([count(shop.db, 'suppliers'), logged()]).toEqual([before, []]);
  });

  for (const who of ['manager', 'admin'] as const) {
    it(`${who}: adds one, changes it, and both are in the activity log with old and new`, async () => {
      const [client, person] = who === 'manager' ? [manager, shop.manager] : [admin, shop.admin];
      const supplierId = randomUUID();
      const added = await save(client, { supplierId, name: '  Volta   Drinks ', phone: ' 030 000 0000 ', email: VOLTA.email });
      expect([added.status, added.body]).toEqual([200, { supplierId, ...VOLTA }]);
      const changed = await change(client, supplierId, { name: 'Volta Drinks Ltd', email: '' });
      expect([changed.status, changed.body]).toEqual([200, { supplierId, name: 'Volta Drinks Ltd', phone: VOLTA.phone, email: null }]);
      expect((await list(client)).find((s: any) => s.supplierId === supplierId)).toEqual({
        supplierId, name: 'Volta Drinks Ltd', phone: VOLTA.phone, email: null, deliveries: 0, lastDeliveryAt: null, updatedAt: expect.any(String),
      });
      expect(logged()).toEqual([
        { action: 'supplier.created', actor_id: person.user_id, entity_id: supplierId, details: VOLTA },
        {
          action: 'supplier.changed',
          actor_id: person.user_id,
          entity_id: supplierId,
          details: { name: { from: 'Volta Drinks', to: 'Volta Drinks Ltd' }, email: { from: VOLTA.email, to: null } },
        },
      ]);
    });
  }

  it('the same one sent again is saved once', async () => {
    const body = { supplierId: randomUUID(), ...VOLTA };
    const answers = await Promise.all([save(manager, body), save(manager, body), save(admin, body)]);
    expect(answers.map((a) => a.status)).toEqual([200, 200, 200]);
    expect((await list()).filter((s: any) => s.name === VOLTA.name)).toHaveLength(1);
    expect(logged()).toHaveLength(1);
  });

  it('refuses a name that is taken, however it is written, and says by whom', async () => {
    await save(manager, { supplierId: randomUUID(), ...VOLTA });
    const other = randomUUID();
    await save(manager, { supplierId: other, name: 'Fake Dairy Ltd' });
    const taken = { name: 'VOLTA  drinks' };
    for (const answer of [await save(manager, { supplierId: randomUUID(), ...taken }), await change(manager, other, taken)]) {
      expect([answer.status, answer.body.error]).toEqual([409, 'Volta Drinks is in the list already']);
    }
    expect((await list()).map((s: any) => s.name)).toContain('Fake Dairy Ltd');
  });

  it('refuses what cannot be right, and saves nothing', async () => {
    const before = count(shop.db, 'suppliers');
    for (const [wrong, error] of [
      [{ supplierId: 'x' }, 'supplierId must be a UUID'],
      [{ name: '   ' }, 'Enter the name of the supplier (at most 80 characters)'],
      [{ name: 'a'.repeat(81) }, 'Enter the name of the supplier (at most 80 characters)'],
      [{ phone: '1'.repeat(41) }, 'A telephone number is at most 40 characters'],
      [{ email: 'orders' }, 'Enter an e-mail address like orders@example.com'],
      [{ email: 'a@b@example.com' }, 'Enter an e-mail address like orders@example.com'],
    ] as const) {
      const answer = await save(manager, { supplierId: randomUUID(), ...VOLTA, ...wrong });
      expect([answer.status, answer.body.error]).toEqual([400, error]);
    }
    expect([count(shop.db, 'suppliers'), logged()]).toEqual([before, []]);
  });

  it('counts the deliveries, also of a supplier that a delivery put in the list, and they follow a new name', async () => {
    await deliver('Fake Dairy Ltd');
    const [dairy] = (await list()).filter((s: any) => s.name === 'Fake Dairy Ltd');
    expect(dairy).toMatchObject({ phone: null, email: null, deliveries: 1, lastDeliveryAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    await change(manager, dairy.supplierId, { name: 'Fake Dairy Company' });
    await deliver('fake dairy company');
    expect((await list()).filter((s: any) => s.name.startsWith('Fake Dairy'))).toEqual([expect.objectContaining({ name: 'Fake Dairy Company', deliveries: 2 })]);
  });

  it('a form opened before somebody else changed the supplier saves nothing over it', async () => {
    const supplierId = randomUUID();
    await save(manager, { supplierId, ...VOLTA });
    const opened = await find(supplierId);
    await change(admin, supplierId, { phone: '030 999 9999' });
    const late = await save(manager, { ...opened, email: 'new@volta.example' });
    expect([late.status, late.body.error]).toEqual([409, 'Somebody else has changed Volta Drinks meanwhile. Nothing was saved now: open it from the list again.']);
    expect(await find(supplierId)).toMatchObject({ phone: '030 999 9999', email: VOLTA.email });
    expect(logged().map((row) => row.action)).toEqual(['supplier.created', 'supplier.changed']);
  });

  it('what is sent again after somebody else changed it takes nothing back', async () => {
    const supplierId = randomUUID();
    const created = { supplierId, ...VOLTA };
    await save(manager, created);
    const edit = { ...(await find(supplierId)), phone: '1' };
    await save(manager, edit);
    expect((await save(manager, edit)).status, 'the same change again').toBe(200);
    await change(admin, supplierId, { name: 'Volta Drinks Ltd', phone: '2' });
    const again = await save(manager, created);
    expect([again.status, again.body]).toEqual([200, { supplierId, name: 'Volta Drinks Ltd', phone: '2', email: VOLTA.email }]);
    expect((await save(manager, edit)).status).toBe(409);
    expect(await find(supplierId)).toMatchObject({ name: 'Volta Drinks Ltd', phone: '2' });
    expect(logged()).toHaveLength(3);
  });

  it('a change of a supplier that is not there is refused', async () => {
    const answer = await save(manager, { supplierId: randomUUID(), ...VOLTA, updatedAt: '2026-12-26T00:00:00.000Z' });
    expect([answer.status, answer.body.error]).toEqual([409, 'This supplier is not in the list']);
  });

  it('a delivery finds its supplier whatever the spaces and capitals, also beyond A to Z', async () => {
    await save(manager, { supplierId: randomUUID(), ...VOLTA });
    await save(manager, { supplierId: randomUUID(), name: 'Ɔdɔ Foods' });
    const before = count(shop.db, 'suppliers');
    for (const name of ['Volta  Drinks', ' volta drinks ', 'ɔdɔ foods']) expect((await deliver(name)).status, name).toBe(201);
    expect(count(shop.db, 'suppliers')).toBe(before);
    const same = await save(manager, { supplierId: randomUUID(), name: 'ɔdɔ FOODS' });
    expect([same.status, same.body.error]).toEqual([409, 'Ɔdɔ Foods is in the list already']);
  });

  it('a supplier that a delivery put in the list is in the activity log too', async () => {
    await deliver('Accra  Mills');
    const [mills] = (await list()).filter((s: any) => s.name === 'Accra Mills');
    expect(logged()).toEqual([{ action: 'supplier.created', actor_id: shop.manager.user_id, entity_id: mills.supplierId, details: { name: 'Accra Mills', phone: null, email: null } }]);
  });

  it('two that an earlier version let in under one name can both still be changed', async () => {
    await save(manager, { supplierId: randomUUID(), ...VOLTA });
    const supplierId = randomUUID();
    shop.db.prepare("INSERT INTO suppliers (supplier_id, device_id, name, created_at, updated_at) VALUES (?, 'x', 'Volta  Drinks', 'x', 'x')").run(supplierId);
    expect((await change(manager, supplierId, { phone: '1' })).status).toBe(200);
    expect((await change(manager, supplierId, { name: 'Volta Drinks Tema' })).status).toBe(200);
  });

  it('lists them by name, whatever the capitals', async () => {
    for (const name of ['beta', 'Alpha', 'Gamma']) await save(manager, { supplierId: randomUUID(), name });
    expect((await list()).map((s: any) => s.name).filter((name: string) => ['beta', 'Alpha', 'Gamma'].includes(name))).toEqual(['Alpha', 'beta', 'Gamma']);
  });
});
