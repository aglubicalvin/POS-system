import { get, type Db } from '../db/db.ts';
import { listSaleItems } from '../domain/checkout.ts';
import { DomainError } from '../domain/errors.ts';
import { can, PermissionError, type Role } from '../domain/permissions.ts';
import { refundableMoney, remainingRefundLines } from '../domain/sales.ts';
import { paymentLabel } from '../print/print-service.ts';

/**
 * Lists of the shop's sales: the sales report with its totals, and the sales history page
 * by page. Both read a sale's money in one place, `salesRows`, so they can't differ.
 */

export class SalesQueryError extends DomainError {
  override name = 'SalesQueryError';
}

/** What to list. Dates are whole days on the shop's clock (UTC, which is Ghana time). */
interface SalesFilter {
  from?: string | undefined;
  to?: string | undefined;
  cashierId?: string | undefined;
  /** Only sales: without refunds and voids, which have rows of their own. */
  salesOnly?: boolean;
  /** A receipt number, or the end of one. */
  receipt?: string | undefined;
  /** Sales paid this way, wholly or in part. */
  method?: string | undefined;
}

type Params = Array<string | number>;

function where(filter: SalesFilter): { sql: string; params: Params } {
  const conditions: string[] = [];
  const params: Params = [];
  const add = (condition: string, ...values: Params) => {
    conditions.push(condition);
    params.push(...values);
  };
  if (filter.from) add('s.created_at >= ?', `${filter.from}T00:00:00.000Z`);
  // `to` includes the whole day: everything before the next midnight.
  if (filter.to) add('s.created_at < ?', new Date(Date.parse(`${filter.to}T00:00:00Z`) + 86_400_000).toISOString());
  if (filter.cashierId) add('s.cashier_id = ?', filter.cashierId);
  if (filter.salesOnly) add("s.kind = 'sale'");
  if (filter.receipt) add("s.receipt_number LIKE ? ESCAPE '\\'", `%${filter.receipt.replace(/[\\%_]/g, (c) => `\\${c}`)}`);
  if (filter.method) add('EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.sale_id AND p.method = ?)', filter.method);
  return { sql: conditions.length ? conditions.join(' AND ') : '1', params };
}

/**
 * The rows that match, newest first, each with its money: received, still unconfirmed and
 * not received are never mixed. `page`: this many, after that sale.
 */
function salesRows(db: Db, filter: SalesFilter, page?: { after: string | null; limit: number }) {
  const { sql, params } = where(filter);
  const after = page?.after ? ' AND (s.created_at, s.rowid) < (SELECT created_at, rowid FROM sales WHERE sale_id = ?)' : '';
  const sales = db
    .prepare(
      `SELECT s.sale_id, s.receipt_number, s.cashier_id, s.currency, s.subtotal, s.discount_total, s.tax_total,
              s.total, s.created_at, s.status, s.kind, o.receipt_number AS refund_of, u.full_name AS cashier_name, d.name AS till_name,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.sale_id = s.sale_id AND p.status = 'confirmed' AND p.method = 'cash') AS received_cash,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.sale_id = s.sale_id AND p.status = 'confirmed') AS received,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.sale_id = s.sale_id AND p.status = 'pending') AS unconfirmed,
              (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.sale_id = s.sale_id AND p.status = 'failed') AS not_received
         FROM (SELECT s.*, s.rowid AS n FROM sales s WHERE ${sql}${after} ORDER BY s.created_at DESC, s.rowid DESC LIMIT ?) s
         LEFT JOIN users u ON s.cashier_id = u.user_id
         LEFT JOIN devices d ON d.device_id = s.device_id
         LEFT JOIN sales o ON o.sale_id = s.original_sale_id
        ORDER BY s.created_at DESC, s.n DESC`,
    )
    .all(...params, ...(page?.after ? [page.after] : []), page?.limit ?? -1) as Array<Record<string, any>>;
  return sales
    .map((s) => ({
      kind: (s.kind === 'sale' ? 'sale' : 'refund') as 'sale' | 'refund',
      ...(s.refund_of ? { refundOf: s.refund_of as string } : {}),
      receivedCash: s.received_cash as number,
      saleId: s.sale_id as string,
      receiptNumber: s.receipt_number as string,
      date: s.created_at as string,
      cashierId: s.cashier_id as string,
      cashierName: (s.cashier_name || 'Unknown') as string,
      tillName: (s.till_name ?? 'Unknown') as string,
      currency: s.currency as string,
      subtotal: s.subtotal as number,
      discountTotal: s.discount_total as number,
      taxTotal: s.tax_total as number,
      total: s.total as number,
      status: s.status as string,
      // Money actually received vs MoMo still waiting to be confirmed: never mixed.
      received: s.received as number,
      unconfirmed: s.unconfirmed as number,
      // Still owed by the customer: MoMo marked "not received" (never paid).
      outstanding: Math.max(0, s.total - s.received - s.unconfirmed),
      notReceived: s.not_received as number,
    }))
    .map((row) =>
      row.kind === 'refund'
        ? // A refund is money going OUT: never counted as a sale or as money received.
          { ...row, outstanding: 0, unconfirmed: 0, paymentState: 'refund' }
        : { ...row, paymentState: row.outstanding > 0 ? 'outstanding' : row.unconfirmed > 0 ? 'unconfirmed' : 'paid' },
    );
}

