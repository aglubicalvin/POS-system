import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { all, type Db } from '../src/db/db.ts';
import { masked, queueCustomerEntry, readCustomerEntry } from '../src/domain/customer-details.ts';
import { newUuid } from '../src/domain/ids.ts';
import { Sealer } from '../src/domain/sealed-payload.ts';
import { staffKey } from '../src/ui/static/shared/staff-number.js';
import { seedShopDb } from './helpers/shop.ts';

/** Customers and their private details, typed in at a till, on their way to the office. */
const SHOP_KEY = `shop_${'a'.repeat(64)}`;

describe('sealing what waits in the outbox', () => {
  const secret = { ghanaCard: 'GHA-123456789-0', districtStation: 'Accra Central' };

  it('nobody can read it without the shop key, and it never looks the same twice', () => {
    const [first, second] = [new Sealer(SHOP_KEY).seal(secret), new Sealer(SHOP_KEY).seal(secret)];
    expect(Object.keys(first)).toEqual(['sealed']);
    expect(Buffer.from(first.sealed, 'base64').toString('latin1')).not.toMatch(/ghana|123456789|Accra/);
    expect(first.sealed).not.toBe(second.sealed);
    expect(new Sealer(SHOP_KEY).open(first)).toEqual(secret);
  });

  it('another shop key opens nothing, and neither does a record that was changed', () => {
    const { sealed } = new Sealer(SHOP_KEY).seal(secret);
    const changed = Buffer.from(sealed, 'base64');
    changed[changed.length - 1]! ^= 1;
    expect(new Sealer(`shop_${'b'.repeat(64)}`).open({ sealed })).toBeNull();
    for (const payload of [{ sealed: changed.toString('base64') }, { sealed: '' }, {}, { sealed: 5 }]) {
      expect(new Sealer(SHOP_KEY).open(payload as never)).toBeNull();
    }
  });
});

