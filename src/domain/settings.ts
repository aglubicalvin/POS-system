import { DomainError } from './errors.ts';
import { get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { assertCan, CASHIER_MAX_DISCOUNT_BP, type Role } from './permissions.ts';

/**
 * Till-only settings, stored in till_settings (created by migration 0002; not
 * part of the schema shared with the server). Every change is audited.
 */

export class SettingsError extends DomainError {
  override name = 'SettingsError';
}

const DISCOUNT_LIMIT_KEY = 'cashier_discount_limit_bp';

/** The share of a line a cashier may discount without a manager, in basis points. Default 5%. */
export function cashierDiscountLimitBp(db: Db): number {
  return (
    get<{ value: number }>(db, 'SELECT value FROM till_settings WHERE key = ?', DISCOUNT_LIMIT_KEY)?.value ??
    CASHIER_MAX_DISCOUNT_BP
  );
}

export function setCashierDiscountLimitBp(
  db: Db,
  input: { limitBp: unknown; userId: string; deviceId: string },
): number {
  const user = get<{ role: Role }>(db, 'SELECT role FROM users WHERE user_id = ? AND is_active = 1', input.userId);
  if (!user) throw new SettingsError('unknown user');
  assertCan(user.role, 'settings.discount');
  const limitBp = input.limitBp;
  if (typeof limitBp !== 'number' || !Number.isInteger(limitBp) || limitBp < 0 || limitBp > 10_000) {
    throw new SettingsError('the discount limit must be a whole number of basis points from 0 to 10000 (0% to 100%)');
  }
  return transaction(db, () => {
    const oldValue = cashierDiscountLimitBp(db);
    const at = nowIso();
    run(
      db,
      `INSERT INTO till_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      DISCOUNT_LIMIT_KEY,
      limitBp,
      input.userId,
      at,
    );
    appendAudit(db, {
      deviceId: input.deviceId,
      actorId: input.userId,
      action: 'setting.changed',
      entityType: 'setting',
      entityId: DISCOUNT_LIMIT_KEY,
      occurredAt: at,
      details: { key: DISCOUNT_LIMIT_KEY, oldValue, newValue: limitBp },
    });
    return limitBp;
  });
}

const CASH_VARIANCE_KEY = 'cash_variance_limit';
/** A cash-up difference above this (pesewas) needs a manager. Default GHS 5.00. */
export const DEFAULT_CASH_VARIANCE_LIMIT = 500;

export function cashVarianceLimit(db: Db): number {
  return get<{ value: number }>(db, 'SELECT value FROM till_settings WHERE key = ?', CASH_VARIANCE_KEY)?.value ?? DEFAULT_CASH_VARIANCE_LIMIT;
}

export function setCashVarianceLimit(db: Db, input: { limit: unknown; userId: string; deviceId: string }): number {
  const user = get<{ role: Role }>(db, 'SELECT role FROM users WHERE user_id = ? AND is_active = 1', input.userId);
  if (!user) throw new SettingsError('unknown user');
  assertCan(user.role, 'shift.approve');
  const limit = input.limit;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 0 || limit > 100_000) {
    throw new SettingsError('the cash-up limit must be a whole number of pesewas from 0 to 100000 (GHS 0 to GHS 1,000)');
  }
  return transaction(db, () => {
    const oldValue = cashVarianceLimit(db);
    const at = nowIso();
    run(
      db,
      `INSERT INTO till_settings (key, value, updated_by, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
      CASH_VARIANCE_KEY,
      limit,
      input.userId,
      at,
    );
    appendAudit(db, {
      deviceId: input.deviceId,
      actorId: input.userId,
      action: 'setting.changed',
      entityType: 'setting',
      entityId: CASH_VARIANCE_KEY,
      occurredAt: at,
      details: { key: CASH_VARIANCE_KEY, oldValue, newValue: limit },
    });
    return limit;
  });
}

/** 500 → "5", 750 → "7.5": for messages only, never for money. */
export function percentText(bp: number): string {
  return String(bp / 100);
}
