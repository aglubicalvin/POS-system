import { all, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { DomainError } from './errors.ts';
import { isUuid, newUuid } from './ids.ts';
import { enqueue, findEvent, type EventType, type OutboxRow } from './outbox.ts';
import type { Sealer } from './sealed-payload.ts';

/**
 * Customers, their private details and witnesses, typed in at a till after a manager approved
 * it. They belong to the office: the till sends them there, keeps them sealed until then, and
 * forgets them once the office's copy shows them. What comes back is masked.
 *
 * The rules are those of the database (migrations 0013 and 0014), checked here as well so the
 * person who types hears it at once, also without internet.
 */
export interface CustomerEntry {
  /** Made by the page for this form. Sending the form again changes nothing. */
  requestId: string;
  /** null for somebody new. */
  customerId: string | null;
  /** The first four are only for somebody new; the office changes them later. */
  fullName: string | null;
  staffNumber: string | null;
  company: string | null;
  phone: string | null;
  ghanaCard: string | null;
  districtStation: string | null;
  witness: WitnessEntry | null;
}

export interface WitnessEntry {
  fullName: string;
  phone: string | null;
  ghanaCard: string | null;
  address: string | null;
  /** The date on the signed form, which the manager has checked. */
  formSignedOn: string | null;
}

export class CustomerDetailsError extends DomainError {
  override name = 'CustomerDetailsError';
}

/** The request was used already, for something else. */
export class ChangedRequestError extends DomainError {
  override name = 'ChangedRequestError';
  override readonly status = 409;
}

const CUSTOMER = 'customer';

/** What was typed, put right, or a message for the person who typed it. Never with a value in it. */
export function readCustomerEntry(typed: Record<string, unknown>): CustomerEntry {
  if (!isId(typed.requestId)) throw new CustomerDetailsError('Open this form again.');
  const customerId = readCustomerId(typed);
  const isNew = customerId === null;
  const entry: CustomerEntry = {
    requestId: typed.requestId,
    customerId,
    fullName: isNew ? text(typed.fullName, "The customer's name", 120) : null,
    staffNumber: isNew ? text(typed.staffNumber, 'The staff number', 40) : null,
    company: isNew ? text(typed.company, 'The company', 120) : null,
    phone: isNew ? text(typed.phone, 'The phone number', 40) : null,
    ghanaCard: card(typed.ghanaCard, 'A'),
    districtStation: text(typed.districtStation, 'The district or station', 120),
    witness: witness(typed.witness ?? {}),
  };
  if (isNew && !entry.fullName) throw new CustomerDetailsError("Enter the customer's name.");
  if (!isNew && !entry.ghanaCard && !entry.districtStation && !entry.witness) throw new CustomerDetailsError('Enter at least one detail.');
  return entry;
}

/** Whose details these are. null for somebody new. */
export function readCustomerId(typed: Record<string, unknown>): string | null {
  const customerId = typed.customerId ?? null;
  if (customerId !== null && !isId(customerId)) throw new CustomerDetailsError('Open the list of customers again.');
  return customerId;
}

function witness(typed: unknown): WitnessEntry | null {
  if (typeof typed !== 'object' || typed === null) throw new CustomerDetailsError('Open this form again.');
  const { fullName, phone, ghanaCard, address, formSignedOn } = typed as Record<string, unknown>;
  const entry = {
    fullName: text(fullName, "The witness's name", 120),
    phone: text(phone, "The witness's phone number", 40),
    ghanaCard: card(ghanaCard, "The witness's"),
    address: text(address, "The witness's address", 200),
    formSignedOn: day(formSignedOn),
  };
  if (Object.values(entry).every((value) => value === null)) return null;
  if (!entry.fullName) throw new CustomerDetailsError('Enter the name of the witness.');
  return { ...entry, fullName: entry.fullName };
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && isUuid(value);
}

function text(value: unknown, what: string, longest: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new CustomerDetailsError(`${what} must be text.`);
  const trimmed = value.trim();
  if (trimmed.length > longest) throw new CustomerDetailsError(`${what} is too long (at most ${longest} characters).`);
  return trimmed || null;
}

function card(value: unknown, whose: string): string | null {
  const typed = text(value, `${whose} Ghana card number`, 40);
  if (!typed) return null;
  const parts = /^([A-Z]{3})(\d{9})(\d)$/.exec(typed.replace(/[\s-]/g, '').toUpperCase());
  if (!parts) throw new CustomerDetailsError(`${whose} Ghana card number has three letters and ten digits, like GHA-123456789-0.`);
  return parts.slice(1).join('-');
}

function day(value: unknown): string | null {
  const typed = text(value, 'The date', 20);
  if (!typed) return null;
  const at = new Date(`${typed}T00:00:00Z`);
  if (Number.isNaN(at.getTime()) || at.toISOString().slice(0, 10) !== typed) throw new CustomerDetailsError('Enter the day the form was signed.');
  // The shop's clock is Ghana's, which is UTC all year.
  if (typed > nowIso().slice(0, 10)) throw new CustomerDetailsError('The form cannot be signed in the future.');
  return typed;
}

/** What a till may show of a private value, like `mask_private` in the database. */
export const masked = {
  /** The country and the last digits, to compare with the card on the counter. */
  card: (value: string) => `${value.slice(0, 4)}*******${value.slice(-4)}`,
  phone: (value: string) => `*******${value.length > 6 ? value.slice(-3) : ''}`,
  name: (value: string) => value.replace(/(\S)\S*/g, '$1***'),
};

export interface QueueInput {
  entry: CustomerEntry;
  deviceId: string;
  /** Who typed it. */
  enteredBy: string;
  /** The manager or admin who approved it. The office checks that they are one. */
  approvedBy: string;
}

/** The customer this form was saved for, when it was saved before. Refuses the same request with other contents. */
export function savedBefore(db: Db, sealer: Sealer, entry: CustomerEntry): string | null {
  const [from, mark] = [`${CUSTOMER}:${entry.requestId}:`, sealer.mark(entry)];
  const rows = all<{ aggregate_id: string; idempotency_key: string }>(
    db,
    'SELECT aggregate_id, idempotency_key FROM outbox WHERE idempotency_key > ? AND idempotency_key < ?',
    from,
    `${from}~`,
  );
  if (!rows[0]) return null;
  if (!rows[0].idempotency_key.startsWith(`${from}${mark}`)) {
    throw new ChangedRequestError('These details were saved before you changed them. Look at the list first.');
  }
  return rows[0].aggregate_id;
}

/** Into the outbox, sealed, with a line in the activity log that names the fields. Returns the customer's ID. */
export function queueCustomerEntry(db: Db, sealer: Sealer, { entry, deviceId, enteredBy, approvedBy }: QueueInput): string {
  return transaction(db, () => {
    const saved = savedBefore(db, sealer, entry);
    if (saved) return saved;

    // Never the ID of the request: a call could name somebody in the list there.
    const customerId = entry.customerId ?? newUuid();
    const { fullName, staffNumber, company, phone, ghanaCard, districtStation } = entry;
    const queue = (eventType: EventType, values: Record<string, unknown>) =>
      enqueue(db, {
        deviceId,
        eventType,
        aggregateType: CUSTOMER,
        aggregateId: customerId,
        payload: sealer.seal({ ...values, enteredBy, approvedBy }),
        idempotencyKey: `${CUSTOMER}:${entry.requestId}:${sealer.mark(entry)}:${eventType}`,
      });
    // In this order: the office needs the customer first.
    if (entry.customerId === null) queue('customer.added', { customerId, staffNumber, fullName, company, phone, email: null });
    if (ghanaCard || districtStation) {
      leaveToNewer(db, sealer, customerId, { ghanaCard, districtStation });
      queue('customer.private_saved', { customerId, ghanaCard, districtStation });
    }
    if (entry.witness) queue('hp.witness_saved', { witnessId: newUuid(), customerId, contractId: null, ...entry.witness });

    appendAudit(db, {
      deviceId,
      actorId: enteredBy,
      action: 'customer.details_typed',
      entityType: CUSTOMER,
      entityId: customerId,
      details: {
        approved_by: approvedBy,
        new_customer: entry.customerId === null,
        fields: [
          ...filled({ fullName, staffNumber, company, phone, ghanaCard, districtStation }),
          ...filled({ ...entry.witness }).map((field) => `witness_${field}`),
        ],
      },
    });
    return customerId;
  });
}

/**
 * Entries wait, fail and are sent again, so an older one can arrive last and bring a wrong
 * card number back. What a newer entry says is therefore taken out of the older ones that
 * aren't sent yet. The rest of them stays, with the names of those who typed and approved it.
 */
function leaveToNewer(db: Db, sealer: Sealer, customerId: string, newer: Record<string, string | null>): void {
  const older = all<OutboxRow>(
    db,
    `SELECT * FROM outbox WHERE ${KEPT} AND event_type = 'customer.private_saved' AND aggregate_id = ? AND status <> 'acked'`,
    customerId,
  );
  for (const { event_id: id, payload } of older) {
    const values = sealer.open(JSON.parse(payload));
    if (!values) continue; // sealed with an earlier shop key: it is never sent
    for (const field of Object.keys(newer)) if (newer[field]) values[field] = null;
    const left = Object.keys(newer).some((field) => values[field]);
    if (left) run(db, 'UPDATE outbox SET payload = ? WHERE event_id = ?', JSON.stringify(sealer.seal(values)), id);
    else run(db, "UPDATE outbox SET status = 'acked', acked_at = ?, payload = '{}', last_error = 'a newer entry took its place' WHERE event_id = ?", nowIso(), id);
  }
}

function filled(values: Record<string, unknown>): string[] {
  return Object.keys(values)
    .filter((key) => values[key])
    .map((key) => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`));
}

/** The office's own records need no person at the till; only these do. */
export function isCustomerRecord(row: Pick<OutboxRow, 'aggregate_type'>): boolean {
  return row.aggregate_type === CUSTOMER;
}

/** What was typed in and is still kept here. By its key, so that the whole outbox isn't read for it. */
const KEPT = `idempotency_key > '${CUSTOMER}:' AND idempotency_key < '${CUSTOMER}:~' AND payload <> '{}'`;

/**
 * Everything typed in that the copy from the office doesn't show yet, opened, oldest first.
 * `sent`: the office has it already, and the next copy will show it.
 */
export function entriesNotInCopy(db: Db, sealer: Sealer): Array<{ type: EventType; values: Record<string, any>; sent: boolean }> {
  return all<OutboxRow>(db, `SELECT * FROM outbox WHERE ${KEPT} ORDER BY rowid`).flatMap((row) => {
    const values = sealer.open(JSON.parse(row.payload));
    return values ? [{ type: row.event_type, values, sent: row.status === 'acked' }] : [];
  });
}

/** The copy that just came shows everything that was sent before it, so nothing of that stays here. */
export function forgetSentEntries(db: Db): void {
  run(db, `UPDATE outbox SET payload = '{}' WHERE ${KEPT} AND status = 'acked'`);
}

/**
 * Takes out what a manager doesn't want sent any more, for example a customer who was there
 * already. A new customer goes with everything that waits for them. Returns how many records.
 */
export function removeEntry(db: Db, eventId: string, by: { userId: string; deviceId: string }): number {
  return transaction(db, () => {
    const row = findEvent(db, eventId);
    if (!row || !isCustomerRecord(row) || row.status === 'acked') {
      throw new ChangedRequestError('Only customer details that are still waiting can be removed. Look at the list again.');
    }
    const rows = row.event_type === 'customer.added'
      ? all<OutboxRow>(db, "SELECT * FROM outbox WHERE aggregate_type = ? AND aggregate_id = ? AND status <> 'acked'", CUSTOMER, row.aggregate_id)
      : [row];
    for (const { event_id: id } of rows) {
      run(db, "UPDATE outbox SET status = 'acked', acked_at = ?, payload = '{}', last_error = 'removed by a manager' WHERE event_id = ?", nowIso(), id);
    }
    // Their sales keep the number and the name, but nobody can choose them any more.
    if (row.event_type === 'customer.added') run(db, 'UPDATE shop_customers SET removed_at = ? WHERE customer_id = ?', nowIso(), row.aggregate_id);
    appendAudit(db, {
      deviceId: by.deviceId,
      actorId: by.userId,
      action: 'sync.record_removed',
      entityType: CUSTOMER,
      entityId: row.aggregate_id,
      details: { records: rows.length, types: rows.map((each) => each.event_type) },
    });
    return rows.length;
  });
}
