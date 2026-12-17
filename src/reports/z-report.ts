import { all, get, type Db } from '../db/db.ts';
import { formatGhs } from '../domain/money.ts';
import { expectedCash, getShift } from '../domain/shifts.ts';
import { paymentLabel } from '../print/print-service.ts';
import type { ReceiptLayout, ReceiptLine } from '../print/receipt.ts';
import { RECEIPT_COLUMNS, toAscii } from '../print/receipt.ts';

/**
 * The Z-report: one closed shift on one till. Read from the ledger (sales,
 * payments, refunds), never from running totals, so it always matches the
 * receipts. Money still unconfirmed (MoMo typed in at the till) is listed on
 * its own, never as received.
 */

export interface ZReport {
  shiftId: string;
  tillName: string;
  cashierName: string;
  openedAt: string;
  closedAt: string | null;
  openingFloat: number;
  sales: { count: number; total: number };
  /** Money received for sales, by method (confirmed only). */
  received: Array<{ label: string; amount: number }>;
  unconfirmedMomo: { count: number; amount: number };
  notReceived: { count: number; amount: number };
  refunds: { count: number; total: number; paidOut: Array<{ label: string; amount: number }> };
  expectedCash: number;
  counted: number | null;
  variance: number | null;
  approvedBy: string | null;
  note: string | null;
  denominations: Array<{ value: number; count: number; amount: number }>;
}

export function zReport(db: Db, shiftId: string): ZReport {
  const shift = getShift(db, shiftId);
  if (!shift) throw new Error(`shift ${shiftId} not found`);
  const nameOf = (sql: string, id: string | null) => (id ? (get<{ name: string }>(db, sql, id)?.name ?? 'Unknown') : null);
  const byLabel = (kind: 'sale' | 'refund', status: string) => {
    const totals = new Map<string, number>();
    for (const row of all<{ method: string; provider: string | null; amount: number }>(
      db,
      `SELECT p.method, p.provider, p.amount FROM payments p JOIN sales s ON s.sale_id = p.sale_id
        WHERE s.shift_id = ? AND s.kind = ? AND p.status = ?`,
      shiftId,
      kind,
      status,
    )) {
      const label = paymentLabel(row.method, row.provider);
      totals.set(label, (totals.get(label) ?? 0) + row.amount);
    }
    return [...totals].map(([label, amount]) => ({ label, amount })).sort((a, b) => a.label.localeCompare(b.label));
  };
  const tally = (kind: string) =>
    get<{ n: number; total: number }>(db, 'SELECT COUNT(*) AS n, COALESCE(SUM(total), 0) AS total FROM sales WHERE shift_id = ? AND kind = ?', shiftId, kind)!;
  const pending = (status: string) =>
    get<{ n: number; amount: number }>(
      db,
      `SELECT COUNT(*) AS n, COALESCE(SUM(p.amount), 0) AS amount FROM payments p JOIN sales s ON s.sale_id = p.sale_id
        WHERE s.shift_id = ? AND s.kind = 'sale' AND p.method = 'mobile_money' AND p.status = ?`,
      shiftId,
      status,
    )!;
  const sales = tally('sale');
  const refunds = tally('refund');
  const unconfirmed = pending('pending');
  const failed = pending('failed');
  const count = get<{ denominations: string | null; note: string | null }>(db, 'SELECT denominations, note FROM cash_counts WHERE shift_id = ?', shiftId);
  const pairs = count?.denominations ? (JSON.parse(count.denominations) as Array<[number, number]>) : [];
  return {
    shiftId,
    tillName: nameOf('SELECT name FROM devices WHERE device_id = ?', shift.device_id) ?? 'Unknown',
    cashierName: nameOf('SELECT full_name AS name FROM users WHERE user_id = ?', shift.user_id) ?? 'Unknown',
    openedAt: shift.opened_at,
    closedAt: shift.closed_at,
    openingFloat: shift.opening_float,
    sales: { count: sales.n, total: sales.total },
    received: byLabel('sale', 'confirmed'),
    unconfirmedMomo: { count: unconfirmed.n, amount: unconfirmed.amount },
    notReceived: { count: failed.n, amount: failed.amount },
    refunds: { count: refunds.n, total: refunds.total, paidOut: byLabel('refund', 'confirmed') },
    expectedCash: shift.expected_cash ?? expectedCash(db, shiftId),
    counted: shift.cash_count,
    variance: shift.variance,
    approvedBy: nameOf('SELECT full_name AS name FROM users WHERE user_id = ?', shift.approved_by),
    note: count?.note ?? null,
    denominations: pairs.map(([value, n]) => ({ value, count: n, amount: value * n })),
  };
}

/** The Z-report on an 80 mm roll, in the receipt's own line format. */
export function zReportLayout(report: ZReport, shopName: string, width = RECEIPT_COLUMNS): ReceiptLayout {
  const lines: ReceiptLine[] = [];
  const add = (text: string, options: Partial<Omit<ReceiptLine, 'text'>> = {}) =>
    lines.push({ text: toAscii(text).slice(0, options.big ? width / 2 : width), align: options.align ?? 'L', bold: options.bold ?? false, big: options.big ?? false });
  const cols = (left: string, right: string, bold = false) => {
    const l = toAscii(left).slice(0, width - right.length - 1);
    add(l + ' '.repeat(width - l.length - right.length) + right, { bold });
  };
  const rule = () => add('-'.repeat(width));
  const time = (iso: string | null) => (iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)}` : '-');

  add(shopName.toUpperCase(), { align: 'C', bold: true, big: true });
  add('Z-REPORT (END OF SHIFT)', { align: 'C', bold: true });
  add(`Till:    ${report.tillName}`);
  add(`Cashier: ${report.cashierName}`);
  add(`Opened:  ${time(report.openedAt)}`);
  add(`Closed:  ${time(report.closedAt)}`);
  rule();
  cols(`Sales (${report.sales.count})`, formatGhs(report.sales.total), true);
  for (const r of report.received) cols(`  ${r.label} received`, formatGhs(r.amount));
  cols(`Unconfirmed MoMo (${report.unconfirmedMomo.count})`, formatGhs(report.unconfirmedMomo.amount));
  if (report.notReceived.count > 0) cols(`MoMo not received (${report.notReceived.count})`, formatGhs(report.notReceived.amount));
  cols(`Refunds (${report.refunds.count})`, `-${formatGhs(report.refunds.total)}`);
  for (const r of report.refunds.paidOut) cols(`  ${r.label} paid back`, formatGhs(r.amount));
  rule();
  cols('Opening float', formatGhs(report.openingFloat));
  cols('Expected cash', formatGhs(report.expectedCash));
  cols('Counted', report.counted === null ? '-' : formatGhs(report.counted));
  cols('Variance', report.variance === null ? '-' : formatGhs(report.variance), true);
  if (report.approvedBy) add(`Approved by ${report.approvedBy}`);
  if (report.note) add(`Note: ${report.note}`);
  if (report.denominations.length > 0) {
    rule();
    for (const d of report.denominations) cols(`  ${d.count} x ${formatGhs(d.value)}`, formatGhs(d.amount));
  }
  rule();
  add('Counted by: ____________', {});
  add('Checked by: ____________', {});
  return { lines };
}