function dayOf(query: URLSearchParams, name: 'from' | 'to'): string | undefined {
  const value = query.get(name);
  if (!value) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw new SalesQueryError(`${name} must be a date like 2027-01-31`);
  }
  return value;
}

/** The sales report: every sale and refund of these days, and their totals. */
export function salesReport(db: Db, query: URLSearchParams) {
  const rows = salesRows(db, { from: dayOf(query, 'from'), to: dayOf(query, 'to'), cashierId: query.get('cashier') || undefined });
  const salesRowsOnly = rows.filter((row) => row.kind === 'sale');
  const refundRows = rows.filter((row) => row.kind === 'refund');
  const add = (list: typeof rows, pick: (row: (typeof rows)[number]) => number) => list.reduce((total, row) => total + pick(row), 0);
  const salesTotal = add(salesRowsOnly, (row) => row.total);
  const refundsTotal = add(refundRows, (row) => row.total);
  return {
    sales: rows,
    totals: {
      sales: salesTotal,
      refunds: refundsTotal,
      net: salesTotal - refundsTotal,
      received: add(salesRowsOnly, (row) => row.received),
      refundedCash: add(refundRows, (row) => row.receivedCash),
      unconfirmed: add(salesRowsOnly, (row) => row.unconfirmed),
      outstanding: add(salesRowsOnly, (row) => row.outstanding),
    },
  };
}

const PAGE = 50;
const METHODS = ['cash', 'mobile_money', 'card', 'bank_transfer', 'credit'];

/** Whether a sale still stands. The till's "Void sale" gives everything back: that is a refund too. */
function stateOf(db: Db, sale: { saleId: string; status: string }): 'completed' | 'partly_refunded' | 'refunded' | 'voided' {
  if (sale.status === 'voided') return 'voided';
  if (sale.status !== 'refunded') return 'completed';
  return remainingRefundLines(db, sale.saleId).length === 0 ? 'refunded' : 'partly_refunded';
}

/**
 * One page of the sales history, today's unless the query names days. Whoever may not see
 * the sales report gets their own sales only, whatever the query asks for.
 */
export function salesHistory(db: Db, viewer: { userId: string; role: Role }, query: URLSearchParams, now = new Date()) {
  const everybody = can(viewer.role, 'report.sales');
  const asked = query.get('cashier') || undefined;
  if (!everybody && asked && asked !== viewer.userId) throw new PermissionError("only a manager or admin can see another cashier's sales");
  const today = now.toISOString().slice(0, 10);
  const from = dayOf(query, 'from') ?? today;
  const to = dayOf(query, 'to') ?? today;
  if (from > to) throw new SalesQueryError('The first day is after the last day.');
  const receipt = (query.get('receipt') ?? '').trim();
  if (receipt.length > 64) throw new SalesQueryError('search for at most 64 characters of a receipt number');
  const method = query.get('method') || undefined;
  if (method && !METHODS.includes(method)) throw new SalesQueryError(`unknown payment method '${method}'`);
  const filter = { from, to, receipt, method, cashierId: everybody ? asked : viewer.userId, salesOnly: true };

  const { sql, params } = where(filter);
  const after = query.get('after');
  if (after && !get(db, `SELECT 1 FROM sales s WHERE s.sale_id = ? AND ${sql}`, after, ...params)) {
    throw new SalesQueryError('That sale is not in this list. Search again.');
  }
  const found = salesRows(db, filter, { after, limit: PAGE + 1 });
  const paymentsOf = db.prepare('SELECT method, provider, amount, status FROM payments WHERE sale_id = ? ORDER BY created_at, rowid');
  return {
    today,
    from,
    to,
    count: get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM sales s WHERE ${sql}`, ...params)!.n,
    more: found.length > PAGE,
    ...(everybody
      ? {
          cashiers: (db.prepare('SELECT user_id, full_name FROM users ORDER BY full_name, user_id').all() as Array<{ user_id: string; full_name: string }>)
            .map((u) => ({ userId: u.user_id, fullName: u.full_name })),
        }
      : {}),
    sales: found.slice(0, PAGE).map((sale) => ({
      saleId: sale.saleId,
      receiptNumber: sale.receiptNumber,
      createdAt: sale.date,
      items: listSaleItems(db, sale.saleId).map((item) => ({ name: item.name, quantity: item.quantity })),
      total: sale.total,
      received: sale.received,
      unconfirmed: sale.unconfirmed,
      outstanding: sale.outstanding,
      payments: (paymentsOf.all(sale.saleId) as Array<{ method: string; provider: string | null; amount: number; status: string }>)
        .map((p) => ({ label: paymentLabel(p.method, p.provider), amount: p.amount, status: p.status })),
      cashierName: sale.cashierName,
      tillName: sale.tillName,
      state: stateOf(db, sale),
      givenBack: refundableMoney(db, sale.saleId).givenBack,
    })),
  };
}
