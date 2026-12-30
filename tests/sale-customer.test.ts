import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { all, get, run } from '../src/db/db.ts';
import { newUuid } from '../src/domain/ids.ts';
import { Sealer } from '../src/domain/sealed-payload.ts';
import { leaveNumbersOut } from '../src/domain/shop-customers.ts';
import { ShopSync } from '../src/sync/shop-sync.ts';
import { FakeSupabase, SHOP_KEY } from './helpers/fake-supabase.ts';
import { PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Who bought it: a customer picked or typed in at Sell. The till server gives each customer a
 * short number, keeps the name locked, and shows both in the sales history. All data is fake.
 */
let supabase: FakeSupabase;
let shop: Shop;
let sync: ShopSync;
let cashier: TillClient;
let other: TillClient;
let manager: TillClient;

const ESI = newUuid();

beforeEach(async () => {
  supabase = new FakeSupabase();
  supabase.copy = {
    contracts: [], payroll: [], private: [], prices: [],
    customers: [{ customer_id: ESI, staff_number: '00123', full_name: 'Esi Addo', company: 'GES', phone: '*******456', is_active: true }],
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
  cashier = await as(0, shop.tills[0]!.cashier.user_id, PINS.cashier[0]!);
  other = await as(1, shop.tills[1]!.cashier.user_id, PINS.cashier[1]!);
  manager = await as(2, shop.manager.user_id, PINS.manager);
  for (const client of [cashier, other, manager]) expect((await client.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
});

afterEach(async () => {
  await shop.close();
  await supabase.stop();
});

const order = (customer?: unknown, more: Record<string, unknown> = {}) => ({
  lines: [{ productId: shop.products.water.product_id, quantity: 1 }], payments: [{ method: 'cash', amount: 150 }], ...(customer === undefined ? {} : { customer }), ...more,
});
const sell = async (client: TillClient, customer?: unknown) => {
  const sold = await client.call('POST', '/api/checkout', order(customer));
  expect(sold.status, JSON.stringify(sold.body)).toBe(201);
  return sold.body;
};
const history = async (client: TillClient, query: Record<string, string> = {}) => (await client.call('POST', '/api/sales/history', query)).body;
const find = async (client: TillClient, text: string) => (await client.call('POST', '/api/shop/customers/find', { text })).body.customers;
const sales = () => get<{ n: number }>(shop.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'")!.n;

describe('a customer on a sale', () => {
  it('two customers with the same name, item and price are told apart by their number', async () => {
    const first = await sell(cashier, { fullName: ' Ama ', phone: '0244 000 111' });
    await sell(cashier, { fullName: 'Casey' });
    const last = await sell(cashier, { fullName: 'Ama', phone: '0209999222' });
    expect([first.customer, last.customer]).toEqual([{ number: 'C-0002' }, { number: 'C-0004' }]); // Esi came first, from the office
    const { sales: rows, customers, withoutCustomer } = await history(cashier);
    expect(rows.map((s: any) => [s.customer.number, s.customer.name, s.items[0].name, s.total])).toEqual([
      ['C-0004', 'Ama', 'WATER', 150], ['C-0003', 'Casey', 'WATER', 150], ['C-0002', 'Ama', 'WATER', 150],
    ]);
    expect([customers, withoutCustomer]).toEqual([3, 0]);
  });

  it('a sale without a customer goes on as before, and counts as one without a name', async () => {
    expect((await sell(cashier)).customer).toBeNull();
    expect((await sell(cashier, null)).customer).toBeNull();
    expect(await history(cashier)).toMatchObject({ customers: 0, withoutCustomer: 2, sales: [{ customer: null }, { customer: null }] });
  });

  it('somebody who comes back is found by name, telephone or number, and keeps the number', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244 000 111' });
    const [ama] = await find(other, 'mensah');
    expect(ama).toEqual({ customerId: expect.any(String), number: 'C-0002', name: 'Ama Mensah', phone: '*******111', staffNumber: null });
    for (const text of ['0244000111', '+233 24 400 0111', '111', 'c-0002', 'C-2']) expect(await find(other, text), text).toEqual([ama]);
    await sell(other, { customerId: ama.customerId });
    expect(await history(manager)).toMatchObject({ customers: 1, sales: [{ customer: { number: 'C-0002' } }, { customer: { number: 'C-0002' } }] });
    // The office's customers are there too, though the till knows the end of their telephone only.
    expect((await find(cashier, '0244123456')).map((c: any) => c.name)).toEqual(['Esi Addo']);
    expect(await find(cashier, 'nobody')).toEqual([]);
    expect(await find(cashier, ' ')).toEqual([]);
  });

  it('nobody can work out a telephone by searching for parts of it', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244000111' });
    for (const part of ['024', '0244', '02440001', '44000', '0111', '000111', '24400011']) {
      expect(await find(cashier, part), part).toEqual([]);
      expect(await history(cashier, { customer: part }), part).toMatchObject({ count: 0, sales: [] });
    }
    expect(await find(cashier, '0244000112'), 'another whole number').toEqual([]);
  });

  it('nobody can try out whole telephones either: after 60 in an hour the till says no', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244000111' });
    const tries = Array.from({ length: 60 }, (_, i) => String(i).padStart(4, '0'));
    for (const four of tries) expect((await cashier.call('POST', '/api/shop/customers/find', { text: `020${four}111` })).status).toBe(200);
    expect(await cashier.call('POST', '/api/shop/customers/find', { text: '0244 000 111' })).toEqual({ status: 429, body: { error: 'Too many telephones were looked up. Search by name or customer ID.' } });
    expect((await cashier.call('POST', '/api/sales/history', { customer: '0244000111' })).status, 'nor in the sales history').toBe(429);
    expect(await find(cashier, 'ama')).toHaveLength(1);
    expect(await find(other, '0244000111'), 'each person for themselves').toHaveLength(1);
    const hidden = `${'0244000111'.padEnd(120)}x`;
    expect(await find(cashier, hidden), 'nor behind more text').not.toMatchObject([{ name: 'Ama Mensah' }]);
    for (const path of ['/api/shop/customers/find', '/api/sales/history']) {
      for (const space of [' ', '\t', '\u00a0']) {
        const padded = `${space.repeat(120)}0244000111`;
        expect((await cashier.call('POST', path, { text: padded, customer: padded })).status, `${path}: nor behind spaces`).toBe(429);
      }
    }
  });

  it('ordinary work does not use up the 60: one telephone counts once, and not while it is being typed', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244000111' });
    for (let i = 0; i < 61; i += 1) expect((await cashier.call('POST', '/api/sales/history', { customer: '0244000111' })).status, `time ${i + 1}`).toBe(200);
    for (let i = 10; i < 68; i += 1) {
      for (const typed of [`+2332440${i}1`, `+2332440${i}11`, `+2332440${i}111`]) expect((await cashier.call('POST', '/api/shop/customers/find', { text: typed })).status, typed).toBe(200);
    }
    // 59 different ones so far: one more is fine, the one after it is not.
    expect(await find(cashier, '0209999222')).toEqual([]);
    expect((await cashier.call('POST', '/api/shop/customers/find', { text: '0209999223' })).status).toBe(429);
  });

  it('a search never shows up in the till server\'s log', async () => {
    const said = [vi.spyOn(console, 'error').mockImplementation(() => {}), vi.spyOn(console, 'warn').mockImplementation(() => {})];
    shop.db.exec('ALTER TABLE shop_customers RENAME TO gone');
    expect((await cashier.call('POST', '/api/sales/history', { customer: '0244000111' })).status).toBe(500);
    expect(said[0]).toHaveBeenCalled();
    expect(JSON.stringify(said.map((spy) => spy.mock.calls.map((call) => call.map(String))))).not.toContain('0244000111');
    vi.restoreAllMocks();
  });

  it('a name or telephone is only taken from the body of a request, never from its address', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244000111' });
    for (const path of ['/api/sales/history?customer=Mensah', '/api/shop/customers/find?text=Mensah']) expect((await cashier.call('GET', path)).status, path).toBe(404);
    expect(await history(cashier, { customer: 'mensah' })).toMatchObject({ count: 1 });
    expect((await cashier.call('POST', '/api/sales/history?customer=nobody', {})).body.count, 'the address is not read').toBe(1);
    for (const customer of [5, ['Ama'], { name: 'Ama' }, true]) expect((await cashier.call('POST', '/api/sales/history', { customer })).status, JSON.stringify(customer)).toBe(400);
    expect(JSON.stringify((await cashier.call('POST', '/api/sales/history', { '0244000111': 1 })).body), 'nor repeated in an error').not.toContain('0244');
  });

  it('a mistyped ID is never taken for a name', async () => {
    for (const fullName of ['C 0048', 'c-0048', 'C - 48', '0244000111']) expect((await cashier.call('POST', '/api/checkout', order({ fullName }))).status, fullName).toBe(400);
    await sell(cashier, { fullName: 'Ama' });
    expect(await find(cashier, 'C 0002')).toMatchObject([{ name: 'Ama' }]);
  });

  it('whom a manager takes out of the sync can\'t be chosen again, but their sales keep the name and the number', async () => {
    supabase.judge = (event) => (event.eventType === 'customer.added' ? { status: 'refused', reason: 'no' } : undefined);
    await sell(cashier, { fullName: 'Ama' });
    await sync.syncNow();
    const [ama] = await find(cashier, 'ama');
    const [problem] = (await manager.call('GET', '/api/shop/problems')).body;
    expect((await manager.call('POST', '/api/shop/problems/remove', { eventId: problem.eventId })).body.removed).toBe(1);
    expect(await find(cashier, 'ama')).toEqual([]);
    expect(await find(cashier, 'C-0002')).toEqual([]);
    expect((await cashier.call('POST', '/api/checkout', order({ customerId: ama.customerId }))).status).toBe(400);
    expect(await history(cashier, { customer: 'ama' })).toMatchObject({ count: 1, sales: [{ customer: { number: 'C-0002', name: 'Ama' } }] });
    expect((await sell(cashier, { fullName: 'Kofi' })).customer.number, 'the number is never given again').toBe('C-0003');
  });

  it('a customer the office has after all can be chosen again, also when its copy came before the removal', async () => {
    supabase.judge = (event) => (event.eventType === 'customer.added' ? { status: 'refused', reason: 'no' } : undefined);
    await sell(cashier, { fullName: 'Ama' });
    const [ama] = await find(cashier, 'ama');
    supabase.copy.customers.push({ customer_id: ama.customerId, staff_number: null, full_name: 'Ama', company: null, phone: null, is_active: true });
    await sync.syncNow();
    const [problem] = (await manager.call('GET', '/api/shop/problems')).body;
    expect((await manager.call('POST', '/api/shop/problems/remove', { eventId: problem.eventId })).body.removed).toBe(1);
    await sync.syncNow();
    expect(await find(cashier, 'ama')).toEqual([ama]);
  });

  it('new customers of the office arrive also when saving them failed the first time', async () => {
    supabase.copy.customers.push({ customer_id: newUuid(), staff_number: null, full_name: 'Yaw New', company: null, phone: null, is_active: true });
    shop.db.exec("CREATE TRIGGER trouble BEFORE INSERT ON shop_customers BEGIN SELECT RAISE(ABORT, 'database is locked'); END");
    await sync.syncNow();
    expect(sync.status().problem).not.toBeNull();
    shop.db.exec('DROP TRIGGER trouble');
    await sync.syncNow();
    expect(await find(cashier, 'yaw')).toMatchObject([{ number: 'C-0002' }]);
  });

  it('after an older backup is put back, numbers given out since are not given to somebody else', async () => {
    await sell(cashier, { fullName: 'Ama' });
    leaveNumbersOut(shop.db); // what till:restore does
    expect((await sell(cashier, { fullName: 'Kofi' })).customer.number).toBe('C-0503');
    expect((await sell(cashier, { fullName: 'Casey' })).customer.number).toBe('C-0504');
  });

  it('also when a backup from after the last restore is put back', async () => {
    leaveNumbersOut(shop.db);
    leaveNumbersOut(shop.db); // nobody new in between
    expect((await sell(cashier, { fullName: 'Kofi' })).customer.number).toBe('C-1002');
  });

  it('the same sale sent twice makes one sale and one customer; another customer is another cart', async () => {
    const body = order({ fullName: 'Ama', phone: '0244000111' }, { checkoutKey: 'cart-ama-0001' });
    const [once, again] = [await cashier.call('POST', '/api/checkout', body), await cashier.call('POST', '/api/checkout', body)];
    expect(again.body).toEqual({ ...once.body, replayed: true });
    expect([sales(), (await find(cashier, 'ama')).length]).toEqual([1, 1]);
    expect((await cashier.call('POST', '/api/checkout', { ...body, customer: { fullName: 'Casey' } })).status).toBe(409);
    expect(sales()).toBe(1);
  });

  it('a sale that is refused leaves no customer behind', async () => {
    expect((await cashier.call('POST', '/api/checkout', { ...order({ fullName: 'Ama' }), payments: [{ method: 'cash', amount: 1 }] })).status).toBe(400);
    expect(await find(cashier, 'ama')).toEqual([]);
    expect(get(shop.db, "SELECT 1 FROM outbox WHERE event_type = 'customer.added'")).toBeUndefined();
  });

  it('refuses a customer it does not know, one without a name, and anything more than name and telephone', async () => {
    for (const customer of [{ customerId: newUuid() }, { customerId: 'x' }, { fullName: ' ' }, { phone: '0244000111' }, { fullName: 'A'.repeat(121) }, 'Ama', [], { fullName: 'Ama', ghanaCard: 'GHA-123456789-0' }, { fullName: 'Ama', staffNumber: '7' }]) {
      const answer = await cashier.call('POST', '/api/checkout', order(customer));
      expect(answer.status, JSON.stringify(customer)).toBeGreaterThanOrEqual(400);
      expect(answer.status).toBeLessThan(500);
    }
    expect(sales()).toBe(0);
  });

  it('neither the name nor the telephone is readable in the till\'s file, whatever table it is in', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244000111' });
    const rows = () => all<{ name: string }>(shop.db, "SELECT name FROM sqlite_master WHERE type = 'table'")
      .flatMap(({ name }) => all(shop.db, `SELECT * FROM "${name}"`)).map((row) => JSON.stringify(row)).join();
    expect(rows()).not.toMatch(/Mensah|0244000111|Esi Addo/);
    await sync.syncNow();
    expect(rows()).not.toMatch(/Mensah|0244000111|Esi Addo/);
  });

  it('the name can\'t be guessed from the mark of the sale either', async () => {
    const customer = { fullName: 'Ama Mensah', phone: '0244000111' };
    const body = order(customer, { checkoutKey: 'cart-guess-01' });
    expect((await cashier.call('POST', '/api/checkout', body)).status).toBe(201);
    const { request_hash: kept } = get<{ request_hash: string }>(shop.db, 'SELECT request_hash FROM checkout_requests')!;
    const guess = (more: object) => createHash('sha256').update(JSON.stringify({ lines: [{ productId: shop.products.water.product_id, quantity: 1, discount: 0 }], plan: [{ method: 'cash', amount: 150 }], ...more })).digest('hex');
    // Without a customer the mark is this one, so a guess with the right name would be right as well.
    const plain = await cashier.call('POST', '/api/checkout', order(undefined, { checkoutKey: 'cart-guess-02' }));
    expect(plain.status).toBe(201);
    expect(get<{ request_hash: string }>(shop.db, "SELECT request_hash FROM checkout_requests WHERE checkout_key = 'cart-guess-02'")!.request_hash).toBe(guess({}));
    expect(kept).not.toBe(guess({ customer }));
  });

  it('the office gets the customer and the sale with the customer\'s ID, with who typed it and who approved it', async () => {
    await sell(cashier, { fullName: 'Ama', phone: '0244000111' });
    await sell(manager, { fullName: 'Casey' });
    await sync.syncNow();
    const sent = (type: string) => supabase.savedOf(type).map((event) => event.payload as any);
    const [ama, casey] = sent('customer.added');
    expect(ama).toEqual({ customerId: expect.any(String), staffNumber: null, fullName: 'Ama', company: null, phone: '0244000111', email: null, enteredBy: shop.tills[0]!.cashier.user_id, approvedBy: null });
    expect(casey).toMatchObject({ fullName: 'Casey', phone: null, approvedBy: shop.manager.user_id });
    expect(sent('sale.created').map((sale: any) => sale.customerRef)).toEqual([ama.customerId, casey.customerId]);
  });

  it('without internet and after a restart the names and numbers are still there', async () => {
    await sell(cashier, { fullName: 'Ama' });
    await sync.syncNow();
    supabase.copy.customers.push({ customer_id: newUuid(), staff_number: null, full_name: 'Yaw New', company: null, phone: null, is_active: true });
    await sync.syncNow();
    const { ShopDesk } = await import('../src/ui/shop-desk.ts');
    const sealer = new Sealer(SHOP_KEY);
    const desk = new ShopDesk(shop.db, { sealer, sync: new ShopSync(shop.db, supabase.client(), { sealer }) }); // it never synced
    const person = { userId: shop.manager.user_id, role: 'manager' as const, deviceId: shop.tills[0]!.deviceId };
    const found = async (text: string) => ((await desk.answer('POST /api/shop/customers/find', person, { text }, () => { throw new Error('not asked'); }))!.body as any).customers;
    expect((await found('esi'))[0]).toMatchObject({ number: 'C-0001', name: 'Esi Addo' });
    expect((await found('ama'))[0]).toMatchObject({ number: 'C-0002', name: 'Ama' });
    expect((await found('yaw'))[0]).toMatchObject({ number: 'C-0003' });
  });

  it('a name the office puts right is the new one everywhere, with the same number', async () => {
    supabase.copy.customers[0]!.full_name = 'Esi Addo-Mensah';
    await sync.syncNow();
    expect(await find(cashier, 'esi')).toMatchObject([{ number: 'C-0001', name: 'Esi Addo-Mensah' }]);
  });

  it('a new shop key can\'t open the old names: the sale keeps its number, and the office brings the names back', async () => {
    await sell(cashier, { customerId: ESI });
    run(shop.db, "UPDATE shop_customers SET sealed = 'AAAA'");
    expect((await history(cashier)).sales[0].customer).toEqual({ number: 'C-0001', name: null });
    supabase.copy.customers[0]!.company = 'GES Tamale'; // so that the office sends its copy again
    await sync.syncNow();
    expect((await history(cashier)).sales[0].customer).toEqual({ number: 'C-0001', name: 'Esi Addo' });
  });

  it('somebody typed in on the Customers tab has a number at once', async () => {
    const { status } = await manager.call('POST', '/api/shop/customers', { requestId: newUuid(), fullName: 'Yaw Boateng', witness: {} });
    expect(status).toBe(201);
    expect(await find(cashier, 'yaw')).toMatchObject([{ number: 'C-0002' }]);
    const { customers } = (await cashier.call('GET', '/api/shop/customers')).body;
    expect(customers.map((c: any) => [c.fullName, c.number])).toEqual([['Esi Addo', 'C-0001'], ['Yaw Boateng', 'C-0002']]);
  });
});

