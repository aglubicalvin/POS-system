import { all, get, run, transaction, type Db, type SqlValue } from '../db/db.ts';
import { eventIdempotencyKey, newUuid } from './ids.ts';
import { dropOlder, enqueue, type EventType } from './outbox.ts';

/**
 * Products, staff and payments are sent as they stand, not as a story of changes.
 *
 * `sync_rows` keeps what was last queued of each row, and a row that differs from it is
 * queued again. The code that changes a row asks for that row at once, in the same
 * transaction. Before each sync all rows are compared, which finds whatever was changed in
 * another way: on the products screen, by an import, or before there was a sync.
 */
export type RowKind = 'product' | 'user' | 'payment';

/** One row by its ID, or the rows of the table numbered from after `after` up to `upTo`. */
type Which = string | { after: number; upTo: number };

/** Rows compared in one go: with all of them new, a sale waits for about a tenth of a second. */
const AT_ONCE = 100;

/** All that is queued and sent of a member of staff: never a PIN or password, not even its hash. */
export const STAFF_FIELDS = ['user_id', 'full_name', 'role', 'is_active', 'created_at', 'updated_at'];

type Row = Record<string, SqlValue>;

interface KindOfRow {
  eventType: EventType;
  table: string;
  id: string;
  /** A record has the whole row, so only the newest one is worth sending. */
  newestOnly: boolean;
  /** A change in one of these is worth sending. The price of a product is the third. */
  columns: string[];
  /** The till that the record is sent for; null = the one the caller names. */
  device: string;
  payload(row: Row, priceAfter: string | null): Record<string, unknown>;
}

const KINDS: Record<RowKind, KindOfRow> = {
  product: {
    eventType: 'product.upserted',
    table: 'products',
    id: 'product_id',
    newestOnly: true,
    columns: ['sku', 'name', 'unit_price', 'cost_price', 'tax_rate_bp', 'low_stock_threshold', 'is_active'],
    device: 'NULL',
    // The office can change prices too, and its change counts until the till has it. So a
    // record names the last one that the till took over.
    payload: (row, priceAfter) => ({ ...row, price_after: priceAfter }),
  },
  user: {
    eventType: 'user.upserted',
    table: 'users',
    id: 'user_id',
    newestOnly: true,
    columns: ['full_name', 'role', 'is_active'],
    device: 'NULL',
    payload: (row) => ({ ...Object.fromEntries(STAFF_FIELDS.map((field) => [field, row[field]])), device_id: null }),
  },
  payment: {
    eventType: 'payment.updated',
    table: 'payments',
    id: 'payment_id',
    newestOnly: false, // Supabase knows that confirmed never goes back to pending
    columns: ['status', 'provider_ref', 'failure_reason'],
    device: '(SELECT s.device_id FROM sales s WHERE s.sale_id = x.sale_id)',
    payload: (row) => ({
      paymentId: row.payment_id,
      saleId: row.sale_id,
      status: row.status,
      providerRef: row.provider_ref,
      method: row.method,
      amount: row.amount,
      provider: row.provider,
      idempotencyKey: row.idempotency_key,
      failureReason: row.failure_reason,
      createdAt: row.created_at,
    }),
  },
};

/** Queue those of these rows that are not as they were last queued. */
export function queueRows(db: Db, kind: RowKind, deviceId: string, which: Which): void {
  const { eventType, table, id: idColumn, newestOnly, columns, device, payload } = KINDS[kind];
  const state = `json_array(${columns.map((column) => `x.${column}`).join(', ')})`;
  const [where, values] = typeof which === 'string' ? [`x.${idColumn} = ?`, [which]] : ['x.rowid > ? AND x.rowid <= ?', [which.after, which.upTo]];
  transaction(db, () => {
    const changed = all<{ row_state: string; sent_state: string | null; price_after: string | null; row_device: string | null }>(
      db,
      `SELECT ${state} AS row_state, r.state AS sent_state, r.price_after, ${device} AS row_device, x.*
         FROM ${table} x LEFT JOIN sync_rows r ON r.kind = ? AND r.id = x.${idColumn}
        WHERE r.state IS NOT ${state} AND ${where}
        ORDER BY x.rowid`,
      kind,
      ...values,
    );
    for (const { row_state, sent_state, price_after, row_device, ...columnsOfRow } of changed) {
      const row = columnsOfRow as Row;
      const rowId = String(row[idColumn]);
      const from = row_device ?? deviceId;
      if (newestOnly && sent_state !== null) dropOlder(db, eventType, rowId);
      enqueue(db, {
        deviceId: from,
        eventType,
        aggregateType: kind,
        aggregateId: rowId,
        payload: payload(row, price_after),
        // Each change is a record of its own, not a repeat of the one before it.
        idempotencyKey: `${eventIdempotencyKey(from, eventType, rowId)}:${newUuid()}`,
      });
      run(
        db,
        'INSERT INTO sync_rows (kind, id, state) VALUES (?, ?, ?) ON CONFLICT (kind, id) DO UPDATE SET state = excluded.state',
        kind,
        rowId,
        row_state,
      );
    }
  });
}

/**
 * Before a sync: queue whatever is not as it was last queued. The first time that can be
 * years of payments, so the tills get their turn after every few rows.
 */
export async function queueChangedRows(db: Db, deviceId: string, stop: AbortSignal): Promise<void> {
  for (const kind of ['user', 'product', 'payment'] as const) {
    const { last } = get<{ last: number }>(db, `SELECT COALESCE(MAX(rowid), 0) AS last FROM ${KINDS[kind].table}`)!;
    for (let after = 0; after < last; after += AT_ONCE) {
      queueRows(db, kind, deviceId, { after, upTo: after + AT_ONCE });
      await new Promise((next) => setImmediate(next));
      stop.throwIfAborted();
    }
  }
}
