import { formatGhs } from '../domain/money.ts';

/**
 * Receipts for an 80 mm thermal printer.
 *
 * `receiptLayout` turns a receipt (already read from the database) into lines;
 * `encodeEscPos` turns lines into the bytes an ESC/POS printer takes, over the
 * network (port 9100) or through a Windows printer queue in RAW mode. Both are
 * pure, so the exact bytes for a sale are tested without a printer.
 *
 * 80 mm paper with Font A is 48 columns (24 in double width). Text is plain
 * ASCII: the common code page (PC437) has no cedi sign or long dashes, and a
 * wrong byte prints as rubbish, so amounts are written "GHS 12.50".
 */

export const RECEIPT_COLUMNS = 48;

export interface ReceiptItemView {
  name: string;
  quantity: number;
  unitPrice: number;
  discount: number;
}

export interface ReceiptPaymentView {
  /** "Cash", "Card", "Bank transfer", "MTN MoMo"... */
  label: string;
  reference: string | null;
  amount: number;
  /** MoMo typed in at the till and not yet checked: never shown as received. */
  unconfirmed: boolean;
}

export interface ReceiptView {
  shopName: string;
  kind: 'sale' | 'refund';
  receiptNumber: string;
  /** ISO time (UTC, which is Ghana time). */
  createdAt: string;
  tillName: string;
  cashierName: string;
  items: ReceiptItemView[];
  /** After discounts, before VAT (as stored on the sale). */
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  payments: ReceiptPaymentView[];
  /** Cash handed over and change given back, when the customer paid cash over the amount. */
  tendered?: number | null;
  change?: number | null;
  /** Refunds: the receipt refunded, the reason and the manager who approved it. */
  refundOf?: string;
  reason?: string;
  approvedBy?: string;
  /** A reprint. */
  copy: boolean;
}

export interface ReceiptLine {
  text: string;
  align: 'L' | 'C';
  bold: boolean;
  /** Double width and height: 24 columns. */
  big: boolean;
}

export interface ReceiptLayout {
  lines: ReceiptLine[];
}

/** Anything a PC437 printer would print as rubbish becomes plain ASCII. */
export function toAscii(text: string): string {
  return text
    .replace(/[‒-―−]/g, '-')
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/₵/g, 'GHS')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\x20-\x7e]/g, '?');
}

export function receiptLayout(view: ReceiptView, width = RECEIPT_COLUMNS): ReceiptLayout {
  const lines: ReceiptLine[] = [];
  const add = (text: string, options: Partial<Omit<ReceiptLine, 'text'>> = {}) => {
    const big = options.big ?? false;
    lines.push({ text: toAscii(text).slice(0, big ? Math.floor(width / 2) : width), align: options.align ?? 'L', bold: options.bold ?? false, big });
  };
  const cols = (left: string, right: string, options: Partial<Omit<ReceiptLine, 'text'>> = {}) => {
    const l = toAscii(left);
    const r = toAscii(right);
    const room = Math.max(1, width - r.length - 1);
    const shown = l.length > room ? l.slice(0, room) : l;
    add(shown + ' '.repeat(width - shown.length - r.length) + r, options);
  };
  const rule = () => add('-'.repeat(width));
  const refund = view.kind === 'refund';

  add(view.shopName.toUpperCase(), { align: 'C', bold: true, big: true });
  add(refund ? 'REFUND RECEIPT' : 'SALE RECEIPT', { align: 'C', bold: true });
  if (view.copy) add('*** COPY ***', { align: 'C', bold: true, big: true });
  add(`Receipt: ${view.receiptNumber}`);
  add(`Date:    ${view.createdAt.slice(0, 10)} ${view.createdAt.slice(11, 16)}`);
  add(`Till:    ${view.tillName}`);
  add(`Cashier: ${view.cashierName}`);
  if (refund) {
    if (view.refundOf) add(`Refund of: ${view.refundOf}`);
    if (view.reason) add(`Reason:  ${view.reason}`);
    if (view.approvedBy) add(`Approved: ${view.approvedBy}`);
  }
  rule();

  for (const item of view.items) {
    add(item.name);
    cols(`  ${item.quantity} x ${formatGhs(item.unitPrice)}`, formatGhs(item.unitPrice * item.quantity));
    if (item.discount > 0) cols('  Discount', `-${formatGhs(item.discount)}`);
  }
  rule();

  cols('Subtotal', formatGhs(view.subtotal + view.discountTotal));
  if (view.discountTotal > 0) cols('Discount', `-${formatGhs(view.discountTotal)}`);
  if (view.taxTotal > 0) cols('VAT', formatGhs(view.taxTotal));
  cols(refund ? 'REFUND TOTAL' : 'TOTAL', formatGhs(view.total), { bold: true });

  if (view.payments.length > 0 || view.tendered) rule();
  for (const payment of view.payments) {
    const what = refund
      ? payment.label === 'Cash'
        ? 'Refunded in cash'
        : `Refunded to ${payment.label}`
      : payment.label;
    cols(payment.reference ? `${what} ref ${payment.reference}` : what, formatGhs(payment.amount));
    if (payment.unconfirmed) add('  UNCONFIRMED - not yet received', { bold: true });
  }
  if (!refund && view.tendered && view.change) {
    cols('Cash given', formatGhs(view.tendered));
    cols('Change', formatGhs(view.change));
  }
  rule();

  add('Thank you - medaase', { align: 'C' });
  if (view.copy) add('COPY - not the original receipt', { align: 'C', bold: true });
  return { lines };
}

const ESC = 0x1b;
const GS = 0x1d;
const LF = 0x0a;

/**
 * ESC @ (reset), ESC t 0 (code page PC437); every line sets its own alignment,
 * bold and size, so a line never inherits a style; then feed 4 lines and a
 * partial cut (GS V 1).
 */
export function encodeEscPos(layout: ReceiptLayout): Uint8Array {
  const out: number[] = [ESC, 0x40, ESC, 0x74, 0x00];
  for (const line of layout.lines) {
    out.push(ESC, 0x61, line.align === 'C' ? 1 : 0, ESC, 0x45, line.bold ? 1 : 0, GS, 0x21, line.big ? 0x11 : 0x00);
    for (const ch of toAscii(line.text)) out.push(ch.charCodeAt(0));
    out.push(LF);
  }
  out.push(ESC, 0x64, 0x04, GS, 0x56, 0x01);
  return Uint8Array.from(out);
}

/** The same receipt as plain text, for the screen. */
export function layoutText(layout: ReceiptLayout, width = RECEIPT_COLUMNS): string {
  return layout.lines
    .map((line) => {
      const text = line.big ? line.text.split('').join(' ') : line.text;
      if (line.align !== 'C' || text.length >= width) return text;
      return ' '.repeat(Math.floor((width - text.length) / 2)) + text;
    })
    .join('\n');
}
