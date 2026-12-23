import { all, run, transaction, type Db, type SqlValue } from '../db/db.ts';
import { eventIdempotencyKey, newUuid } from './ids.ts';
import { enqueue, type EventType } from './outbox.ts';

/**
 * Products, staff and payments are sent as they stand, not as a story of changes.
 *
 * `sync_rows` keeps what was last queued of each row, and a row that differs from it is
 * queued again. The code that changes a row asks for that row at once, in the same
 * transaction. Before each sync all rows are compared, which finds whatever was changed in
 * another way: on the products screen, by an import, or before there was a sync.
 */
export type RowKind = 'product' | 'user' | 'payment';

type Row = Record<string, SqlValue>;

interface KindOfRow {
  eventType: EventType;
  table: string;
  id: string;
  /** A change in one of these is worth sending. The price of a product is the third. */
  columns: string[];
  /** The till that the record is sent for; null = the one the caller names. */
  device: string;
  payload(row: Row, priceSetAt: string | null): Record<string, unknown>;
}

const KINDS: Record<RowKind, KindOfRow> = {
  product: {
    eventType: 'product.upserted',
    table: 'products',
    id: 'product_id',
    columns: ['sku', 'name', 'unit_price', 'cost_price', 'tax_rate_bp', 'low_stock_threshold', 'is_active'],
    device: 'NULL',
    // The office can change prices too, and there the later change counts. So a new name
    // on the till must not make an old price look new.
    payload: (row, priceSetAt) => ({ ...row, price_set_at: priceSetAt }),
  },
  user: {
    eventType: 'user.upserted',
    table: 'users',
    id: 'user_id',
    columns: ['full_name', 'role', 'is_active'],
    device: 'NULL',
    payload: (row) => ({ ...row, device_id: null }),
  },
  payment: {
    eventType: 'payment.updated',
    table: 'payments',
    id: 'payment_id',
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

/**
 * Queue the rows of this kind that are not as they were last queued; only the row `id`
 * when it is given. Returns how many were queued.
 */
export function queueRows(db: Db, kind: RowKind, deviceId: string, id?: string): number {
  const { eventType, table, id: idColumn, columns, device, payload } = KINDS[kind];
  const state = `json_array(${columns.map((column) => `x.${column}`).join(', ')})`;
  return transaction(db, () => {
    const changed = all<{ row_state: string; sent_state: string | null; sent_price_at: string | null; row_device: string | null }>(
      db,
      `SELECT ${state} AS row_state, r.state AS sent_state, r.price_set_at AS sent_price_at, ${device} AS row_device, x.*
         FROM ${table} x LEFT JOIN sync_rows r ON r.kind = ? AND r.id = x.${idColumn}
        WHERE r.state IS NOT ${state} ${id === undefined ? '' : `AND x.${idColumn} = ?`}
        ORDER BY x.rowid`,
      kind,
      ...(id === undefined ? [] : [id]),
    );
    for (const { row_state, sent_state, sent_price_at, row_device, ...columnsOfRow } of changed) {
      const row = columnsOfRow as Row;
      const rowId = String(row[idColumn]);
      const from = row_device ?? deviceId;
      const priceSetAt = kind === 'product' ? priceTime(row, sent_state, sent_price_at) : null;
      enqueue(db, {
        deviceId: from,
        eventType,
        aggregateType: kind,
        aggregateId: rowId,
        payload: payload(row, priceSetAt),
        // Each change is a record of its own, not a repeat of the one before it.
        idempotencyKey: `${eventIdempotencyKey(from, eventType, rowId)}:${newUuid()}`,
      });
      run(
        db,
        `INSERT INTO sync_rows (kind, id, state, price_set_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (kind, id) DO UPDATE SET state = excluded.state, price_set_at = excluded.price_set_at`,
        kind,
        rowId,
        row_state,
        priceSetAt,
      );
    }
    return changed.length;
  });
}

/** When the price of a product was last changed: now, unless it is still the one queued before. */
function priceTime(row: Row, sentState: string | null, sentAt: string | null): string {
  const sentPrice = sentState === null ? undefined : (JSON.parse(sentState) as SqlValue[])[2];
  return sentPrice === row.unit_price && sentAt !== null ? sentAt : String(row.updated_at);
}

/** Before a sync: queue whatever is not as it was last queued. */
export function queueChangedRows(db: Db, deviceId: string): number {
  return (['user', 'product', 'payment'] as const).reduce((queued, kind) => queued + queueRows(db, kind, deviceId), 0);
}
