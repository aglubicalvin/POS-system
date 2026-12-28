import { all, nowIso, run, scalar, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { DomainError } from './errors.ts';
import { queueRows } from './outbox-rows.ts';
import { assertCan, type Role } from './permissions.ts';
import { getUser, hashSecret, requireUser } from './users.ts';

/**
 * The people who can log in at the shop's tills: an admin turns somebody off who has left,
 * and gives a new PIN when the old one is forgotten or known to somebody else. Nobody is
 * deleted, because their sales keep their name.
 *
 * Both changes say how it should be afterwards, so the same one sent again does no harm.
 * `updated_at` can't tell whether somebody else changed a person: every login writes it.
 */

export class StaffError extends DomainError {
  override name = 'StaffError';
}

class NotInTheListError extends StaffError {
  override readonly status = 404;
}

class TurnsOffThemselvesError extends StaffError {
  override readonly status = 409;
}

export interface StaffMember {
  userId: string;
  fullName: string;
  role: Role;
  isActive: boolean;
}

/** A PIN is 4 to 8 digits. */
export const isPin = (pin: string): boolean => /^\d{4,8}$/.test(pin);
export const PIN_RULE = 'the PIN must be 4 to 8 digits';

/** Everybody, also who is turned off. Never a PIN, not even its hash. */
export function listStaff(db: Db): StaffMember[] {
  return all<{ user_id: string; full_name: string; role: Role; is_active: number }>(
    db,
    'SELECT user_id, full_name, role, is_active FROM users ORDER BY is_active DESC, full_name COLLATE NOCASE, user_id',
  ).map((row) => ({ userId: row.user_id, fullName: row.full_name, role: row.role, isActive: row.is_active === 1 }));
}

interface Change {
  userId: string;
  /** The admin who does it, and the till they do it at. */
  by: { userId: string; deviceId: string };
}

/** The person, once it is clear that `by` may change them. By now `by` may be turned off as well. */
function person(db: Db, { userId, by }: Change): StaffMember {
  assertCan(requireUser(db, by.userId).role, 'user.manage');
  const user = getUser(db, userId);
  if (!user) throw new NotInTheListError('This person is not in the staff list');
  return { userId, fullName: user.full_name, role: user.role, isActive: user.is_active === 1 };
}

function log(db: Db, { by }: Change, action: string, who: StaffMember): void {
  appendAudit(db, {
    deviceId: by.deviceId,
    actorId: by.userId,
    action,
    entityType: 'user',
    entityId: who.userId,
    details: { fullName: who.fullName, role: who.role },
  });
}

/** How often this person was turned off. A login from before the last time is over. */
export const timesTurnedOff = (db: Db, userId: string): number =>
  Number(scalar(db, 'SELECT times FROM staff_turned_off WHERE user_id = ?', userId) ?? 0);

/** Turns somebody off or on. Turned off, they can't log in or approve anything. */
export function setStaffActive(db: Db, change: Change & { isActive: boolean }): StaffMember {
  const { userId, by, isActive } = change;
  return transaction(db, () => {
    const now = person(db, change);
    // Whoever does this is an admin and stays one, so the shop always has one.
    if (!isActive && userId === by.userId) throw new TurnsOffThemselvesError("You can't turn yourself off. Ask another admin.");
    if (now.isActive === isActive) return now;
    run(db, 'UPDATE users SET is_active = ?, updated_at = ? WHERE user_id = ?', isActive ? 1 : 0, nowIso(), userId);
    if (!isActive) run(db, 'INSERT INTO staff_turned_off (user_id, times) VALUES (?, 1) ON CONFLICT (user_id) DO UPDATE SET times = times + 1', userId);
    log(db, change, isActive ? 'user.turned_on' : 'user.turned_off', now);
    queueRows(db, 'user', by.deviceId, userId);
    return { ...now, isActive };
  });
}

/** Gives somebody a new PIN. Whoever was locked out by wrong PINs can log in with it at once. */
export function setStaffPin(db: Db, change: Change & { pin: string }): StaffMember {
  if (!isPin(change.pin)) throw new StaffError(PIN_RULE);
  return transaction(db, () => {
    const now = person(db, change);
    run(
      db,
      'UPDATE users SET pin_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE user_id = ?',
      hashSecret(change.pin),
      nowIso(),
      change.userId,
    );
    log(db, change, 'user.pin_changed', now);
    return now;
  });
}
