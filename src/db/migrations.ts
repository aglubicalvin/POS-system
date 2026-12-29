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
  {
    // Receipts and refunds at the till. Device-only (not in the schema shared
    // with the server):
    //  - sale_tenders: cash handed over and change given back;
    //  - receipt_prints: every print, so the first is the original and every
    //    later one is marked COPY;
    //  - refund_details / refund_lines: why a refund was made, who approved it,
    //    and how many of each ORIGINAL line it gave back, so the same items can
    //    never be refunded twice.
    version: '0007',
    name: 'receipts_and_refunds',
    needed: (db) => tableSql(db, 'sale_tenders') === '',
    up: (db) => {
      db.exec(`CREATE TABLE sale_tenders (
                 sale_id      TEXT PRIMARY KEY REFERENCES sales(sale_id),
                 tendered     INTEGER NOT NULL CHECK (tendered > 0),
                 change_given INTEGER NOT NULL CHECK (change_given >= 0)
               )`);
      db.exec(`CREATE TABLE receipt_prints (
                 print_id   TEXT PRIMARY KEY,
                 sale_id    TEXT NOT NULL REFERENCES sales(sale_id),
                 device_id  TEXT NOT NULL,
                 user_id    TEXT NOT NULL REFERENCES users(user_id),
                 copy       INTEGER NOT NULL CHECK (copy IN (0, 1)),
                 printed_at TEXT NOT NULL
               )`);
      db.exec('CREATE INDEX ix_receipt_prints_sale ON receipt_prints (sale_id)');
      db.exec(`CREATE TABLE refund_details (
                 refund_sale_id   TEXT PRIMARY KEY REFERENCES sales(sale_id),
                 original_sale_id TEXT NOT NULL REFERENCES sales(sale_id),
                 reason           TEXT NOT NULL,
                 requested_by     TEXT NOT NULL REFERENCES users(user_id),
                 approved_by      TEXT NOT NULL REFERENCES users(user_id)
               )`);
      db.exec('CREATE INDEX ix_refund_details_original ON refund_details (original_sale_id)');
      db.exec(`CREATE TABLE refund_lines (
                 refund_sale_id   TEXT NOT NULL REFERENCES sales(sale_id),
                 original_item_id TEXT NOT NULL REFERENCES sale_items(item_id),
                 quantity         INTEGER NOT NULL CHECK (quantity > 0),
                 PRIMARY KEY (refund_sale_id, original_item_id)
               )`);
      db.exec('CREATE INDEX ix_refund_lines_item ON refund_lines (original_item_id)');
    },
  },
  {
    // The cash-up count by note and coin, and the cashier's (or approving
    // manager's) note. Device-only.
    version: '0008',
    name: 'cash_counts',
    needed: (db) => tableSql(db, 'cash_counts') === '',
    up: (db) => {
      db.exec(`CREATE TABLE cash_counts (
                 shift_id      TEXT PRIMARY KEY REFERENCES shifts(shift_id),
                 denominations TEXT,
                 note          TEXT,
                 counted_by    TEXT NOT NULL REFERENCES users(user_id),
                 counted_at    TEXT NOT NULL
               )`);
    },
  },
  {
    // Getting the shop's data in. Device-only:
    //  - product_details: barcode and whether the product is serial-tracked
    //    (the shared products table has neither yet);
    //  - imports: one row per imported file, by content hash, so the same file
    //    cannot be imported twice.
    version: '0009',
    name: 'product_details_and_imports',
    needed: (db) => tableSql(db, 'imports') === '',
    up: (db) => {
      db.exec(`CREATE TABLE product_details (
                 product_id     TEXT PRIMARY KEY REFERENCES products(product_id),
                 barcode        TEXT UNIQUE,
                 serial_tracked INTEGER NOT NULL DEFAULT 0 CHECK (serial_tracked IN (0, 1))
               )`);
      db.exec(`CREATE TABLE imports (
                 import_id    TEXT PRIMARY KEY,
                 kind         TEXT NOT NULL CHECK (kind IN ('products', 'opening-stock')),
                 content_hash TEXT NOT NULL,
                 file_name    TEXT NOT NULL,
                 row_count    INTEGER NOT NULL CHECK (row_count > 0),
                 imported_by  TEXT NOT NULL REFERENCES users(user_id),
                 imported_at  TEXT NOT NULL,
                 UNIQUE (kind, content_hash)
               )`);
    },
  },
  {
    // Sending everything to Supabase. Device-only:
    //  - sync_rows: each product, member of staff and payment as it was last queued, so
    //    that a change is found however it was made (src/domain/outbox-rows.ts). Of a product
    //    also price_after: the last price change of the office that the till took over;
    //  - sync_state: when the till last sent and fetched.
    // Payments that wait to be sent get the fields that were missing in their record, and
    // the hashes of PINs and passwords go out of the records of the staff.
    version: '0010',
    name: 'sync_rows_and_state',
    needed: (db) => tableSql(db, 'sync_rows') === '',
    up: (db) => {
      db.exec(`CREATE TABLE sync_rows (
                 kind        TEXT NOT NULL CHECK (kind IN ('product', 'user', 'payment')),
                 id          TEXT NOT NULL,
                 state       TEXT NOT NULL,
                 price_after TEXT,
                 PRIMARY KEY (kind, id)
               ) WITHOUT ROWID`);
      db.exec(`CREATE TABLE sync_state (
                 key   TEXT PRIMARY KEY,
                 value TEXT NOT NULL
               ) WITHOUT ROWID`);
      db.exec(`UPDATE outbox SET payload = (
                 SELECT json_patch(outbox.payload, json_object(
                          'method', p.method, 'amount', p.amount, 'provider', p.provider,
                          'idempotencyKey', p.idempotency_key, 'createdAt', p.created_at))
                   FROM payments p WHERE p.payment_id = outbox.aggregate_id)
                WHERE event_type = 'payment.updated' AND status <> 'acked'
                  AND EXISTS (SELECT 1 FROM payments p WHERE p.payment_id = outbox.aggregate_id)`);
      const kept = ['user_id', 'device_id', 'full_name', 'role', 'is_active', 'created_at', 'updated_at'];
      db.exec(`UPDATE outbox SET payload = json_object(${kept.map((field) => `'${field}', json_extract(payload, '$.${field}')`).join(', ')})
                WHERE event_type = 'user.upserted'`);
    },
  },
  {
    // How often an admin has turned each person off. A login remembers the number, so it
    // stays over when the person is turned on again, on every server process. Device-only.
    version: '0011',
    name: 'staff_turned_off',
    needed: (db) => tableSql(db, 'staff_turned_off') === '',
    up: (db) => {
      db.exec(`CREATE TABLE staff_turned_off (
                 user_id TEXT PRIMARY KEY REFERENCES users(user_id),
                 times   INTEGER NOT NULL CHECK (times > 0)
               ) WITHOUT ROWID`);
    },
  },
  {
    // The customers that can be put on a sale, with the short number this till server gave
    // each one. `sealed` holds name, telephone and staff number, locked with the shop key.
    // `removed_at`: a manager took them out of the sync, so the office never gets them.
    // Device-only (src/domain/shop-customers.ts).
    version: '0012',
    name: 'shop_customers',
    needed: (db) => tableSql(db, 'shop_customers') === '',
    up: (db) => {
      db.exec(`CREATE TABLE shop_customers (
                 customer_id TEXT PRIMARY KEY,
                 number      INTEGER NOT NULL UNIQUE CHECK (number > 0),
                 sealed      TEXT NOT NULL,
                 created_at  TEXT NOT NULL,
                 removed_at  TEXT
               ) WITHOUT ROWID`);
      // A customer's sales are looked up by this.
      db.exec('CREATE INDEX idx_sales_customer ON sales(customer_ref) WHERE customer_ref IS NOT NULL');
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