describe('the sales history by customer', () => {
  it('finds everything a customer bought, on any of the chosen days', async () => {
    await sell(cashier, { fullName: 'Ama Mensah', phone: '0244000111' });
    await sell(cashier, { fullName: 'Casey' });
    await sell(cashier);
    for (const text of ['ama', 'C-0002', '0244000111']) {
      expect(await history(cashier, { customer: text }), text).toMatchObject({ count: 1, customers: 1, withoutCustomer: 0, sales: [{ customer: { name: 'Ama Mensah' } }] });
    }
    expect(await history(cashier, { customer: 'nobody' })).toMatchObject({ count: 0, sales: [] });
    expect((await cashier.call('POST', '/api/sales/history', { customer: 'a'.repeat(65) })).status).toBe(400);
  });

  it('a cashier who asks for a customer still gets their own sales only', async () => {
    const [ama] = [await sell(cashier, { fullName: 'Ama' })];
    expect(ama.customer.number).toBe('C-0002');
    expect(await history(other, { customer: 'ama' })).toMatchObject({ count: 0, customers: 0, sales: [] });
    expect(await history(manager, { customer: 'ama' })).toMatchObject({ count: 1 });
  });
});

describe('a till that is not connected to the office', () => {
  it('sells without a customer, and says why it can\'t keep one', async () => {
    const alone = await startShop();
    try {
      const client = await new TillClient(alone.base, alone.tills[0]!.credential).login(alone.tills[0]!.cashier.user_id, PINS.cashier[0]!);
      await client.call('POST', '/api/shift', { openingFloat: 0 });
      const cart = { lines: [{ productId: alone.products.water.product_id, quantity: 1 }], payments: [{ method: 'cash', amount: 150 }] };
      const refused = await client.call('POST', '/api/checkout', { ...cart, customer: { fullName: 'Ama' } });
      expect([refused.status, refused.body.error]).toEqual([409, "This till isn't connected to the office yet, so it can't keep a customer. Take the customer off and press Sell again."]);
      expect((await client.call('POST', '/api/checkout', cart)).status).toBe(201);
      expect((await client.call('POST', '/api/sales/history', {})).body.sales).toMatchObject([{ customer: null }]);
    } finally {
      await alone.close();
    }
  });
});
