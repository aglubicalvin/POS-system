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
      const changed = await save(client, { supplierId, ...VOLTA, name: 'Volta Drinks Ltd', email: '' });
      expect([changed.status, changed.body]).toEqual([200, { supplierId, name: 'Volta Drinks Ltd', phone: VOLTA.phone, email: null }]);
      expect((await list(client)).find((s: any) => s.supplierId === supplierId)).toEqual({
        supplierId, name: 'Volta Drinks Ltd', phone: VOLTA.phone, email: null, deliveries: 0, lastDeliveryAt: null,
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
    for (const supplierId of [randomUUID(), other]) {
      const answer = await save(manager, { supplierId, name: 'VOLTA  drinks' });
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
    const deliver = (supplierName: string) =>
      manager.call('POST', '/api/stock/receive', { deliveryId: randomUUID(), productId: shop.products.water.product_id, quantity: 1, unitCost: 75, supplierName });
    await deliver('Fake Dairy Ltd');
    const [dairy] = (await list()).filter((s: any) => s.name === 'Fake Dairy Ltd');
    expect(dairy).toMatchObject({ phone: null, email: null, deliveries: 1, lastDeliveryAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    await save(manager, { supplierId: dairy.supplierId, name: 'Fake Dairy Company' });
    await deliver('fake dairy company');
    expect((await list()).filter((s: any) => s.name.startsWith('Fake Dairy'))).toEqual([expect.objectContaining({ name: 'Fake Dairy Company', deliveries: 2 })]);
  });

  it('lists them by name, whatever the capitals', async () => {
    for (const name of ['beta', 'Alpha', 'Gamma']) await save(manager, { supplierId: randomUUID(), name });
    expect((await list()).map((s: any) => s.name).filter((name: string) => ['beta', 'Alpha', 'Gamma'].includes(name))).toEqual(['Alpha', 'beta', 'Gamma']);
  });
});
