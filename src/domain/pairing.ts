import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { getDevice, registerDevice } from './devices.ts';
import { DomainError } from './errors.ts';
import { PermissionError } from './permissions.ts';
import { requireUser } from './users.ts';

/**
 * Pairing a till PC with the shop's till server.
 *
 * Every browser on the shop network must prove which till it is before it may
 * list users, log in or sell. An admin pairs it once (with their PIN); the
 * browser then keeps a credential `<deviceId>.<secret>` and sends it with every
 * request. Only the SHA-256 of the secret is stored, so a copy of the database
 * does not let anyone impersonate a till. Pairing again revokes the old secret.
 */

export class PairingError extends DomainError {
  override name = 'PairingError';
}

export interface Pairing {
  deviceId: string;
  deviceName: string;
  /** `<deviceId>.<secret>`; returned once, never stored. */
  credential: string;
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex');
}

/** Issue a fresh credential for an existing device, revoking any earlier one. */
export function pairDevice(db: Db, input: { deviceId: string; pairedBy: string; at?: string }): Pairing {
  return transaction(db, () => {
    const device = getDevice(db, input.deviceId);
    if (!device || !device.is_active) throw new PairingError(`device ${input.deviceId} is not an active till`);
    const admin = requireUser(db, input.pairedBy);
    if (admin.role !== 'admin') {
      throw new PermissionError('only an admin can pair a till');
    }
    const at = input.at ?? nowIso();
    const secret = randomBytes(32).toString('base64url');
    run(db, 'UPDATE device_pairings SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL', at, device.device_id);
    run(
      db,
      'INSERT INTO device_pairings (secret_hash, device_id, paired_by, paired_at, revoked_at) VALUES (?, ?, ?, ?, NULL)',
      hashSecret(secret),
      device.device_id,
      admin.user_id,
      at,
    );
    appendAudit(db, {
      deviceId: device.device_id,
      actorId: admin.user_id,
      action: 'device.paired',
      entityType: 'device',
      entityId: device.device_id,
      occurredAt: at,
      details: { name: device.name },
    });
    return { deviceId: device.device_id, deviceName: device.name, credential: `${device.device_id}.${secret}` };
  });
}

/**
 * Pair a browser as the till called `name`: the active device of that name if
 * there is one (re-pairing a replaced PC), otherwise a new device in this shop.
 */
export function pairTillByName(db: Db, input: { name: string; pairedBy: string }): Pairing {
  const name = input.name.trim();
  if (!/^[A-Za-z0-9 _.-]{1,32}$/.test(name)) {
    throw new PairingError('till name must be 1-32 letters, digits, spaces or _.-');
  }
  return transaction(db, () => {
    const existing = get<{ device_id: string }>(
      db,
      'SELECT device_id FROM devices WHERE name = ? AND is_active = 1 ORDER BY registered_at LIMIT 1',
      name,
    );
    if (existing) return pairDevice(db, { deviceId: existing.device_id, pairedBy: input.pairedBy });
    const store = get<{ store_id: string }>(db, 'SELECT store_id FROM devices ORDER BY registered_at LIMIT 1');
    if (!store) throw new PairingError('this till server has no shop yet: run the setup first');
    const { device } = registerDevice(db, { storeId: store.store_id, name, model: 'browser' });
    return pairDevice(db, { deviceId: device.device_id, pairedBy: input.pairedBy });
  });
}

/** The active device a credential belongs to, or undefined. */
export function resolveCredential(db: Db, credential: string): string | undefined {
  const dot = credential.indexOf('.');
  if (dot <= 0) return undefined;
  const deviceId = credential.slice(0, dot);
  const presented = Buffer.from(hashSecret(credential.slice(dot + 1)), 'hex');
  const row = get<{ secret_hash: string }>(
    db,
    `SELECT p.secret_hash FROM device_pairings p JOIN devices d ON d.device_id = p.device_id
      WHERE p.device_id = ? AND p.revoked_at IS NULL AND d.is_active = 1 AND p.secret_hash = ?`,
    deviceId,
    presented.toString('hex'),
  );
  if (!row) return undefined;
  // The lookup already matched; compare once more in constant time for form's sake.
  return timingSafeEqual(Buffer.from(row.secret_hash, 'hex'), presented) ? deviceId : undefined;
}