describe('what may be typed in', () => {
  const requestId = newUuid();
  const entry = (more: Record<string, unknown>) => readCustomerEntry({ requestId, fullName: 'Esi Addo', ...more });

  it('empty fields are left out, and spaces around the others go', () => {
    expect(entry({ fullName: '  Esi Addo ', staffNumber: ' 00123 ', phone: '', company: '   ' })).toMatchObject({
      customerId: null, fullName: 'Esi Addo', staffNumber: '00123', phone: null, company: null, ghanaCard: null, witness: null,
    });
  });

  it('a Ghana card number is put right or refused, and the message does not repeat it', () => {
    expect(entry({ ghanaCard: 'gha 123456789 0' }).ghanaCard).toBe('GHA-123456789-0');
    expect(entry({ ghanaCard: 'nga9876543210' }).ghanaCard).toBe('NGA-987654321-0');
    for (const card of ['GHA-12345678-0', '1234567890', 'GH-123456789-0', 'GHA-123456789-0-1']) {
      expect(() => entry({ ghanaCard: card })).toThrow('A Ghana card number has three letters and ten digits, like GHA-123456789-0.');
      expect(() => entry({ witness: { fullName: 'Kwame', ghanaCard: card } })).toThrow(/^The witness's Ghana card number has three letters/);
    }
  });

  it('a new customer needs a name, a witness too, and a form cannot be signed tomorrow', () => {
    expect(() => entry({ fullName: ' ' })).toThrow("Enter the customer's name.");
    expect(() => entry({ witness: { phone: '0244000000' } })).toThrow('Enter the name of the witness.');
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    expect(() => entry({ witness: { fullName: 'Kwame', formSignedOn: tomorrow } })).toThrow('The form cannot be signed in the future.');
    expect(() => entry({ witness: { fullName: 'Kwame', formSignedOn: '2026-02-30' } })).toThrow('Enter the day the form was signed.');
    expect(entry({ witness: { fullName: '', phone: ' ', formSignedOn: '' } }).witness, 'an empty witness is no witness').toBeNull();
  });

  it('a customer who is known already needs no name, but something to save', () => {
    const known = { requestId, customerId: newUuid() };
    expect(readCustomerEntry({ ...known, districtStation: 'Accra Central' })).toMatchObject({ customerId: known.customerId, districtStation: 'Accra Central' });
    expect(() => readCustomerEntry(known)).toThrow('Enter at least one detail.');
    expect(() => readCustomerEntry({ ...known, customerId: '7' })).toThrow('Open the list of customers again.');
    expect(() => readCustomerEntry({ requestId: 'x', fullName: 'Esi' })).toThrow('Open this form again.');
  });

  it('texts that are longer than the office takes are refused here', () => {
    for (const [field, longest] of [['fullName', 120], ['company', 120], ['staffNumber', 40], ['phone', 40], ['districtStation', 120]] as const) {
      expect(() => entry({ [field]: 'x'.repeat(longest) })).not.toThrow();
      expect(() => entry({ [field]: 'x'.repeat(longest + 1) }), field).toThrow(/too long/);
    }
    expect(() => entry({ witness: { fullName: 'Kwame', address: 'x'.repeat(201) } })).toThrow(/too long/);
  });

  it('masks and staff numbers are as the database makes them', () => {
    expect([masked.card('GHA-123456789-0'), masked.phone('0244123456'), masked.phone('024412'), masked.name('Kwame  Mensah')]).toEqual([
      'GHA-*******89-0', '*******456', '*******', 'K***  M***',
    ]);
    expect(['00123', ' 1 23', 'gt-7', '000', '', null].map(staffKey)).toEqual(['123', '123', 'GT-7', null, null, null]);
  });
});

describe('waiting in the outbox', () => {
  let shop: ReturnType<typeof seedShopDb>;
  let db: Db;
  const sealer = new Sealer(SHOP_KEY);
  beforeEach(() => {
    shop = seedShopDb(':memory:');
    db = shop.db;
    db.exec('DELETE FROM outbox');
  });
  afterEach(() => db.close());

  const typed = (more: Record<string, unknown> = {}) => readCustomerEntry({
    requestId: '7d1c1c6e-0f0b-4c55-9a55-ab12cd34ef56', fullName: 'Esi Addo', staffNumber: '00123', phone: '0244123456',
    ghanaCard: 'GHA1234567890', districtStation: 'Accra Central',
    witness: { fullName: 'Kwame Mensah', phone: '0244987654', ghanaCard: 'NGA9876543210', address: 'GA-123-4567', formSignedOn: '2026-12-20' }, ...more,
  });
  const queue = (entry = typed(), approvedBy = shop.manager.user_id) => queueCustomerEntry(db, sealer, {
    entry, deviceId: shop.tills[1]!.deviceId, enteredBy: shop.tills[1]!.cashier.user_id, approvedBy,
  });
  const rows = () => all<{ event_type: string; device_id: string; aggregate_id: string; payload: string }>(db, 'SELECT * FROM outbox ORDER BY rowid');

  it('one record each for the customer, the private details and the witness, all sealed', () => {
    const customerId = queue();
    const people = { enteredBy: shop.tills[1]!.cashier.user_id, approvedBy: shop.manager.user_id };
    expect(rows().map((row) => [row.event_type, row.aggregate_id, sealer.open(JSON.parse(row.payload))])).toEqual([
      ['customer.added', customerId, { customerId, staffNumber: '00123', fullName: 'Esi Addo', company: null, phone: '0244123456', email: null, ...people }],
      ['customer.private_saved', customerId, { customerId, ghanaCard: 'GHA-123456789-0', districtStation: 'Accra Central', ...people }],
      ['hp.witness_saved', customerId, {
        witnessId: expect.any(String), customerId, contractId: null, fullName: 'Kwame Mensah', phone: '0244987654', ghanaCard: 'NGA-987654321-0',
        address: 'GA-123-4567', formSignedOn: '2026-12-20', ...people,
      }],
    ]);
  });

  it('nothing in the till\'s whole file can be read, and the activity log says who and what, without a value', () => {
    queue();
    const everything = all<{ name: string }>(db, "SELECT name FROM sqlite_master WHERE type = 'table'")
      .map(({ name }) => JSON.stringify(all(db, `SELECT * FROM "${name}"`))).join('\n');
    expect(everything).not.toMatch(/Esi Addo|00123|0244123456|123456789|Accra Central|Kwame|0244987654|987654321|GA-123/);
    expect(all(db, "SELECT actor_id, entity_id, details FROM audit_log WHERE action = 'customer.details_typed'")).toEqual([{
      actor_id: shop.tills[1]!.cashier.user_id,
      entity_id: expect.any(String),
      details: JSON.stringify({
        approved_by: shop.manager.user_id,
        fields: ['full_name', 'staff_number', 'phone', 'ghana_card', 'district_station', 'witness_full_name', 'witness_phone', 'witness_ghana_card', 'witness_address', 'witness_form_signed_on'],
        new_customer: true,
      }),
    }]);
  });

  it('the same request again adds nothing, also with another manager; with other contents it is refused', () => {
    const customerId = queue();
    expect(queue(typed(), shop.admin.user_id)).toBe(customerId);
    expect(rows()).toHaveLength(3);
    expect(all(db, "SELECT 1 FROM audit_log WHERE action = 'customer.details_typed'")).toHaveLength(1);
    expect(() => queue(typed({ phone: '0200000000' }))).toThrow('These details were saved before you changed them. Look at the list first.');
    expect(rows()).toHaveLength(3);
  });

  it('only what was filled in is sent for somebody who is known already', () => {
    const customerId = newUuid();
    expect(queue(readCustomerEntry({ requestId: newUuid(), customerId, ghanaCard: 'GHA1234567890' }))).toBe(customerId);
    expect(rows().map((row) => [row.event_type, sealer.open(JSON.parse(row.payload))])).toEqual([
      ['customer.private_saved', expect.objectContaining({ customerId, ghanaCard: 'GHA-123456789-0', districtStation: null })],
    ]);
  });
});
