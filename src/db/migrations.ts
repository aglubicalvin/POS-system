import type { DatabaseSync } from 'node:sqlite';
import { SCHEMA_SQLITE } from './schema.ts';

/**
 * Forward-only migrations for till databases that already exist on disk.
 *
 * A new database gets the current schema straight from SCHEMA_SQLITE; these
 * steps bring an OLDER file up to the same shape, and every step is recorded in
 * schema_migrations (also on a fresh database, where it has nothing to do).
 */
interface Migration {
  version: string;
  name: string;
  /** True when this database still has the old shape. */
  needed(db: DatabaseSync): boolean;
  up(db: DatabaseSync): void;
}

function hasColumn(db: DatabaseSync, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column);
}

function tableSql(db: DatabaseSync, table: string): string {
  const row = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table) as
    | { sql: string }
    | undefined;
  return row?.sql ?? '';
}

export const MIGRATIONS: readonly Migration[] = [
  {
    // payments.method gains 'bank_transfer'. SQLite cannot alter a CHECK, so the
    // table is rebuilt: rename the old one, create the current definition from
    // SCHEMA_SQLITE (which also recreates its indexes), copy every row across.
    version: '0001',
    name: 'payments_bank_transfer',
    needed: (db) => !tableSql(db, 'payments').includes("'bank_transfer'"),
    up: (db) => {
      db.exec('ALTER TABLE payments RENAME TO payments_before_0001');
      db.exec('DROP INDEX IF EXISTS idx_payments_sale');
      db.exec('DROP INDEX IF EXISTS idx_payments_status');
      db.exec(SCHEMA_SQLITE);
      db.exec(`INSERT INTO payments
                 (payment_id, sale_id, method, amount, status, idempotency_key, provider,
                  provider_ref, failure_reason, reconciled_at, created_at, updated_at)
               SELECT payment_id, sale_id, method, amount, status, idempotency_key, provider,
                      provider_ref, failure_reason, reconciled_at, created_at, updated_at
               FROM payments_before_0001`);
      db.exec('DROP TABLE payments_before_0001');
    },
  },
  {
    // Till-only settings (the cashier discount limit). Device-local: the table
    // is not in SCHEMA_SQLITE, which mirrors the server's schema.
    version: '0002',
    name: 'till_settings',
    needed: (db) => tableSql(db, 'till_settings') === '',
    up: (db) => {
      db.exec(`CREATE TABLE till_settings (
                 key        TEXT PRIMARY KEY,
                 value      INTEGER NOT NULL,
                 updated_by TEXT REFERENCES users(user_id),
                 updated_at TEXT NOT NULL
               )`);
    },
  },
  {
    // A card, bank or MoMo reference proves one payment: unique per method and
    // provider, ignoring case and surrounding spaces. COALESCE because SQLite
    // treats NULL providers (card, bank) as all different in a unique index.
    // Existing duplicates are never dropped: the upgrade stops and names them.
    version: '0003',
    name: 'payment_reference_unique',
    needed: (db) => !db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'ux_payments_reference'").get(),
    up: (db) => {
      const duplicates = db
        .prepare(
          `SELECT method, COALESCE(provider, '') AS provider, UPPER(TRIM(provider_ref)) AS reference, COUNT(*) AS n
             FROM payments WHERE provider_ref IS NOT NULL
            GROUP BY 1, 2, 3 HAVING COUNT(*) > 1 ORDER BY 1, 2, 3`,
        )
        .all() as Array<{ method: string; provider: string; reference: string; n: number }>;
      if (duplicates.length > 0) {
        const list = duplicates.map((d) => `${d.method}${d.provider ? ` (${d.provider})` : ''} ${d.reference} x${d.n}`).join('; ');
        throw new Error(
          `migration 0003 stopped: ${duplicates.length} duplicate payment reference(s) must be resolved by hand before this till can upgrade (nothing was changed): ${list}`,
        );
      }
      db.exec(`CREATE UNIQUE INDEX ux_payments_reference
                 ON payments (method, COALESCE(provider, ''), UPPER(TRIM(provider_ref)))
               WHERE provider_ref IS NOT NULL`);
    },
  },
  {
    // Checkout idempotency: a retried request returns the sale it already made.
    version: '0004',
    name: 'checkout_requests',
    needed: (db) => tableSql(db, 'checkout_requests') === '',
    up: (db) => {
      db.exec(`CREATE TABLE checkout_requests (
                 checkout_key  TEXT PRIMARY KEY,
                 request_hash  TEXT NOT NULL,
                 sale_id       TEXT NOT NULL REFERENCES sales(sale_id),
                 response_json TEXT NOT NULL,
                 created_at    TEXT NOT NULL
               )`);
    },
  },
  {
    // A till PC on the shop network proves which device it is with a long-lived
    // secret, given once when an admin pairs it. Only the SHA-256 is stored.
    // Device-only: never synced.
    version: '0005',
    name: 'device_pairings',
    needed: (db) => tableSql(db, 'device_pairings') === '',
    up: (db) => {
      db.exec(`CREATE TABLE device_pairings (
                 secret_hash TEXT PRIMARY KEY,
                 device_id   TEXT NOT NULL REFERENCES devices(device_id),
                 paired_by   TEXT NOT NULL REFERENCES users(user_id),
                 paired_at   TEXT NOT NULL,
                 revoked_at  TEXT
               )`);
      db.exec('CREATE INDEX ix_device_pairings_device ON device_pairings (device_id)');
    },
  },
  {
    // A checkout key belongs to the till and cashier that made the sale: a
    // retry from anywhere else must never be answered with that sale. Rows
    // made before this step have no owner and are never replayed.
    version: '0006',
    name: 'checkout_requests_owner',
    needed: (db) => !hasColumn(db, 'checkout_requests', 'device_id'),
    up: (db) => {
      db.exec('ALTER TABLE checkout_requests ADD COLUMN device_id TEXT');
      db.exec('ALTER TABLE checkout_requests ADD COLUMN cashier_id TEXT');
    },
  },
];

/**
 * Apply every unrecorded migration, each in its own transaction. Foreign keys
 * are switched off around a table rebuild (SQLite ignores that pragma inside a
 * transaction) and checked before the step commits.
 */
export function applyMigrations(db: DatabaseSync): void {
  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as Array<{ version: string }>).map((r) => r.version),
  );
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.version)) continue;
    const rebuild = migration.needed(db);
    if (rebuild) db.exec('PRAGMA foreign_keys = OFF');
    try {
      db.exec('BEGIN IMMEDIATE');
      try {
        if (rebuild) {
          migration.up(db);
          const violations = db.prepare('PRAGMA foreign_key_check').all();
          if (violations.length > 0) {
            throw new Error(`migration ${migration.version} left ${violations.length} foreign-key violation(s)`);
          }
        }
        db.prepare("INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, datetime('now'))").run(
          migration.version,
          migration.name,
        );
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    } finally {
      if (rebuild) db.exec('PRAGMA foreign_keys = ON');
    }
  }
}
