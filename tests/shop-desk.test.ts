import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, get, run } from '../src/db/db.ts';
import { queueCustomerEntry, readCustomerEntry } from '../src/domain/customer-details.ts';
import { newUuid } from '../src/domain/ids.ts';
import { Sealer } from '../src/domain/sealed-payload.ts';
import { ShopSync } from '../src/sync/shop-sync.ts';
import { FakeSupabase, SHOP_KEY } from './helpers/fake-supabase.ts';
import { PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * What the till's own pages ask the till server: the office's lists, the sync, and customers
 * typed in at the till. The server decides who may see what, whatever a page shows.
 */
let supabase: FakeSupabase;
let shop: Shop;
let sync: ShopSync;
let cashier: TillClient;
let manager: TillClient;

const ESI = newUuid();
const contract = { contract_id: newUuid(), customer_id: ESI, full_name: 'Esi Addo', phone: '0244123456', remaining_balance: 390_000 };

beforeEach(async () => {
  supabase = new FakeSupabase();
  supabase.copy = {
    contracts: [contract],
    payroll: [{ deduction_id: newUuid(), deduction_month: '2026-12', customer_id: ESI, full_name: 'Esi Addo', amount: 32_500 }],
    customers: [{ customer_id: ESI, staff_number: '00123', full_name: 'Esi Addo', company: 'GES', phone: '*******456', is_active: true }],
    private: [{
      customer_id: ESI, ghana_card: 'GHA-*******89-0', has_district_station: true,
      witnesses: [{ witness_id: newUuid(), contract_id: contract.contract_id, full_name: 'K*** M***', phone: '*******654', ghana_card: null, has_address: true, form_signed_on: '2026-12-20', form_checked_by: 'Kofi Manager' }],
    }],
    prices: [],
  };
  await supabase.start();
  shop = await startShop({}, {
    shop: (db, tills) => {
      const sealer = new Sealer(SHOP_KEY);
      sync = new ShopSync(db, supabase.client(), { deviceId: tills[0]!.deviceId, sealer });
      return { sync, sealer };
    },
  });
  await sync.syncNow();
  const as = (till: number, userId: string, pin: string) => new TillClient(shop.base, shop.tills[till]!.credential).login(userId, pin);
  cashier = await as(1, shop.tills[1]!.cashier.user_id, PINS.cashier[1]!);
  manager = await as(0, shop.manager.user_id, PINS.manager);
});

afterEach(async () => {
  await shop.close();
  await supabase.stop();
});

const logged = (action: string) => all<{ actor_id: string; details: string }>(shop.db, 'SELECT actor_id, details FROM audit_log WHERE action = ?', action);
const kofi = (pin: string = PINS.manager) => ({ approverId: shop.manager.user_id, pin, reason: 'new customer' });
const typed = (more: Record<string, unknown> = {}) => ({
  requestId: newUuid(), fullName: 'Yaw Boateng', staffNumber: '777', phone: '0207654321', ghanaCard: 'GHA1112223334', districtStation: 'Kumasi',
  witness: { fullName: 'Ama Serwaa', phone: '0201112223', ghanaCard: '', address: 'AK-1', formSignedOn: '2026-12-21' }, ...more,
});
/** Kofi's PIN for the details of this customer, or of somebody new. */
const approved = async (customerId: string | null = null) =>
  (await cashier.call('POST', '/api/shop/customers/approve', { ...kofi(), customerId })).body.approvalId as string;

describe('hire purchase and payroll at a till', () => {
  it('managers get the lists with the time they are from, and every opening is in the activity log', async () => {
    const contracts = await manager.call('GET', '/api/shop/contracts');
    expect(contracts).toMatchObject({ status: 200, body: { at: expect.any(String), contracts: [contract] } });
    expect(await manager.call('GET', '/api/shop/payroll')).toMatchObject({ status: 200, body: { at: expect.any(String), payroll: [{ amount: 32_500 }] } });
    await manager.call('GET', '/api/shop/contracts');
    expect(logged('hp.list_opened').map((row) => row.actor_id)).toEqual([shop.manager.user_id, shop.manager.user_id]);
    expect(logged('payroll.list_opened')).toHaveLength(1);
  });

  it('a cashier gets neither of them, nor the error list, and nobody without a login gets anything', async () => {
    for (const [method, path] of [
      ['GET', '/api/shop/contracts'], ['GET', '/api/shop/payroll'], ['GET', '/api/shop/problems'],
      ['POST', '/api/shop/problems/retry'], ['POST', '/api/shop/problems/remove'],
    ] as const) {
      expect((await cashier.call(method, path, method === 'POST' ? {} : undefined)).status, path).toBe(403);
      expect((await new TillClient(shop.base, shop.tills[1]!.credential).call(method, path, method === 'POST' ? {} : undefined)).status, path).toBe(401);
    }
    expect(logged('hp.list_opened')).toEqual([]);
  });

  it('the lists are only in memory: the till\'s file and its backups never hold them', async () => {
    await manager.call('GET', '/api/shop/contracts');
    const tables = all<{ name: string }>(shop.db, "SELECT name FROM sqlite_master WHERE type = 'table'");
    expect(tables.flatMap(({ name }) => all(shop.db, `SELECT * FROM "${name}"`)).map((row) => JSON.stringify(row)).join()).not.toMatch(/Esi Addo|0244123456/);
  });

  it('a till that is not connected says so', async () => {
    const alone = await startShop();
    try {
      const client = await new TillClient(alone.base, alone.tills[0]!.credential).login(alone.manager.user_id, PINS.manager);
      expect(await client.call('GET', '/api/shop/status')).toEqual({ status: 200, body: { connected: false } });
      for (const path of ['contracts', 'payroll', 'customers', 'problems']) {
        expect(await client.call('GET', `/api/shop/${path}`)).toEqual({ status: 409, body: { error: "This till isn't connected to the office yet. An admin does that on the server PC." } });
      }
    } finally {
      await alone.close();
    }
  });
});

describe('the sync, as everybody sees it', () => {
  it('any paired till can ask when the last sync was; asking does not keep somebody logged in', async () => {
    const nobody = new TillClient(shop.base, shop.tills[2]!.credential);
    expect(await nobody.call('GET', '/api/shop/status')).toMatchObject({
      status: 200, body: { connected: true, lastSyncedAt: expect.any(String), toSend: 0, refused: 0, problem: null },
    });
    expect((await new TillClient(shop.base, undefined).call('GET', '/api/shop/status')).status, 'a till that is not paired').toBe(401);
  });

  it('a manager sees what was refused and why, and can try it again', async () => {
    supabase.judge = (event) => (event.eventType === 'product.upserted' ? { status: 'refused', reason: 'no such product' } : undefined);
    run(shop.db, "UPDATE products SET name = 'Water 500ml', updated_at = '2026-12-23T08:00:00.000Z' WHERE sku = 'WATER'");
    await sync.syncNow();
    expect((await manager.call('GET', '/api/shop/problems')).body).toMatchObject([
      { what: 'Product WATER Water 500ml', refused: true, reason: 'no such product', canRemove: false },
    ]);
    supabase.judge = () => undefined;
    expect((await manager.call('POST', '/api/shop/problems/retry', {})).body).toMatchObject({ status: { toSend: 0, refused: 0 }, problems: [] });
  });
});

describe('customers at a till', () => {
  it('everybody sees them masked, a cashier without a word about contracts, and each opening is logged', async () => {
    const { status, body } = await cashier.call('GET', '/api/shop/customers');
    expect(status).toBe(200);
    expect(body.customers).toEqual([{
      customerId: ESI, number: 'C-0001', fullName: 'Esi Addo', staffNumber: '00123', company: 'GES', phone: '*******456', isActive: true, waiting: false,
      ghanaCard: 'GHA-*******89-0', hasDistrictStation: true,
      witnesses: [{ fullName: 'K*** M***', phone: '*******654', ghanaCard: null, hasAddress: true, formSignedOn: '2026-12-20', formCheckedBy: 'Kofi Manager' }],
    }]);
    expect(JSON.stringify(body)).not.toContain(contract.contract_id);
    expect(logged('customer.list_opened').map((row) => row.actor_id)).toEqual([shop.tills[1]!.cashier.user_id]);
  });

  it('a cashier types somebody in after a manager\'s PIN; it is sent at once, with both names, and comes back masked only', async () => {
    const approvalId = await approved();
    const saved = await cashier.call('POST', '/api/shop/customers', { ...typed(), approvalId });
    expect(saved).toEqual({ status: 201, body: { customerId: expect.any(String) } });
    await sync.syncNow();
    const by = { enteredBy: shop.tills[1]!.cashier.user_id, approvedBy: shop.manager.user_id };
    expect(['customer.added', 'customer.private_saved', 'hp.witness_saved'].map((type) => supabase.savedOf(type)[0]?.payload)).toMatchObject([
      { customerId: saved.body.customerId, fullName: 'Yaw Boateng', staffNumber: '777', ...by },
      { customerId: saved.body.customerId, ghanaCard: 'GHA-111222333-4', districtStation: 'Kumasi', ...by },
      { customerId: saved.body.customerId, fullName: 'Ama Serwaa', address: 'AK-1', formSignedOn: '2026-12-21', ...by },
    ]);
    expect(all(shop.db, "SELECT DISTINCT payload, status FROM outbox WHERE aggregate_type = 'customer'"), 'and gone from the till').toEqual([{ payload: '{}', status: 'acked' }]);
  });

  it('while the internet is down it waits, masked and marked, and more can be typed in for the same person', async () => {
    await supabase.stop();
    const { body: { customerId } } = await cashier.call('POST', '/api/shop/customers', { ...typed({ witness: null }), approvalId: await approved() });
    const more = { requestId: newUuid(), customerId, witness: { fullName: 'Ama Serwaa' } };
    expect((await cashier.call('POST', '/api/shop/customers', { ...more, approvalId: await approved(customerId) })).status).toBe(201);
    expect((await cashier.call('GET', '/api/shop/customers')).body.customers).toContainEqual({
      customerId, number: 'C-0002', fullName: 'Yaw Boateng', staffNumber: '777', company: null, phone: '*******321', isActive: true, waiting: true,
      ghanaCard: 'GHA-*******33-4', hasDistrictStation: true,
      witnesses: [{ fullName: 'A*** S***', phone: null, ghanaCard: null, hasAddress: false, formSignedOn: null, formCheckedBy: null }],
    });
    await supabase.start();
    await sync.syncNow();
    expect(supabase.savedOf('hp.witness_saved')[0]!.payload).toMatchObject({ customerId, fullName: 'Ama Serwaa' });
  });

  it('somebody who is sent stays in the list until the copy with them is here, so nobody types them in twice', async () => {
    supabase.fail = (events) => (events.length === 0 ? 503 : undefined); // the records get through, the copy doesn't come
    const { body: { customerId } } = await manager.call('POST', '/api/shop/customers', typed({ witness: null }));
    await sync.syncNow();
    expect(supabase.savedOf('customer.added')).toHaveLength(1);
    const theirs = async () => (await cashier.call('GET', '/api/shop/customers')).body.customers.filter((each: any) => each.customerId === customerId);
    expect(await theirs()).toMatchObject([{ fullName: 'Yaw Boateng', ghanaCard: 'GHA-*******33-4', waiting: false }]);
    expect((await manager.call('POST', '/api/shop/customers', typed({ fullName: 'Somebody Else' }))).status, 'the staff number is taken').toBe(409);

    supabase.fail = () => undefined;
    await sync.syncNow();
    expect(await theirs()).toMatchObject([{ fullName: 'Yaw Boateng', staffNumber: '777', waiting: false }]);
    expect(all(shop.db, "SELECT DISTINCT payload FROM outbox WHERE aggregate_type = 'customer'"), 'and gone from the till').toEqual([{ payload: '{}' }]);
  });

  it('without a manager\'s approval a cashier saves nothing: not without one, not with their own PIN, a wrong PIN or somebody who left', async () => {
    const { user_id: cashierId } = shop.tills[1]!.cashier;
    expect(await cashier.call('POST', '/api/shop/customers', typed())).toMatchObject({ status: 403, body: { code: 'approval_required' } });
    expect(await cashier.call('POST', '/api/shop/customers', { ...typed(), approvalId: newUuid() })).toMatchObject({ status: 403, body: { code: 'approval_required' } });
    for (const by of [kofi('0000'), { approverId: cashierId, pin: PINS.cashier[1]!, reason: 'x' }]) {
      expect(await cashier.call('POST', '/api/shop/customers/approve', by)).toMatchObject({ status: 403, body: { code: 'approval_rejected' } });
    }
    const approvalId = await approved();
    run(shop.db, 'UPDATE users SET is_active = 0 WHERE user_id = ?', shop.manager.user_id);
    expect((await cashier.call('POST', '/api/shop/customers', { ...typed(), approvalId })).status, 'the manager left meanwhile').toBe(403);
    expect(get(shop.db, "SELECT COUNT(*) AS n FROM outbox WHERE aggregate_type = 'customer'")).toEqual({ n: 0 });
  });

  it('an approval is for one customer, one cashier and one till, and runs out', async () => {
    const approvalId = await approved();
    const other = await new TillClient(shop.base, shop.tills[2]!.credential).login(shop.tills[2]!.cashier.user_id, PINS.cashier[2]!);
    expect((await other.call('POST', '/api/shop/customers', { ...typed(), approvalId })).status, 'somebody else').toBe(403);
    expect((await cashier.call('POST', '/api/shop/customers', { ...typed({ ghanaCard: '1' }), approvalId })).status, 'a mistake does not use it up').toBe(400);
    const request = { ...typed(), approvalId };
    expect((await cashier.call('POST', '/api/shop/customers', request)).status).toBe(201);
    expect((await cashier.call('POST', '/api/shop/customers', request)).status, 'the same again, after a lost answer').toBe(201);
    expect((await cashier.call('POST', '/api/shop/customers', { ...typed({ staffNumber: '888' }), approvalId })).status, 'a second customer').toBe(403);

    const late = await approved();
    run(shop.db, 'UPDATE approvals SET created_at = ? WHERE approval_id = ?', new Date(Date.now() - 16 * 60_000).toISOString(), late);
    expect((await cashier.call('POST', '/api/shop/customers', { ...typed({ staffNumber: '888' }), approvalId: late })).status, 'too late').toBe(403);
    expect(get(shop.db, "SELECT COUNT(DISTINCT aggregate_id) AS n FROM outbox WHERE aggregate_type = 'customer'")).toEqual({ n: 1 });
  });

  it('an approval counts only for the customer the manager was asked about', async () => {
    const save = async (approvalId: string, body: Record<string, unknown>) => (await cashier.call('POST', '/api/shop/customers', { ...body, approvalId })).status;
    const card = (customerId: string) => ({ requestId: newUuid(), customerId, ghanaCard: 'GHA9999999999' });
    const { body: { customerId: yaw } } = await manager.call('POST', '/api/shop/customers', typed({ witness: null }));

    const forEsi = await approved(ESI);
    expect(await save(forEsi, card(yaw)), 'somebody else').toBe(403);
    expect(await save(forEsi, typed({ staffNumber: '888' })), 'somebody new').toBe(403);
    const forNew = await approved();
    expect(await save(forNew, card(ESI)), 'somebody in the list').toBe(403);
    expect(await save(forEsi, card(ESI))).toBe(201);
    expect(await save(forEsi, card(ESI)), 'a second time').toBe(403);
    expect((await cashier.call('POST', '/api/shop/customers/approve', { ...kofi(), customerId: 'Esi' })).status).toBe(400);

    await sync.syncNow();
    expect(supabase.savedOf('customer.private_saved').map(({ payload }) => [payload.customerId, payload.ghanaCard])).toEqual([
      [yaw, 'GHA-111222333-4'], [ESI, 'GHA-999999999-9'],
    ]);
  });

  it('somebody new gets an ID of their own, whatever ID a call names', async () => {
    for (const requestId of [ESI, ESI.toUpperCase()]) {
      await cashier.call('POST', '/api/shop/customers', { ...typed({ staffNumber: null }), requestId, approvalId: await approved() });
      await sync.syncNow();
    }
    await sync.syncNow();
    const sent = ['customer.added', 'customer.private_saved', 'hp.witness_saved'].flatMap((type) => supabase.savedOf(type));
    expect(sent.map(({ payload }) => [payload.customerId, payload.witnessId].join().toLowerCase()).filter((ids) => ids.includes(ESI)), 'nothing is saved on Esi').toEqual([]);
    expect(sent).toHaveLength(6);
  });

  it('of two entries for one customer the newer one counts, whichever arrives last', async () => {
    const entry = (more: Record<string, unknown>) => ({ requestId: newUuid(), customerId: ESI, ...more });
    const type = (more: Record<string, unknown>) => queueCustomerEntry(shop.db, new Sealer(SHOP_KEY), {
      entry: readCustomerEntry(entry(more)), deviceId: shop.tills[0]!.deviceId, enteredBy: shop.manager.user_id, approvedBy: shop.manager.user_id,
    });
    /** What the office has in the end: every value as it came last. */
    const office = () => supabase.savedOf('customer.private_saved').reduce((has, { payload }) => ({
      ghanaCard: payload.ghanaCard ?? has.ghanaCard, districtStation: payload.districtStation ?? has.districtStation,
    }), { ghanaCard: null, districtStation: null } as Record<string, unknown>);
    /** The first of them doesn't get through at once, so it goes after the others. */
    const holdFirst = (meanwhile: () => void) => {
      const { event_id: first } = get<{ event_id: string }>(shop.db, "SELECT event_id FROM outbox WHERE aggregate_type = 'customer' AND status <> 'acked'")!;
      let held = false;
      supabase.fail = (events) => {
        if (held || events.length !== 1 || events[0]!.eventId !== first) return events.length > 1 ? 504 : undefined;
        held = true;
        meanwhile();
        return 504;
      };
    };

    type({ ghanaCard: 'GHA1111111111', districtStation: 'Kumasi' });
    type({ ghanaCard: 'GHA2222222222' });
    holdFirst(() => {});
    await sync.syncNow();
    expect(office(), 'the district was only in the first one').toEqual({ ghanaCard: 'GHA-222222222-2', districtStation: 'Kumasi' });

    type({ ghanaCard: 'GHA3333333333' });
    holdFirst(() => type({ ghanaCard: 'GHA4444444444' }));
    await sync.syncNow();
    expect(office().ghanaCard, 'typed in while the older one was on its way').toBe('GHA-444444444-4');
    expect(sync.status()).toMatchObject({ toSend: 0, refused: 0 });
  });

  it('a manager needs nobody else, and the record names them twice', async () => {
    expect((await manager.call('POST', '/api/shop/customers', typed())).status).toBe(201);
    await sync.syncNow();
    expect(supabase.savedOf('customer.added')[0]!.payload).toMatchObject({ enteredBy: shop.manager.user_id, approvedBy: shop.manager.user_id });
  });

  it('a staff number that somebody has is refused at once, also written differently or still waiting', async () => {
    expect(await manager.call('POST', '/api/shop/customers', typed({ staffNumber: ' 1 23' }))).toMatchObject({
      status: 409, body: { error: 'Staff number 00123 is Esi Addo. Open that customer in the list instead.' },
    });
    await supabase.stop();
    expect((await manager.call('POST', '/api/shop/customers', typed())).status).toBe(201);
    expect(await manager.call('POST', '/api/shop/customers', typed({ fullName: 'Somebody Else' }))).toMatchObject({
      status: 409, body: { error: 'Staff number 777 is Yaw Boateng. Open that customer in the list instead.' },
    });
    expect((await manager.call('POST', '/api/shop/customers', { requestId: newUuid(), customerId: newUuid(), ghanaCard: 'GHA1112223334' })).status, 'nobody knows this customer').toBe(409);
  });

  it('what the office refuses is named to the manager, who can take it out with all that waits for it', async () => {
    supabase.judge = (event) => {
      if (event.eventType === 'customer.added') return { status: 'refused', reason: 'staff number 777 already belongs to a customer: find that customer in the list' };
      return event.payload.fullName || event.payload.ghanaCard ? { status: 'waiting', reason: 'waiting for the customer' } : undefined;
    };
    await cashier.call('POST', '/api/shop/customers', { ...typed(), approvalId: await approved() });
    await sync.syncNow();
    const { body: problems } = await manager.call('GET', '/api/shop/problems');
    expect(problems.map((p: any) => [p.what, p.refused, p.canRemove])).toEqual([
      ['New customer: Yaw Boateng', true, true], ['Private details of Yaw Boateng', false, true], ['Witness of Yaw Boateng', false, true],
    ]);
    expect(await manager.call('POST', '/api/shop/problems/remove', { eventId: problems[0].eventId })).toMatchObject({ status: 200, body: { removed: 3, problems: [] } });
    expect(all(shop.db, "SELECT DISTINCT payload FROM outbox WHERE aggregate_type = 'customer'")).toEqual([{ payload: '{}' }]);
    expect(logged('sync.record_removed')).toEqual([{ actor_id: shop.manager.user_id, details: expect.stringContaining('"records":3') }]);
    expect((await cashier.call('GET', '/api/shop/customers')).body.customers).toHaveLength(1);

    const sale = get<{ event_id: string }>(shop.db, "SELECT event_id FROM outbox WHERE event_type = 'product.upserted' LIMIT 1")!;
    expect((await manager.call('POST', '/api/shop/problems/remove', { eventId: sale.event_id })).status, 'never a sale, a payment or stock').toBe(409);
  });

  it('wrong manager PINs are counted, so nobody can guess one', async () => {
    const approve = (approverId: string, pin: string) => cashier.call('POST', '/api/shop/customers/approve', { approverId, pin, reason: 'x' });
    for (let i = 0; i < 5; i += 1) await approve(shop.manager.user_id, '0000');
    expect(await approve(shop.manager.user_id, PINS.manager), 'this manager is locked').toMatchObject({ status: 403, body: { reason: 'locked' } });
    for (let i = 0; i < 5; i += 1) await approve(shop.admin.user_id, '0000');
    expect((await approve(shop.admin.user_id, PINS.admin)).status, 'this till has to wait').toBe(429);
  });
});
