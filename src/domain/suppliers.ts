import { all, get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { DomainError } from './errors.ts';
import { newUuid } from './ids.ts';
import { createSupplier, type SupplierRow } from './inventory.ts';

/**
 * The shop's list of suppliers. A delivery from a name that isn't in it adds that name
 * (`supplierOfDelivery`); otherwise somebody adds and changes them by hand. Who may do that
 * is the capability `supplier.manage`, which the server checks.
 */

export class SupplierError extends DomainError {
  override name = 'SupplierError';
}

/** What is in the list now stands in the way: nothing was saved. */
export class SupplierConflictError extends SupplierError {
  override readonly status = 409;
}

export interface SupplierDetails {
  name: string;
  phone: string | null;
  email: string | null;
}

export interface ListedSupplier extends SupplierDetails {
  supplierId: string;
  deliveries: number;
  lastDeliveryAt: string | null;
  /** Sent back with a change, so that nobody saves over a change they haven't seen. */
  updatedAt: string;
}

export function listSuppliers(db: Db): ListedSupplier[] {
  return all<ListedSupplier>(
    db,
    `SELECT s.supplier_id AS supplierId, s.name, s.phone, s.email, s.updated_at AS updatedAt,
            COUNT(g.grn_id) AS deliveries, MAX(g.received_at) AS lastDeliveryAt
       FROM suppliers s
       LEFT JOIN goods_received g ON g.supplier_id = s.supplier_id
      WHERE s.is_active = 1
      GROUP BY s.supplier_id
      ORDER BY s.name COLLATE NOCASE, s.supplier_id`,
  );
}

const tidy = (name: string) => name.trim().replace(/\s+/g, ' ');
/** Two names with the same key are one supplier. SQLite's lower() only knows A to Z. */
const nameKey = (name: string) => tidy(name).normalize('NFC').toLowerCase();

/** The supplier with this name, however it is written. */
function named(db: Db, name: string, otherThan = ''): SupplierRow | undefined {
  const key = nameKey(name);
  return all<SupplierRow>(db, 'SELECT * FROM suppliers WHERE is_active = 1 AND supplier_id <> ? ORDER BY created_at, supplier_id', otherThan).find((s) => nameKey(s.name) === key);
}

/** What was typed, tidied. Throws what is wrong with it. */
function checked(typed: { name: string; phone?: string | undefined; email?: string | undefined }): SupplierDetails {
  const name = tidy(typed.name);
  const phone = typed.phone?.trim() || null;
  const email = typed.email?.trim() || null;
  if (!name || name.length > 80) throw new SupplierError('Enter the name of the supplier (at most 80 characters)');
  if (phone && phone.length > 40) throw new SupplierError('A telephone number is at most 40 characters');
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new SupplierError('Enter an e-mail address like orders@example.com');
  return { name, phone, email };
}

interface By {
  deviceId: string;
  userId: string;
}

function add(db: Db, by: By, supplierId: string, details: SupplierDetails): SupplierRow {
  const { name, phone, email } = details;
  const row = createSupplier(db, { deviceId: by.deviceId, name, ...(phone ? { phone } : {}), ...(email ? { email } : {}) }, supplierId);
  log(db, by, 'supplier.created', supplierId, { name, phone, email });
  return row;
}

const log = (db: Db, by: By, action: string, supplierId: string, details: Record<string, unknown>) =>
  appendAudit(db, { deviceId: by.deviceId, actorId: by.userId, action, entityType: 'supplier', entityId: supplierId, details });

/** The supplier a delivery comes from: the one in the list, or a new one with this name. */
export function supplierOfDelivery(db: Db, by: By, name: string): SupplierRow {
  return transaction(db, () => named(db, name) ?? add(db, by, newUuid(), { name: tidy(name), phone: null, email: null }));
}

/**
 * Without `updatedAt` it adds the supplier with this id, which the page chose. If it is
 * there already, the page has sent it twice: it stays as it is now.
 * With `updatedAt`, from the list, it changes the supplier, unless somebody else has done so
 * since. The same change sent again finds it done.
 */
export function saveSupplier(
  db: Db,
  input: By & { supplierId: string; name: string; phone?: string | undefined; email?: string | undefined; updatedAt?: string | undefined },
): SupplierDetails & { supplierId: string } {
  const { supplierId, updatedAt } = input;
  const details = checked(input);
  const by = { deviceId: input.deviceId, userId: input.userId };
  return transaction(db, () => {
    const now = get<SupplierRow>(db, 'SELECT * FROM suppliers WHERE supplier_id = ?', supplierId);
    if (updatedAt === undefined && now) return { supplierId, name: now.name, phone: now.phone, email: now.email };
    if (updatedAt !== undefined && !now) throw new SupplierConflictError('This supplier is not in the list');

    const changes = now
      ? Object.fromEntries((['name', 'phone', 'email'] as const).filter((key) => now[key] !== details[key]).map((key) => [key, { from: now[key], to: details[key] }]))
      : {};
    if (now && Object.keys(changes).length === 0) return { supplierId, ...details };
    if (now && now.updated_at !== updatedAt) {
      throw new SupplierConflictError(`Somebody else has changed ${now.name} meanwhile. Nothing was saved now: open it from the list again.`);
    }
    // Two rows may have one name from before names were compared like this: each can still be changed.
    const taken = now && nameKey(now.name) === nameKey(details.name) ? undefined : named(db, details.name, supplierId);
    if (taken) throw new SupplierConflictError(`${taken.name} is in the list already`);

    if (!now) add(db, by, supplierId, details);
    else {
      run(db, 'UPDATE suppliers SET name = ?, phone = ?, email = ?, updated_at = ? WHERE supplier_id = ?', details.name, details.phone, details.email, nowIso(), supplierId);
      log(db, by, 'supplier.changed', supplierId, changes);
    }
    return { supplierId, ...details };
  });
}
