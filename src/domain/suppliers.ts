import { all, get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { DomainError } from './errors.ts';
import { createSupplier, type SupplierRow } from './inventory.ts';

/**
 * The shop's list of suppliers. A delivery from a name that isn't in it adds that name
 * (`/api/stock/receive`); here somebody adds and changes them by hand. Who may do that is
 * the capability `supplier.manage`, which the server checks.
 */

export class SupplierError extends DomainError {
  override name = 'SupplierError';
}

export class SupplierNameTakenError extends SupplierError {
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
}

export function listSuppliers(db: Db): ListedSupplier[] {
  return all<ListedSupplier>(
    db,
    `SELECT s.supplier_id AS supplierId, s.name, s.phone, s.email,
            COUNT(g.grn_id) AS deliveries, MAX(g.received_at) AS lastDeliveryAt
       FROM suppliers s
       LEFT JOIN goods_received g ON g.supplier_id = s.supplier_id
      WHERE s.is_active = 1
      GROUP BY s.supplier_id
      ORDER BY s.name COLLATE NOCASE, s.supplier_id`,
  );
}

/** What was typed, tidied. Throws what is wrong with it. */
function checked(typed: { name: string; phone?: string | undefined; email?: string | undefined }): SupplierDetails {
  const name = typed.name.trim().replace(/\s+/g, ' ');
  const phone = typed.phone?.trim() || null;
  const email = typed.email?.trim() || null;
  if (!name || name.length > 80) throw new SupplierError('Enter the name of the supplier (at most 80 characters)');
  if (phone && phone.length > 40) throw new SupplierError('A telephone number is at most 40 characters');
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new SupplierError('Enter an e-mail address like orders@example.com');
  return { name, phone, email };
}

/**
 * Adds the supplier with this id, or changes it if there is one. The page chooses the id of
 * a new one, so sending the same again changes nothing and logs nothing.
 */
export function saveSupplier(
  db: Db,
  input: { supplierId: string; deviceId: string; userId: string; name: string; phone?: string | undefined; email?: string | undefined },
): SupplierDetails & { supplierId: string } {
  const { supplierId, deviceId, userId } = input;
  const details = checked(input);
  return transaction(db, () => {
    const taken = get<{ name: string }>(
      db,
      'SELECT name FROM suppliers WHERE lower(name) = lower(?) AND is_active = 1 AND supplier_id <> ?',
      details.name,
      supplierId,
    );
    if (taken) throw new SupplierNameTakenError(`${taken.name} is in the list already`);
    const log = (action: string, what: Record<string, unknown>) =>
      appendAudit(db, { deviceId, actorId: userId, action, entityType: 'supplier', entityId: supplierId, details: what });

    const before = get<SupplierRow>(db, 'SELECT * FROM suppliers WHERE supplier_id = ?', supplierId);
    if (!before) {
      createSupplier(db, { deviceId, name: details.name, ...(details.phone ? { phone: details.phone } : {}), ...(details.email ? { email: details.email } : {}) }, supplierId);
      log('supplier.created', { ...details });
    } else {
      const changes = Object.fromEntries(
        (['name', 'phone', 'email'] as const).filter((key) => before[key] !== details[key]).map((key) => [key, { from: before[key], to: details[key] }]),
      );
      if (Object.keys(changes).length > 0) {
        run(db, 'UPDATE suppliers SET name = ?, phone = ?, email = ?, updated_at = ? WHERE supplier_id = ?', details.name, details.phone, details.email, nowIso(), supplierId);
        log('supplier.changed', changes);
      }
    }
    return { supplierId, ...details };
  });
}
