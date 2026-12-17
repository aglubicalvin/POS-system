import { all, get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from '../domain/audit.ts';
import { DomainError } from '../domain/errors.ts';
import { newUuid } from '../domain/ids.ts';
import { encodeEscPos, layoutText, receiptLayout, type ReceiptPaymentView, type ReceiptView } from './receipt.ts';
import { printerFor, type PrinterConfig, type ReceiptPrinter } from './printers.ts';

/**
 * Printing at the till server. A receipt is printed AFTER its sale is saved,
 * from its own request, so a printer that is off, out of paper or unplugged can
 * never block or undo a sale: the till shows the reason and a Retry.
 *
 * The first print that reaches the printer is the original; every later one is
 * marked COPY. Each print is logged (receipt_prints + the audit log).
 */

export class NoPrinterError extends DomainError {
  override name = 'NoPrinterError';
  override readonly status = 409;
}

export class ReceiptNotFoundError extends DomainError {
  override name = 'ReceiptNotFoundError';
  override readonly status = 404;
}

const NETWORK_NAMES: Record<string, string> = { mtn: 'MTN MoMo', telecel: 'Telecel Cash', at: 'AT Money' };

export function paymentLabel(method: string, provider: string | null): string {
  if (method === 'mobile_money') {
    const network = provider?.startsWith('manual:') ? provider.slice('manual:'.length) : null;
    return (network && NETWORK_NAMES[network]) || 'MoMo';
  }
  return { cash: 'Cash', card: 'Card', bank_transfer: 'Bank transfer', credit: 'Credit' }[method] ?? method;
}

/** Everything the receipt for one sale or refund shows, read from the database. */
export function buildReceiptView(db: Db, saleId: string, shopName: string, copy: boolean): ReceiptView {
  const sale = get<{
    sale_id: string;
    kind: string;
    receipt_number: string;
    created_at: string;
    device_id: string;
    cashier_id: string;
    subtotal: number;
    discount_total: number;
    tax_total: number;
    total: number;
    original_sale_id: string | null;
  }>(db, 'SELECT * FROM sales WHERE sale_id = ?', saleId);
  if (!sale || sale.kind === 'void') throw new ReceiptNotFoundError(`sale ${saleId} not found`);
  const name = (table: 'users' | 'devices', id: string | null) =>
    id
      ? (get<{ name: string }>(
          db,
          table === 'users' ? 'SELECT full_name AS name FROM users WHERE user_id = ?' : 'SELECT name FROM devices WHERE device_id = ?',
          id,
        )?.name ?? 'Unknown')
      : 'Unknown';
  const items = all<{ name: string; quantity: number; unit_price: number; discount: number }>(
    db,
    'SELECT name, quantity, unit_price, discount FROM sale_items WHERE sale_id = ? ORDER BY rowid',
    saleId,
  );
  const payments: ReceiptPaymentView[] = all<{ method: string; provider: string | null; provider_ref: string | null; amount: number; status: string }>(
    db,
    "SELECT method, provider, provider_ref, amount, status FROM payments WHERE sale_id = ? AND status <> 'failed' ORDER BY created_at, rowid",
    saleId,
  ).map((p) => ({
    label: paymentLabel(p.method, p.provider),
    reference: p.provider_ref,
    amount: p.amount,
    unconfirmed: p.status === 'pending',
  }));
  const tender = get<{ tendered: number; change_given: number }>(db, 'SELECT tendered, change_given FROM sale_tenders WHERE sale_id = ?', saleId);
  const view: ReceiptView = {
    shopName,
    kind: sale.kind === 'refund' ? 'refund' : 'sale',
    receiptNumber: sale.receipt_number,
    createdAt: sale.created_at,
    tillName: name('devices', sale.device_id),
    cashierName: name('users', sale.cashier_id),
    items: items.map((i) => ({ name: i.name, quantity: i.quantity, unitPrice: i.unit_price, discount: i.discount })),
    subtotal: sale.subtotal,
    discountTotal: sale.discount_total,
    taxTotal: sale.tax_total,
    total: sale.total,
    payments,
    tendered: tender?.tendered ?? null,
    change: tender?.change_given ?? null,
    copy,
  };
  if (view.kind === 'refund') {
    const details = get<{ reason: string; approved_by: string }>(db, 'SELECT reason, approved_by FROM refund_details WHERE refund_sale_id = ?', saleId);
    const original = sale.original_sale_id
      ? get<{ receipt_number: string }>(db, 'SELECT receipt_number FROM sales WHERE sale_id = ?', sale.original_sale_id)
      : undefined;
    if (original) view.refundOf = original.receipt_number;
    if (details) {
      view.reason = details.reason;
      view.approvedBy = name('users', details.approved_by);
    }
  }
  return view;
}

export interface PrintOutcome {
  printed: true;
  copy: boolean;
  printer: string;
}

export interface PrintServiceOptions {
  shopName: string;
  /** Receipt printers, keyed by till name (e.g. "TILL-1") or device id. */
  printers: Record<string, PrinterConfig>;
  makePrinter?: (config: PrinterConfig) => ReceiptPrinter;
}

export class PrintService {
  readonly shopName: string;
  private readonly db: Db;
  private readonly printers: Record<string, PrinterConfig>;
  private readonly makePrinter: (config: PrinterConfig) => ReceiptPrinter;
  /** One print per sale at a time, so two quick taps cannot both be "the original". */
  private readonly inFlight = new Map<string, Promise<unknown>>();

  constructor(db: Db, options: PrintServiceOptions) {
    this.db = db;
    this.shopName = options.shopName;
    this.printers = options.printers;
    this.makePrinter = options.makePrinter ?? printerFor;
  }

  /** The printer of the till a request came from, if one is set up. */
  printerFor(deviceId: string): { printer: ReceiptPrinter; tillName: string } | { printer: undefined; tillName: string } {
    const tillName = get<{ name: string }>(this.db, 'SELECT name FROM devices WHERE device_id = ?', deviceId)?.name ?? deviceId;
    const config = this.printers[deviceId] ?? this.printers[tillName];
    return config ? { printer: this.makePrinter(config), tillName } : { printer: undefined, tillName };
  }

  receiptText(saleId: string): string {
    const copy = this.printedBefore(saleId);
    return layoutText(receiptLayout(buildReceiptView(this.db, saleId, this.shopName, copy)));
  }

  async printReceipt(saleId: string, by: { deviceId: string; userId: string }): Promise<PrintOutcome> {
    const previous = this.inFlight.get(saleId) ?? Promise.resolve();
    const job = previous.catch(() => undefined).then(() => this.printOnce(saleId, by));
    this.inFlight.set(saleId, job);
    try {
      return await job;
    } finally {
      if (this.inFlight.get(saleId) === job) this.inFlight.delete(saleId);
    }
  }

  /** Print any bytes (the Z-report) on this till's printer. */
  async printBytes(bytes: Uint8Array, deviceId: string): Promise<string> {
    const { printer, tillName } = this.printerFor(deviceId);
    if (!printer) throw new NoPrinterError(`no receipt printer is set up for ${tillName}: see docs/printing.md`);
    await printer.send(bytes);
    return printer.description;
  }

  private printedBefore(saleId: string): boolean {
    return Boolean(get(this.db, 'SELECT 1 FROM receipt_prints WHERE sale_id = ? LIMIT 1', saleId));
  }

  private async printOnce(saleId: string, by: { deviceId: string; userId: string }): Promise<PrintOutcome> {
    const copy = this.printedBefore(saleId);
    const view = buildReceiptView(this.db, saleId, this.shopName, copy);
    const { printer, tillName } = this.printerFor(by.deviceId);
    if (!printer) throw new NoPrinterError(`no receipt printer is set up for ${tillName}: see docs/printing.md`);
    await printer.send(encodeEscPos(receiptLayout(view)));
    const at = nowIso();
    transaction(this.db, () => {
    run(
      this.db,
      'INSERT INTO receipt_prints (print_id, sale_id, device_id, user_id, copy, printed_at) VALUES (?, ?, ?, ?, ?, ?)',
      newUuid(),
      saleId,
      by.deviceId,
      by.userId,
      copy ? 1 : 0,
      at,
    );
    appendAudit(this.db, {
      deviceId: by.deviceId,
      actorId: by.userId,
      action: 'receipt.printed',
      entityType: 'sale',
      entityId: saleId,
      occurredAt: at,
      details: { receiptNumber: view.receiptNumber, copy, printer: printer.description },
    });
    });
    return { printed: true, copy, printer: printer.description };
  }
}
