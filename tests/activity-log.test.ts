import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ACTIONS } from '../src/reports/activity-log.ts';
import { appendAudit } from '../src/domain/audit.ts';
import { recordManualMovement } from '../src/domain/inventory.ts';
import { PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * The activity log, to read: managers and admins only, in plain words, and only the fields
 * that are on the list of their action. All data is fake.
 */
describe('activity log', () => {
  let shop: Shop;
  let cashier: TillClient;
  let manager: TillClient;
  let admin: TillClient;

  const today = () => new Date().toISOString().slice(0, 10);
  const read = (client: TillClient, query: Record<string, string> = {}) => client.call('GET', `/api/activity?${new URLSearchParams(query)}`);
  const entries = async (query?: Record<string, string>) => (await read(manager, query)).body.entries as any[];
  const newest = async (what: string) => (await entries()).find((entry) => entry.what === what);
  const log = (action: string, details: Record<string, unknown> | null, more: { actorId?: string | null; at?: string; entityId?: string } = {}) =>
    appendAudit(shop.db, {
      deviceId: shop.tills[0]!.deviceId, actorId: more.actorId === undefined ? shop.manager.user_id : more.actorId, action, details,
      entityType: 'test', entityId: more.entityId ?? 'entity-0001', ...(more.at ? { occurredAt: more.at } : {}),
    }).audit_id;
  const approval = (reason: string) => ({ approverId: shop.manager.user_id, pin: PINS.manager, reason });

  beforeEach(async () => {
    shop = await startShop();
    const at = (till: number, userId: string, pin: string) => new TillClient(shop.base, shop.tills[till]!.credential).login(userId, pin);
    cashier = await at(0, shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    manager = await at(1, shop.manager.user_id, PINS.manager);
    admin = await at(2, shop.admin.user_id, PINS.admin);
  });
  afterEach(() => shop.close());

  it('managers and admins read it; a cashier is refused, and somebody not logged in too', async () => {
    for (const client of [manager, admin]) {
      const { status, body } = await read(client);
      expect(status).toBe(200);
      expect(body).toMatchObject({ today: today(), from: today(), to: today() });
      expect(body.entries.length).toBeGreaterThan(0);
    }
    expect(await read(cashier)).toEqual({ status: 403, body: { error: 'only a manager or admin can read the activity log' } });
    expect((await read(new TillClient(shop.base, shop.tills[0]!.credential))).status).toBe(401);
  });

  it('says in plain words what happened: when, who, at which till, and the old and new value', async () => {
    const { water } = shop.products;
    const edited = await admin.call('POST', `/api/products/${water.product_id}`, { unitPrice: 175 });
    expect(edited.status).toBe(200);
    expect(await newest('Product changed')).toEqual({
      id: expect.any(String), at: expect.stringContaining(today()), who: 'Esi Admin', till: 'TILL-3', type: 'products', what: 'Product changed',
      details: [{ label: 'Product', text: 'WATER' }, { label: 'Price', from: 'GHS 1.50', to: 'GHS 1.75' }],
    });
    await manager.call('POST', '/api/settings/discount-limit', { limitBp: 750 });
    expect((await newest('Setting changed')).details).toEqual([{ label: 'Cashier discount limit', from: '5%', to: '7.5%' }]);
    await manager.call('POST', '/api/settings/cash-variance-limit', { limit: 1_000 });
    expect((await newest('Setting changed')).details).toEqual([{ label: 'Cash-up limit', from: 'GHS 5.00', to: 'GHS 10.00' }]);
    log('supplier.changed', { name: { from: 'Volta Drinks', to: 'Volta Drinks Ltd' }, email: { from: 'a@volta.example', to: null } });
    expect((await newest('Supplier changed')).details).toEqual([
      { label: 'Name', from: 'Volta Drinks', to: 'Volta Drinks Ltd' },
      { label: 'E-mail', from: 'a@volta.example', to: 'nothing' },
    ]);
  });

  it('a sale, its money, a refund and a cash-up: with names and amounts instead of numbers and ids', async () => {
    await cashier.call('POST', '/api/shift', { openingFloat: 5_000 });
    const sold = await cashier.call('POST', '/api/checkout', { lines: [{ productId: shop.products.water.product_id, quantity: 2 }], payments: [{ method: 'momo_mtn', amount: 300, reference: 'MP-LOG-1' }] });
    const { payment_id: id } = shop.db.prepare("SELECT payment_id FROM payments WHERE status = 'pending'").get() as { payment_id: string };
    expect((await manager.call('POST', `/api/payments/${id}/confirm`, { approval: approval('seen on the statement') })).status).toBe(200);
    const { itemId } = (await cashier.call('GET', `/api/sales/${sold.body.saleId}`)).body.items[0];
    expect((await cashier.call('POST', `/api/sales/${sold.body.saleId}/refund`, {
      lines: [{ itemId, quantity: 1 }], refundMethod: 'momo_mtn', reference: 'RF-LOG-1', approval: approval('leaking sachet'),
    })).status).toBe(201);
    const receipt = { label: 'Receipt', text: sold.body.receiptNumber };
    expect(await newest('Sale made')).toMatchObject({ who: 'Cashier 1', till: 'TILL-1', type: 'sales', details: [receipt, { label: 'Total', text: 'GHS 3.00' }] });
    expect(await newest('Refund given')).toMatchObject({
      who: 'Cashier 1', type: 'refunds',
      details: [receipt, { label: 'Given back', text: 'MTN MoMo GHS 1.50 (RF-LOG-1)' }, { label: 'Approved by', text: 'Kofi Manager' }, { label: 'Reason', text: 'leaking sachet' }],
    });
    // The money that went back is a payment too, but nobody received it.
    const payments = (await entries({ type: 'payments' })).map((entry) => [entry.what, entry.details.find((d: any) => d.label === 'Reference')?.text]);
    expect(payments).toEqual([['Money given back', 'RF-LOG-1'], ['Payment received', 'MP-LOG-1']]);
    log('shift.closed', { cashCount: 4_900, expected: 5_000, variance: -100, approverId: shop.manager.user_id });
    expect((await newest('Shift closed')).details).toEqual([
      { label: 'Counted', text: 'GHS 49.00' }, { label: 'Expected', text: 'GHS 50.00' }, { label: 'Difference', text: '-GHS 1.00' }, { label: 'Approved by', text: 'Kofi Manager' },
    ]);
    recordManualMovement(shop.db, { deviceId: shop.tills[0]!.deviceId, productId: shop.products.water.product_id, quantityDelta: -3, reasonCode: 'adjustment', reason: 'broken', userId: shop.manager.user_id });
    expect((await newest('Stock adjusted')).details).toEqual([{ label: 'Product', text: 'WATER' }, { label: 'Change', text: '-3' }, { label: 'Reason', text: 'broken' }]);
  });

  it('never shows PINs, hashes, tokens or keys: not in an action it knows, and nothing of one it does not know', async () => {
    const secrets = {
      pin: 'SECRET-PIN', pinHash: 'SECRET-HASH', pin_hash: 'SECRET-HASH2', token: 'SECRET-TOKEN', credential: 'SECRET-CRED', checkoutKey: 'SECRET-CHECKOUT',
      idempotencyKey: 'SECRET-IDEM', shopKey: 'SECRET-SHOP', sha256: 'SECRET-SHA', approvalId: 'SECRET-APPROVAL', key: 'SECRET-KEY', officeChange: 'SECRET-CHANGE',
      nested: { pin: 'SECRET-NESTED' }, printer: 'SECRET-PRINTER', ghanaCard: 'SECRET-CARD', saleId: 'SECRET-SALE', supplierId: 'SECRET-SUPPLIER', productId: 'SECRET-PRODUCT',
      approverId: 'SECRET-PERSON', approvedBy: 'SECRET-PERSON2', approved_by: 'SECRET-PERSON3', fields: ['SECRET-FIELD'], types: ['SECRET-TYPE'],
      lines: [{ productId: 'SECRET-LINE', quantity: 1, pin: 'SECRET-LINE-PIN' }], payouts: [{ method: 'cash', amount: 100, token: 'SECRET-PAYOUT' }],
    };
    for (const action of Object.keys(ACTIONS)) log(action, secrets, { entityId: 'SECRET-ENTITY' });
    log('till.new_thing', { ...secrets, name: 'harmless' }, { entityId: 'SECRET-ENTITY' });
    let after = '';
    const all: any[] = [];
    for (;;) {
      const { body } = await read(admin, after ? { after } : {});
      expect(JSON.stringify(body)).not.toMatch(/SECRET/);
      expect(JSON.stringify(body)).not.toMatch(/"(hash|prev_hash|prevHash|pin_hash)"/);
      all.push(...body.entries);
      if (!body.more) break;
      after = body.entries.at(-1).id;
    }
    expect(all.length).toBeGreaterThan(Object.keys(ACTIONS).length);
    expect(all.find((entry) => entry.what === 'till.new_thing')).toMatchObject({ type: 'other', details: [] });
  });

  it('broken or odd details show nothing instead of failing', async () => {
    const id = log('product.updated', { sku: { nested: 'SECRET' }, oldPrice: '150', newPrice: 1.5 });
    log('cart.voided', { lines: 'none' });
    log('sale.refunded', null);
    shop.db.exec("DROP TRIGGER IF EXISTS audit_log_no_update");
    shop.db.prepare("UPDATE audit_log SET details = '{broken' WHERE audit_id = ?").run(id);
    for (const what of ['Product changed', 'Cart cleared', 'Refund given']) expect((await newest(what)).details).toEqual([]);
  });

  it('every action that the till records has its words here', () => {
    const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? (entry.name === 'static' ? [] : files(join(dir, entry.name))) : entry.name.endsWith('.ts') ? [join(dir, entry.name)] : []);
    // The action isn't written out in these calls, so their actions are listed here.
    const byHand: Record<string, string[]> = {
      'src/domain/inventory.ts': ['stock.adjustment', 'stock.disbursement', 'stock.transfer_in', 'stock.transfer_out', 'stock.stocktake', 'stock.refund', 'stock.void'],
      'src/domain/payments.ts': ['payment.confirmed', 'payment.failed'],
      'src/domain/staff.ts': ['user.turned_on', 'user.turned_off', 'user.pin_changed'],
      'src/domain/suppliers.ts': ['supplier.created', 'supplier.changed'],
      'src/ui/shop-desk.ts': ['hp.list_opened', 'payroll.list_opened', 'customer.list_opened'],
    };
    const recorded = new Set(Object.values(byHand).flat());
    const unread: string[] = [];
    for (const file of [...files('src'), 'scripts/till-setup.ts'].map((name) => name.replaceAll('\\', '/'))) {
      // Each call up to the next one: its own action comes first.
      for (const call of readFileSync(file, 'utf8').split(/(?<!function )appendAudit\(/).slice(1)) {
        const action = /^[^;]*?\baction: '([a-z_.]+)'/.exec(call)?.[1];
        if (action) recorded.add(action);
        else unread.push(file);
      }
    }
    expect(unread.filter((file) => !(file in byHand))).toEqual([]);
    expect(recorded.size).toBeGreaterThan(30);
    expect([...recorded].filter((action) => !(action in ACTIONS))).toEqual([]);
  });

  it('says which member of staff was turned off, on, or got a new PIN, and which product is not sold any more', async () => {
    for (const action of ['user.turned_off', 'user.turned_on', 'user.pin_changed']) log(action, { fullName: 'Yaw New', role: 'cashier', pin: 'SECRET' });
    log('product.updated', { sku: 'WATER', oldPrice: 150, newPrice: 150, isActive: { from: true, to: false } });
    const who = [{ label: 'Name', text: 'Yaw New' }, { label: 'Role', text: 'Cashier' }];
    expect((await entries()).slice(0, 4).map((entry) => [entry.type, entry.what, entry.details])).toEqual([
      ['products', 'Product changed', [{ label: 'Product', text: 'WATER' }, { label: 'On sale', from: 'yes', to: 'no' }]],
      ['staff', 'New PIN given', who], ['staff', 'Staff member turned on', who], ['staff', 'Staff member turned off', who],
    ]);
  });

  it('says who opened the lists with customers in them, and how many were shown', async () => {
    for (const action of ['customer.list_opened', 'hp.list_opened', 'payroll.list_opened']) log(action, { shown: 12, names: 'SECRET' }, { actorId: shop.manager.user_id });
    const shown = [{ label: 'Customers shown', text: '12' }, { label: 'Contracts shown', text: '12' }, { label: 'Deductions shown', text: '12' }];
    expect((await entries({ type: 'customers' })).map((entry) => [entry.what, entry.details])).toEqual([
      ['Payroll deductions opened', [shown[2]]], ['Hire purchase list opened', [shown[1]]], ['Customer list opened', [shown[0]]],
    ]);
  });

  it('customer details typed in say which fields were filled, by the names the audit entry records, and never their values', async () => {
    log('customer.details_typed', {
      approved_by: shop.manager.user_id, new_customer: true,
      fields: ['full_name', 'staff_number', 'company', 'phone', 'ghana_card', 'district_station', 'witness_full_name', 'witness_phone', 'witness_ghana_card', 'witness_address', 'witness_form_signed_on', 'SECRET'],
    });
    expect((await newest('Customer details typed in')).details).toEqual([
      { label: 'Customer', text: 'new' },
      { label: 'Details', text: "name, staff number, company, telephone, Ghana card number, district or station, witness's name, witness's telephone, witness's Ghana card number, witness's address, witness's form signed on" },
      { label: 'Approved by', text: 'Kofi Manager' },
    ]);
  });

  it('is narrowed down by day, person and type', async () => {
    const at = '2026-01-05T23:59:59.999Z';
    log('user.created', { fullName: 'Yaw New', role: 'cashier' }, { actorId: shop.admin.user_id, at });
    log('backup.created', { file: 'till.sqlite', bytes: 1 }, { at });
    log('product.price_from_office', { sku: 'WATER', oldPrice: 150, newPrice: 160 }, { actorId: null, at: '2026-01-06T00:00:00.000Z' });
    const day = { from: '2026-01-05', to: '2026-01-05' };
    const both = { from: '2026-01-05', to: '2026-01-06' };
    const whats = async (query: Record<string, string>) => (await entries(query)).map((entry) => entry.what);
    expect(await whats(day)).toEqual(['Backup made', 'Staff member added']);
    expect(await whats({ ...day, person: shop.admin.user_id })).toEqual(['Staff member added']);
    expect(await whats({ ...both, type: 'products' })).toEqual(['Price set in the office']);
    expect(await whats({ ...both, person: 'nobody' })).toEqual(['Price set in the office']);
    expect((await entries({ ...both, person: 'nobody' }))[0].who).toBe('The till itself');
    const { body } = await read(manager, day);
    expect(body.people).toContainEqual({ userId: shop.admin.user_id, fullName: 'Esi Admin' });
    expect(body.types).toContainEqual(['refunds', 'Refunds and voids']);
    log('till.new_thing', {}, { at });
    expect(await whats({ ...day, type: 'other' })).toEqual(['till.new_thing']);
    for (const [query, error] of [
      [{ from: '2026-02-30' }, 'from must be a date like 2027-01-31'],
      [{ from: '2026-01-06', to: '2026-01-05' }, 'The first day is after the last day.'],
      [{ type: 'magic' }, "unknown type 'magic'"],
      [{ after: 'nothing' }, 'That entry is not in this list. Search again.'],
    ] as const) expect(await read(manager, query)).toEqual({ status: 400, body: { error } });
  });

  it('50 at a time, newest first, each once, and reading changes nothing', async () => {
    const at = '2026-02-02T10:00:00.000Z';
    const ids = Array.from({ length: 120 }, () => log('receipt.printed', { receiptNumber: 'R-1', copy: true }, { at })).reverse();
    const day = { from: '2026-02-02', to: '2026-02-02' };
    const changes = () => (shop.db.prepare('SELECT total_changes() AS n').get() as { n: number }).n;
    const before = changes();
    const one = (await read(manager, day)).body;
    const two = (await read(manager, { ...day, after: one.entries[49].id })).body;
    const three = (await read(manager, { ...day, after: two.entries[49].id })).body;
    expect(changes()).toBe(before);
    expect([one.count, one.more, two.more, three.more]).toEqual([120, true, true, false]);
    expect([one, two, three].flatMap((page) => page.entries.map((entry: any) => entry.id))).toEqual(ids);
  });
});
