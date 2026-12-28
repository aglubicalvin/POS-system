import { mkdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.ts';
import { SCHEMA_SQLITE } from '../src/db/schema.ts';

/**
 * Migration 0001 widens payments.method to accept 'bank_transfer'. A till that
 * already has a database file from before it must upgrade in place: every
 * payment row kept, the new method accepted, and the result identical in shape
 * to a freshly created database.
 */
const DIR = resolve(import.meta.dirname, '../test-results/migrations');
const OLD_CHECK = "CHECK (method IN ('cash', 'mobile_money', 'card', 'credit'))";
const NEW_CHECK = "CHECK (method IN ('cash', 'mobile_money', 'card', 'credit', 'bank_transfer'))";

function shape(db: DatabaseSync): Array<{ type: string; name: string; sql: string | null }> {
  return db
    .prepare("SELECT type, name, sql FROM sqlite_master WHERE tbl_name = 'payments' ORDER BY type, name")
    .all() as Array<{ type: string; name: string; sql: string | null }>;
}

function insertPayment(db: DatabaseSync, id: string, method: string): void {
  db.prepare(
    `INSERT INTO payments (payment_id, sale_id, method, amount, status, idempotency_key, provider, provider_ref,
                           failure_reason, reconciled_at, created_at, updated_at)
     VALUES (?, 'sale-1', ?, 500, 'confirmed', ?, NULL, 'REF-' || ?, NULL, NULL, '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z')`,
  ).run(id, method, `key-${id}`, id);
}

describe('migration 0001: payments accept bank_transfer', () => {
  const files: string[] = [];
  afterEach(() => {
    for (const file of files.splice(0)) {
      for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    }
  });

  it('has the new method in the current schema', () => {
    expect(SCHEMA_SQLITE).toContain(NEW_CHECK);
  });

  it('upgrades a database created before it, keeping every payment', () => {
    mkdirSync(DIR, { recursive: true });
    const file = resolve(DIR, `old-${process.pid}-${Date.now()}.db`);
    files.push(file);

    // A database exactly as the previous schema made it, with a sale and payments.
    const old = new DatabaseSync(file);
    old.exec(SCHEMA_SQLITE.replace(NEW_CHECK, OLD_CHECK));
    old.exec(`INSERT INTO users (user_id, full_name, role, created_at, updated_at)
              VALUES ('u-1', 'Old Cashier', 'cashier', '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z')`);
    old.exec(`INSERT INTO sales (sale_id, device_id, receipt_number, cashier_id, subtotal, total, created_at)
              VALUES ('sale-1', 'dev-1', 'R-1', 'u-1', 1000, 1000, '2026-12-01T09:00:00.000Z')`);
    insertPayment(old, 'p-cash', 'cash');
    insertPayment(old, 'p-card', 'card');
    expect(() => insertPayment(old, 'p-bank-early', 'bank_transfer')).toThrow(/CHECK constraint/);
    const before = old.prepare('SELECT * FROM payments ORDER BY payment_id').all();
    old.close();

    const db = openDb(file);
    expect(db.prepare("SELECT version FROM schema_migrations WHERE version = '0001'").get()).toEqual({ version: '0001' });
    expect(db.prepare('SELECT * FROM payments ORDER BY payment_id').all()).toEqual(before);
    insertPayment(db, 'p-bank', 'bank_transfer');
    expect(db.prepare('SELECT method FROM payments WHERE payment_id = ?').get('p-bank')).toEqual({ method: 'bank_transfer' });
    expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
    expect((db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);

    // Same table and indexes as a brand-new database.
    expect(shape(db)).toEqual(shape(openDb(':memory:')));
    db.close();

    // Opening it again does nothing more.
    const again = openDb(file);
    expect(again.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = '0001'").get()).toEqual({ n: 1 });
    expect((again.prepare('SELECT COUNT(*) AS n FROM payments').get() as { n: number }).n).toBe(3);
    again.close();
  });

  it('records the step on a fresh database without rebuilding anything', () => {
    const db = openDb(':memory:');
    expect(db.prepare("SELECT name FROM schema_migrations WHERE version = '0001'").get()).toEqual({
      name: 'payments_bank_transfer',
    });
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'payments_before%'").all()).toEqual([]);
  });
});

/**
 * Migration 0010 prepares a till for sending everything to Supabase. A payment that was
 * waiting to be sent said only what changed, and Supabase has never seen the payment.
 */
describe('migration 0010: a till that never sent anything can start', () => {
  const files: string[] = [];
  afterEach(() => {
    for (const file of files.splice(0)) {
      for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    }
  });

  it('completes the payments that wait, takes PINs out of the queue, leaves the rest alone, and does it once', () => {
    mkdirSync(DIR, { recursive: true });
    const file = resolve(DIR, `before-sync-${process.pid}-${Date.now()}.db`);
    files.push(file);
    const old = openDb(file);
    old.exec("DROP TABLE IF EXISTS sync_rows; DROP TABLE IF EXISTS sync_state; DELETE FROM schema_migrations WHERE version = '0010'");
    old.exec(`INSERT INTO users (user_id, full_name, role, created_at, updated_at)
              VALUES ('u-1', 'Old Cashier', 'cashier', '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z')`);
    old.exec(`INSERT INTO sales (sale_id, device_id, receipt_number, cashier_id, subtotal, total, created_at)
              VALUES ('sale-1', 'dev-1', 'R-1', 'u-1', 1000, 1000, '2026-12-01T09:00:00.000Z')`);
    const said = (id: string) => ({ paymentId: id, saleId: 'sale-1', status: 'confirmed', providerRef: `REF-${id}` });
    for (const [id, method, seq, status] of [['p-waits', 'card', 1, 'pending'], ['p-sent', 'cash', 2, 'acked']] as const) {
      insertPayment(old, id, method);
      old.prepare(
        `INSERT INTO outbox (event_id, device_id, seq, event_type, aggregate_type, aggregate_id, payload, idempotency_key, status, created_at)
         VALUES (?, 'dev-1', ?, 'payment.updated', 'payment', ?, ?, ?, ?, '2026-12-01T09:00:00.000Z')`,
      ).run(`event-${id}`, seq, id, JSON.stringify(said(id)), `key-${id}`, status);
    }
    const staff = { user_id: 'u-1', full_name: 'Old Cashier', role: 'cashier', is_active: 1, created_at: '2026-12-01T08:00:00.000Z', updated_at: '2026-12-01T08:00:00.000Z' };
    for (const [seq, status] of [[3, 'acked'], [4, 'failed']] as const) {
      old.prepare(
        `INSERT INTO outbox (event_id, device_id, seq, event_type, aggregate_type, aggregate_id, payload, idempotency_key, status, created_at)
         VALUES (?, 'dev-1', ?, 'user.upserted', 'user', 'u-1', ?, ?, ?, '2026-12-01T08:00:00.000Z')`,
      ).run(`event-staff-${seq}`, seq, JSON.stringify({ ...staff, device_id: null, pin_hash: 'scrypt$old', password_hash: null, mfa_enabled: 0, failed_attempts: 2, locked_until: null }), `key-staff-${seq}`, status);
    }
    old.close();

    const payload = (db: DatabaseSync, id: string) =>
      JSON.parse((db.prepare('SELECT payload FROM outbox WHERE aggregate_id = ?').get(id) as { payload: string }).payload);
    const complete = {
      ...said('p-waits'), method: 'card', amount: 500, idempotencyKey: 'key-p-waits', createdAt: '2026-12-01T09:00:00.000Z',
    };
    const tables = (db: DatabaseSync) =>
      db.prepare("SELECT name, sql FROM sqlite_master WHERE name IN ('sync_rows', 'sync_state') ORDER BY name").all();
    for (const time of ['the first time', 'opened again']) {
      const db = openDb(file);
      try {
        expect(payload(db, 'p-waits'), time).toEqual(complete);
        expect(payload(db, 'p-sent'), time).toEqual(said('p-sent'));
        const people = db.prepare("SELECT payload FROM outbox WHERE event_type = 'user.upserted' ORDER BY seq").all() as Array<{ payload: string }>;
        expect(people.map((row) => JSON.parse(row.payload)), time).toEqual([staff, staff].map((person) => ({ ...person, device_id: null })));
        expect(tables(db), time).toHaveLength(2);
        expect(tables(db), time).toEqual(tables(openDb(':memory:')));
        expect(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = '0010'").get(), time).toEqual({ n: 1 });
      } finally {
        db.close();
      }
    }
  });
});

describe('migration 0011: a login ends for good when somebody is turned off', () => {
  it('an older till gets the table once, and keeps what is in it', () => {
    mkdirSync(DIR, { recursive: true });
    const file = resolve(DIR, `before-logins-${process.pid}-${Date.now()}.db`);
    const open = (use: (db: DatabaseSync) => void) => {
      const db = openDb(file);
      try {
        use(db);
      } finally {
        db.close();
      }
    };
    try {
      open((old) => {
        old.exec("DROP TABLE IF EXISTS staff_turned_off; DELETE FROM schema_migrations WHERE version = '0011'");
        old.exec(`INSERT INTO users (user_id, full_name, role, created_at, updated_at)
                  VALUES ('u-1', 'Old Cashier', 'cashier', '2026-12-01T08:00:00.000Z', '2026-12-01T08:00:00.000Z')`);
      });
      open((db) => db.exec("INSERT INTO staff_turned_off (user_id, times) VALUES ('u-1', 2)"));
      open((db) => {
        expect(db.prepare('SELECT * FROM staff_turned_off').all()).toEqual([{ user_id: 'u-1', times: 2 }]);
        expect(db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE version = '0011'").get()).toEqual({ n: 1 });
      });
    } finally {
      for (const suffix of ['', '-wal', '-shm']) rmSync(file + suffix, { force: true });
    }
  });
});
