import { all, get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { CustomerDetailsError, masked } from './customer-details.ts';
import { DomainError } from './errors.ts';
import { isUuid, newUuid } from './ids.ts';
import { enqueue } from './outbox.ts';
import type { Sealer } from './sealed-payload.ts';

/**
 * The customers this shop's tills can put on a sale, each with a short number such as C-0048.
 *
 * The till server gives out the numbers, so it works without internet, and never gives one to
 * two people (after a backup is put back: see `leaveNumbersOut`). Name and telephone are kept locked with the shop key: neither the till's file
 * nor a copy of it on a USB drive gives them away. The sale itself only holds the customer's ID.
 */
export interface KnownCustomer {
  customerId: string;
  number: string;
  /** null when an earlier shop key locked it; the office's next copy brings it back. */
  name: string | null;
  /** Masked, to tell two people with one name apart. */
  phone: string | null;
  staffNumber: string | null;
}

/** Who buys: somebody the till knows, or somebody new with a name and perhaps a telephone. */
export type SaleCustomer = { customerId: string } | { fullName: string; phone: string | null };

export class NoShopKeyError extends DomainError {
  override name = 'NoShopKeyError';
  override readonly status = 409;
}

interface Row {
  customer_id: string;
  number: number;
  sealed: string;
}

interface Details {
  name: string;
  phone: string | null;
  staffNumber: string | null;
}

const FOUND_AT_MOST = 8;
const NUMBER = /^c[\s-]*0*(\d{1,9})$/i;
const WHOLE_PHONE = 10;
/** More customers than a shop adds between two backups. */
const LEFT_OUT = 500;

const numberText = (number: number) => `C-${String(number).padStart(4, '0')}`;

/** What the page sent, put right. null: nobody was named. */
export function readSaleCustomer(typed: unknown): SaleCustomer | null {
  if (typed === undefined || typed === null) return null;
  const { customerId, fullName, phone, ...more } = typeof typed === 'object' && !Array.isArray(typed) ? (typed as Record<string, unknown>) : { typed };
  if (Object.keys(more).length > 0) throw new CustomerDetailsError('At a sale, only a name and a telephone are taken.');
  if (customerId !== undefined) {
    if (typeof customerId !== 'string' || !isUuid(customerId)) throw new CustomerDetailsError('Choose the customer again.');
    return { customerId };
  }
  const name = short(fullName, "The customer's name", 120);
  if (!name) throw new CustomerDetailsError("Enter the customer's name, or take the customer off the sale.");
  if (!/\p{L}/u.test(name) || NUMBER.test(name)) throw new CustomerDetailsError("Type the customer's name, not a number.");
  return { fullName: name, phone: short(phone, "The customer's telephone", 40) };
}

function short(value: unknown, what: string, longest: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new CustomerDetailsError(`${what} must be text.`);
  const text = value.trim();
  if (text.length > longest) throw new CustomerDetailsError(`${what} is too long (at most ${longest} characters).`);
  return text || null;
}

/**
 * The customer of a sale, in the sale's own transaction: somebody new is only kept when the
 * sale is, and goes to the office with it. `approvedBy` is null for a cashier's entry.
 */
export function customerOfSale(
  db: Db,
  sealer: Sealer | undefined,
  customer: SaleCustomer,
  by: { deviceId: string; userId: string; approvedBy: string | null },
): { customerId: string; number: string } {
  if ('customerId' in customer) {
    const known = get<Row>(db, 'SELECT * FROM shop_customers WHERE customer_id = ? AND removed_at IS NULL', customer.customerId);
    if (!known) throw new CustomerDetailsError("This customer isn't in the list any more. Choose the customer again.");
    return { customerId: known.customer_id, number: numberText(known.number) };
  }
  if (!sealer) {
    throw new NoShopKeyError("This till isn't connected to the office yet, so it can't keep a customer. Take the customer off and press Sell again.");
  }
  const customerId = newUuid();
  const { fullName, phone } = customer;
  const number = rememberCustomer(db, sealer, customerId, { name: fullName, phone, staffNumber: null });
  enqueue(db, {
    deviceId: by.deviceId,
    eventType: 'customer.added',
    aggregateType: 'customer',
    aggregateId: customerId,
    payload: sealer.seal({ customerId, staffNumber: null, fullName, company: null, phone, email: null, enteredBy: by.userId, approvedBy: by.approvedBy }),
    idempotencyKey: `customer:${customerId}:sale`,
  });
  appendAudit(db, {
    deviceId: by.deviceId,
    actorId: by.userId,
    action: 'customer.added_at_sale',
    entityType: 'customer',
    entityId: customerId,
    details: { number, fields: ['full_name', ...(phone ? ['phone'] : [])] },
  });
  return { customerId, number };
}

/** Gives somebody new the next number. Returns it as people read it. */
export function rememberCustomer(db: Db, sealer: Sealer, customerId: string, details: Details): string {
  return transaction(db, () => {
    const number = highestNumber(db) + 1;
    run(db, 'INSERT INTO shop_customers (customer_id, number, sealed, created_at) VALUES (?, ?, ?, ?)', customerId, number, lock(sealer, details), nowIso());
    return numberText(number);
  });
}

/** Takes over the office's customers: new ones get a number, and names it changed are the new ones. */
export function followOfficeCustomers(db: Db, sealer: Sealer, customers: ReadonlyArray<Record<string, unknown>>): void {
  // The office has them after all, so they can be chosen again.
  run(db, 'UPDATE shop_customers SET removed_at = NULL WHERE removed_at IS NOT NULL AND customer_id IN (SELECT value FROM json_each(?))', JSON.stringify(customers.map((row) => row.customer_id)));
  const known = new Map(all<Row>(db, 'SELECT * FROM shop_customers').map((row) => [row.customer_id, open(sealer, row)]));
  for (const row of customers) {
    const id = String(row.customer_id);
    const office: Details = { name: String(row.full_name), phone: (row.phone as string | null) ?? null, staffNumber: (row.staff_number as string | null) ?? null };
    if (!known.has(id)) {
      rememberCustomer(db, sealer, id, office);
      continue;
    }
    const own = known.get(id);
    // The office only sends the end of a telephone. A whole one that was typed here stays while it is the same.
    if (own?.phone && masked.phone(own.phone) === office.phone) office.phone = own.phone;
    if (own?.name === office.name && own.phone === office.phone && own.staffNumber === office.staffNumber) continue;
    run(db, 'UPDATE shop_customers SET sealed = ? WHERE customer_id = ?', lock(sealer, office), id);
  }
}

/** The customers for a sale that this fits: part of a name, a telephone, a staff number, or a number like C-0048. */
export function findCustomers(db: Db, sealer: Sealer | undefined, text: string): KnownCustomer[] {
  return search(db, sealer, text, 'removed_at IS NULL').slice(0, FOUND_AT_MOST);
}

/** The same for past sales: everybody, also who was taken out of the sync since. */
export function findBuyers(db: Db, sealer: Sealer | undefined, text: string): KnownCustomer[] {
  return search(db, sealer, text, '1');
}

/** What is searched for. Cut here only, so that what is counted is what is looked up. */
export const searchText = (typed: unknown): string => (typeof typed === 'string' ? typed.trim().slice(0, 120).trim() : '');

/** The digits when this looks up one whole telephone, else null: also for a +233 number that is still being typed. */
export function wholePhone(text: string): string | null {
  const digits = PHONE.test(text) ? phoneDigits(text) : '';
  return digits.length < WHOLE_PHONE || (/^\s*\+\s*233/.test(text) && digits.startsWith('233') && digits.length < 12) ? null : digits;
}

function search(db: Db, sealer: Sealer | undefined, text: string, who: 'removed_at IS NULL' | '1'): KnownCustomer[] {
  const wanted = text.trim().toLowerCase();
  if (!wanted) return [];
  const number = NUMBER.exec(wanted)?.[1];
  if (number) return all<Row>(db, `SELECT * FROM shop_customers WHERE number = ? AND ${who}`, Number(number)).map((row) => shown(sealer, row));
  const typed = PHONE.test(wanted) ? phoneDigits(wanted) : '';
  const digits = wholePhone(wanted) ?? (typed.length < WHOLE_PHONE ? typed : '');
  return all<Row>(db, `SELECT * FROM shop_customers WHERE ${who}`)
    .map((row) => ({ row, own: open(sealer, row) }))
    .filter(({ own }) => own && (own.name.toLowerCase().includes(wanted) || own.staffNumber?.toLowerCase() === wanted || samePhone(own.phone, digits)))
    .sort((a, b) => a.own!.name.localeCompare(b.own!.name) || a.row.number - b.row.number)
    .map(({ row }) => shown(sealer, row));
}

/** Number and name of these customers, by ID. */
export function customersById(db: Db, sealer: Sealer | undefined, ids: string[]): Map<string, KnownCustomer> {
  return new Map(
    all<Row>(db, 'SELECT * FROM shop_customers WHERE customer_id IN (SELECT value FROM json_each(?))', JSON.stringify(ids))
      .map((row) => [row.customer_id, shown(sealer, row)]),
  );
}

const PHONE = /^[\d\s+()-]+$/;
const phoneDigits = (phone: string) => phone.replace(/\D/g, '').replace(/^233(?=\d{9}$)/, '0');

/** Only a whole number or the end that everybody sees: with other parts, the hidden digits could be tried out one by one. */
function samePhone(phone: string | null, digits: string): boolean {
  if (!phone || digits === '') return false;
  const end = phoneDigits(phone.includes('*') ? phone : masked.phone(phone));
  if (end === '') return false;
  if (digits.length < WHOLE_PHONE) return digits === end;
  return phone.includes('*') ? digits.endsWith(end) : phoneDigits(phone) === digits;
}

const lock = (sealer: Sealer, details: Details) => sealer.seal({ ...details }).sealed;

/** What was opened before, in memory only: a search looks at every customer while the tills wait. */
const opened = new WeakMap<Sealer, Map<string, Details>>();

function open(sealer: Sealer | undefined, { sealed }: Row): Details | null {
  if (!sealer) return null;
  let known = opened.get(sealer);
  if (!known) opened.set(sealer, (known = new Map()));
  const details = known.get(sealed) ?? (sealer.open({ sealed }) as Details | null);
  if (details) known.set(sealed, details);
  return details;
}

function shown(sealer: Sealer | undefined, row: Row): KnownCustomer {
  const own = open(sealer, row);
  return {
    customerId: row.customer_id,
    number: numberText(row.number),
    name: own?.name ?? null,
    phone: own?.phone ? (own.phone.includes('*') ? own.phone : masked.phone(own.phone)) : null,
    staffNumber: own?.staffNumber ?? null,
  };
}

/** The highest number that was given out or left out. */
export function highestNumber(db: Db): number {
  return get<{ highest: number }>(
    db,
    `SELECT MAX(COALESCE((SELECT MAX(number) FROM shop_customers), 0),
                COALESCE((SELECT CAST(value AS INTEGER) FROM sync_state WHERE key = 'customer_numbers_after'), 0)) AS highest`,
  )!.highest;
}

/**
 * For a till that starts again from a backup: numbers that were given out after it aren't in it,
 * and somebody may have been told theirs. So the next ones start well after them, and after
 * `replaced`: the highest number of the till data that the backup replaces, where there is any.
 */
export function leaveNumbersOut(db: Db, replaced = 0): void {
  run(
    db,
    `INSERT INTO sync_state (key, value) VALUES ('customer_numbers_after', ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    String(Math.max(highestNumber(db), replaced) + LEFT_OUT),
  );
}
