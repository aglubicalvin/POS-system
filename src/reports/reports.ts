import { all, get, type Db } from '../db/db.ts';

/**
 * Reporting reads straight from the ledger. Sales totals and stock levels are
 * derived, never stored as mutable counters, so a report cannot drift from the
 * transactions that produced it.
 */

export interface DailySalesRow {
  day: string;
  salesCount: number;
  grossTotal: number;
  discountTotal: number;
  taxTotal: number;
  netTotal: number;
}

/** Sales per day. Refunds and voids reduce the net; they never delete a sale. */
export function dailySales(db: Db, fromDay: string, toDay: string, deviceId?: string): DailySalesRow[] {
  const deviceClause = deviceId ? 'AND device_id = ?' : '';
  const params: string[] = [fromDay, toDay];
  if (deviceId) params.push(deviceId);

  const rows = all<{ day: string; kind: string; n: number; total: number; discount: number; tax: number }>(
    db,
    `SELECT substr(created_at, 1, 10) AS day, kind, COUNT(*) AS n,
            SUM(total) AS total, SUM(discount_total) AS discount, SUM(tax_total) AS tax
       FROM sales
      WHERE substr(created_at, 1, 10) BETWEEN ? AND ? ${deviceClause}
      GROUP BY day, kind
      ORDER BY day`,
    ...params,
  );

  const byDay = new Map<string, DailySalesRow>();
  for (const row of rows) {
    const entry =
      byDay.get(row.day) ?? { day: row.day, salesCount: 0, grossTotal: 0, discountTotal: 0, taxTotal: 0, netTotal: 0 };
    const sign = row.kind === 'sale' ? 1 : -1;
    if (row.kind === 'sale') entry.salesCount += row.n;
    entry.grossTotal += sign * row.total;
    entry.discountTotal += sign * row.discount;
    entry.taxTotal += sign * row.tax;
    byDay.set(row.day, entry);
  }
  for (const entry of byDay.values()) entry.netTotal = entry.grossTotal;
  return [...byDay.values()];
}

export interface StockLevelRow {
  productId: string;
  sku: string;
  name: string;
  onHand: number;
  threshold: number;
  low: boolean;
}

export function stockLevels(db: Db): StockLevelRow[] {
  const rows = all<{ product_id: string; sku: string; name: string; quantity: number; low_stock_threshold: number }>(
    db,
    `SELECT p.product_id, p.sku, p.name,
            COALESCE(s.quantity, 0) AS quantity,
            p.low_stock_threshold
       FROM products p
       LEFT JOIN stock_on_hand s ON s.product_id = p.product_id
      WHERE p.is_active = 1
      ORDER BY p.name`,
  );
  return rows.map((row) => ({
    productId: row.product_id,
    sku: row.sku,
    name: row.name,
    onHand: row.quantity,
    threshold: row.low_stock_threshold,
    low: row.quantity <= row.low_stock_threshold,
  }));
}

export function lowStockAlerts(db: Db): StockLevelRow[] {
  return stockLevels(db).filter((row) => row.low);
}

export interface ReceivedVsSoldRow {
  productId: string;
  sku: string;
  name: string;
  received: number;
  sold: number;
  /** What came back with refunds and voided sales. */
  returned: number;
  adjusted: number;
  /** What is there now, whatever days the report is for. */
  onHand: number;
  /** Whether everything that ever moved adds up to what is there now. */
  balances: boolean;
}

/**
 * Reconcile what came in against what went out, using stock_movements as the
 * source of truth, for the days from `fromDay` to `toDay` (both count) or for
 * all of them. `balances` is the shrink/theft check: for every product the
 * inflows must equal the outflows plus what is left on the shelf. It always looks
 * at every movement, because what is there now came from all of them.
 */
export function receivedVsSold(db: Db, fromDay?: string, toDay?: string): ReceivedVsSoldRow[] {
  const rows = all<{
    product_id: string;
    sku: string;
    name: string;
    received: number;
    sold: number;
    returned: number;
    adjusted: number;
    moved: number;
  }>(
    db,
    `SELECT p.product_id, p.sku, p.name,
            COALESCE(SUM(m.quantity_delta) FILTER (WHERE m.in_days AND m.reason_code = 'goods_received'), 0) AS received,
            COALESCE(-SUM(m.quantity_delta) FILTER (WHERE m.in_days AND m.reason_code = 'sale'), 0) AS sold,
            COALESCE(SUM(m.quantity_delta) FILTER (WHERE m.in_days AND m.reason_code IN ('refund', 'void')), 0) AS returned,
            COALESCE(SUM(m.quantity_delta) FILTER (WHERE m.in_days AND m.reason_code NOT IN ('goods_received', 'sale', 'refund', 'void')), 0) AS adjusted,
            COALESCE(SUM(m.quantity_delta), 0) AS moved
       FROM products p
       LEFT JOIN (SELECT product_id, quantity_delta, reason_code,
                         substr(occurred_at, 1, 10) BETWEEN ? AND ? AS in_days
                    FROM stock_movements) m ON m.product_id = p.product_id
      GROUP BY p.product_id, p.sku, p.name
      ORDER BY p.name`,
    fromDay || '0000-01-01',
    toDay || '9999-12-31',
  );

  return rows.map((row) => {
    const onHand = get<{ quantity: number }>(db, 'SELECT quantity FROM stock_on_hand WHERE product_id = ?', row.product_id)
      ?.quantity ?? 0;
    return {
      productId: row.product_id,
      sku: row.sku,
      name: row.name,
      received: row.received,
      sold: row.sold,
      returned: row.returned,
      adjusted: row.adjusted,
      onHand,
      balances: row.moved === onHand,
    };
  });
}

export interface DiscrepancyRow {
  saleId: string;
  receiptNumber: string;
  deviceId: string;
  clientTotal: number;
  serverTotal: number | null;
}

/** Sales the server priced differently from the device, for finance review. */
export function priceDiscrepancies(db: Db): DiscrepancyRow[] {
  return all<{ sale_id: string; receipt_number: string; device_id: string; total: number; server_total: number | null }>(
    db,
    `SELECT sale_id, receipt_number, device_id, total, server_total
       FROM sales WHERE price_discrepancy = 1 OR sync_state = 'disputed'
      ORDER BY created_at DESC`,
  ).map((row) => ({
    saleId: row.sale_id,
    receiptNumber: row.receipt_number,
    deviceId: row.device_id,
    clientTotal: row.total,
    serverTotal: row.server_total,
  }));
}

/** Movements that pushed stock negative and need a human to confirm. */
export function stockReviewQueue(db: Db): Array<{ movementId: string; productId: string; delta: number; reason: string; occurredAt: string }> {
  return all<{ movement_id: string; product_id: string; quantity_delta: number; reason_code: string; occurred_at: string }>(
    db,
    `SELECT movement_id, product_id, quantity_delta, reason_code, occurred_at
       FROM stock_movements WHERE requires_review = 1 ORDER BY occurred_at DESC`,
  ).map((row) => ({
    movementId: row.movement_id,
    productId: row.product_id,
    delta: row.quantity_delta,
    reason: row.reason_code,
    occurredAt: row.occurred_at,
  }));
}
