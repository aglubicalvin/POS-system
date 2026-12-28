import { DomainError } from './errors.ts';
import { get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { newUuid } from './ids.ts';
import { assertApproval } from './approvals.ts';
import { applyRate, priceLine, sum, type Minor } from './money.ts';
import { enqueue } from './outbox.ts';
import { can, checkDiscount, PermissionError, type Role } from './permissions.ts';
import { cashierDiscountLimitBp } from './settings.ts';
import { ProductError, requireActiveProduct, type ProductRow } from './products.ts';
import { nextReceiptNumber, type ReceiptNumber } from './receipt-number.ts';
import { recordMovement } from './stock.ts';
import { requireUser } from './users.ts';

/**
 * Checkout: the sale, its items, the stock movements, the receipt number, the
 * audit entry, and the outbox event are written in ONE transaction. Either the
 * whole sale exists and will eventually sync, or nothing happened.
 */

export interface CheckoutLineInput {
  productId: string;
  quantity: number;
  /** Explicit unit price in minor units. Requires price.override or an approval. */
  overrideUnitPrice?: number;
  /** Absolute discount in minor units, applied to the line gross. */
  discount?: number;
  /** Approval id when the discount or override needs a manager. */
  approvalId?: string;
  /** Why the price was overridden; recorded in the audit log. */
  overrideReason?: string;
}

export interface CheckoutInput {
  deviceId: string;
  cashierId: string;
  shiftId?: string | null;
  customerRef?: string | null;
  currency?: string;
  lines: CheckoutLineInput[];
  at?: string;
  /**
   * Reject a sale that would take stock below zero. The till's own server sets
   * this; replayed or synced sales leave it off, because a sale that already
   * happened at another till must still be recorded.
   */
  rejectOversell?: boolean;
  /** Approval ids by action, for any line that needs that approval and names none itself. */
  approvalIds?: Partial<Record<ApprovalAction, string>>;
}

/** Approval actions a cart needs before it can be sold by this role. */
export type ApprovalAction = 'price.override' | 'sale.discount.approval';

export interface QuoteLine {
  productId: string;
  sku: string;
  name: string;
  quantity: number;
  catalogPrice: number;
  unitPrice: number;
  discount: number;
  tax: number;
  lineTotal: number;
}

export interface Quote {
  lines: QuoteLine[];
  subtotal: number;
  discountTotal: number;
  taxTotal: number;
  total: number;
  /** Approvals this role needs before the cart can be sold. */
  approvalsNeeded: ApprovalAction[];
}

export interface SaleRow {
  sale_id: string;
  device_id: string;
  receipt_number: string;
  shift_id: string | null;
  cashier_id: string;
  customer_ref: string | null;
  currency: string;
  subtotal: number;
  discount_total: number;
  tax_total: number;
  total: number;
  kind: 'sale' | 'void' | 'refund';
  original_sale_id: string | null;
  status: 'completed' | 'voided' | 'refunded';
  voided_by: string | null;
  voided_reason: string | null;
  server_total: number | null;
  price_discrepancy: number;
  sync_state: 'pending' | 'synced' | 'disputed';
  created_at: string;
}

export interface SaleItemRow {
  item_id: string;
  sale_id: string;
  product_id: string;
  sku: string;
  name: string;
  quantity: number;
  unit_price: number;
  discount: number;
  tax_rate_bp: number;
  tax: number;
  line_total: number;
  price_source: 'catalog' | 'override';
  override_by: string | null;
}

export interface CheckoutResult {
  sale: SaleRow;
  items: SaleItemRow[];
  receiptNumber: ReceiptNumber;
}

export class CheckoutError extends DomainError {
  override name = 'CheckoutError';
}

interface PricedLine {
  product: ProductRow;
  unitPrice: number;
  discount: number;
  isOverride: boolean;
  price: ReturnType<typeof priceLine>;
  quantity: number;
  needs: ApprovalAction[];
}

/**
 * Validate and price every line for `role`, and work out which approvals the
 * cart needs. Writes nothing, so a quote and a checkout price identically.
 */
function priceLines(db: Db, role: Role, lines: CheckoutLineInput[]): PricedLine[] {
  const discountLimitBp = cashierDiscountLimitBp(db);
  return lines.map((line) => {
    let product: ProductRow;
    try {
      product = requireActiveProduct(db, line.productId);
    } catch (error) {
      // The cart says what to do about it; stock and goods received only say the product is off.
      if (error instanceof ProductError && error.message.endsWith('is not sold any more')) {
        throw new ProductError(`${error.message}: take it out of the cart`);
      }
      throw error;
    }
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      throw new CheckoutError(`line for ${product.sku} has invalid quantity ${line.quantity}`);
    }
    const needs: ApprovalAction[] = [];

    let isOverride = false;
    let unitPrice = product.unit_price;
    const override = line.overrideUnitPrice;
    if (override !== undefined && override !== product.unit_price) {
      if (!Number.isInteger(override) || override < 0) {
        throw new CheckoutError(`override price for ${product.sku} must be a non-negative integer`);
      }
      if (!can(role, 'price.override')) needs.push('price.override');
      isOverride = true;
      unitPrice = override;
    }

    const gross = unitPrice * line.quantity;
    const discount = line.discount ?? 0;
    const decision = checkDiscount(role, discount, gross, discountLimitBp);
    if (!decision.allowed) throw new PermissionError(decision.reason ?? 'discount not allowed');
    if (decision.needsApproval) needs.push('sale.discount.approval');

    const price = priceLine({ unitPrice, quantity: line.quantity, discount, taxRateBp: product.tax_rate_bp });
    return { product, unitPrice, discount, isOverride, price, quantity: line.quantity, needs };
  });
}

function assertStock(db: Db, priced: PricedLine[]): void {
  const wanted = new Map<string, { sku: string; quantity: number }>();
  for (const line of priced) {
    const entry = wanted.get(line.product.product_id) ?? { sku: line.product.sku, quantity: 0 };
    entry.quantity += line.quantity;
    wanted.set(line.product.product_id, entry);
  }
  for (const [productId, { sku, quantity }] of wanted) {
    const onHand =
      get<{ quantity: number }>(db, 'SELECT quantity FROM stock_on_hand WHERE product_id = ?', productId)?.quantity ?? 0;
    if (quantity > onHand) {
      throw new CheckoutError(`not enough stock for ${sku}: ${quantity} requested, only ${Math.max(onHand, 0)} in stock`);
    }
  }
}

/** Price a cart for a user without saving anything. */
export function quoteCheckout(db: Db, input: { cashierId: string; lines: CheckoutLineInput[] }): Quote {
  const role: Role = requireUser(db, input.cashierId).role;
  const priced = priceLines(db, role, input.lines);
  return {
    lines: priced.map((p) => ({
      productId: p.product.product_id,
      sku: p.product.sku,
      name: p.product.name,
      quantity: p.quantity,
      catalogPrice: p.product.unit_price,
      unitPrice: p.unitPrice,
      discount: p.price.discount,
      tax: p.price.tax,
      lineTotal: p.price.total,
    })),
    subtotal: sum(priced.map((p) => p.price.net)),
    discountTotal: sum(priced.map((p) => p.price.discount)),
    taxTotal: sum(priced.map((p) => p.price.tax)),
    total: sum(priced.map((p) => p.price.total)),
    approvalsNeeded: [...new Set(priced.flatMap((p) => p.needs))],
  };
}

export function checkout(db: Db, input: CheckoutInput): CheckoutResult {
  if (input.lines.length === 0) throw new CheckoutError('a sale must contain at least one line');

  return transaction(db, () => {
    const cashier = requireUser(db, input.cashierId);
    const role: Role = cashier.role;
    if (!can(role, 'sale.create')) throw new PermissionError(`role '${role}' cannot create sales`);

    if (input.shiftId) {
      const shift = get<{ status: string; device_id: string }>(
        db,
        'SELECT status, device_id FROM shifts WHERE shift_id = ?',
        input.shiftId,
      );
      if (!shift) throw new CheckoutError(`shift ${input.shiftId} not found`);
      if (shift.status !== 'open') throw new CheckoutError('cannot sell against a closed shift');
      if (shift.device_id !== input.deviceId) throw new CheckoutError('shift belongs to another device');
    }

    const at = input.at ?? nowIso();
    const saleId = newUuid();

    // Price and validate every line first so a rejected line aborts the sale
    // before any row is written.
    const priced = priceLines(db, role, input.lines);
    const approvals = priced.map((line, index) =>
      new Map(
        line.needs.map((action) => [
          action,
          assertApproval(db, input.lines[index]!.approvalId ?? input.approvalIds?.[action], action, input.deviceId),
        ]),
      ),
    );
    if (input.rejectOversell) assertStock(db, priced);

    const subtotal = sum(priced.map((p) => p.price.net));
    const discountTotal = sum(priced.map((p) => p.price.discount));
    const taxTotal = sum(priced.map((p) => p.price.tax));
    const total = sum(priced.map((p) => p.price.total));

    const receiptNumber = nextReceiptNumber(db, input.deviceId, at);
    const currency = input.currency ?? 'GHS';

    run(
      db,
      `INSERT INTO sales
         (sale_id, device_id, receipt_number, shift_id, cashier_id, customer_ref, currency,
          subtotal, discount_total, tax_total, total, kind, original_sale_id, status,
          voided_by, voided_reason, server_total, price_discrepancy, sync_state, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'sale', NULL, 'completed',
               NULL, NULL, NULL, 0, 'pending', ?)`,
      saleId,
      input.deviceId,
      receiptNumber,
      input.shiftId ?? null,
      input.cashierId,
      input.customerRef ?? null,
      currency,
      subtotal,
      discountTotal,
      taxTotal,
      total,
      at,
    );

    const items: SaleItemRow[] = [];
    for (const line of priced) {
      const item: SaleItemRow = {
        item_id: newUuid(),
        sale_id: saleId,
        product_id: line.product.product_id,
        sku: line.product.sku,
        name: line.product.name,
        quantity: line.quantity,
        unit_price: line.unitPrice,
        discount: line.discount,
        tax_rate_bp: line.product.tax_rate_bp,
        tax: line.price.tax,
        line_total: line.price.total,
        price_source: line.isOverride ? 'override' : 'catalog',
        override_by: line.isOverride ? input.cashierId : null,
      };
      run(
        db,
        `INSERT INTO sale_items
           (item_id, sale_id, product_id, sku, name, quantity, unit_price, discount,
            tax_rate_bp, tax, line_total, price_source, override_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        item.item_id,
        item.sale_id,
        item.product_id,
        item.sku,
        item.name,
        item.quantity,
        item.unit_price,
        item.discount,
        item.tax_rate_bp,
        item.tax,
        item.line_total,
        item.price_source,
        item.override_by,
      );
      items.push(item);
    }

    // Stock out. A device-side sale never rejects for low stock; the flag is set
    // after sync when the server sees the reconciled picture.
    for (const line of priced) {
      recordMovement(db, {
        deviceId: input.deviceId,
        productId: line.product.product_id,
        quantityDelta: -line.quantity,
        reasonCode: 'sale',
        refType: 'sale',
        refId: saleId,
        userId: input.cashierId,
        occurredAt: at,
      });
    }

    // Every price override and every approved discount gets its own audit row:
    // who sold it, who approved it, when, the product, old and new price, why.
    priced.forEach((line, index) => {
      const lineInput = input.lines[index]!;
      if (line.isOverride) {
        const approval = approvals[index]!.get('price.override');
        appendAudit(db, {
          deviceId: input.deviceId,
          actorId: input.cashierId,
          action: 'price.override',
          entityType: 'sale',
          entityId: saleId,
          occurredAt: at,
          details: {
            at,
            receiptNumber,
            productId: line.product.product_id,
            sku: line.product.sku,
            oldPrice: line.product.unit_price,
            newPrice: line.unitPrice,
            approvedBy: approval?.approved_by ?? input.cashierId,
            approvalId: approval?.approval_id ?? null,
            reason: lineInput.overrideReason ?? approval?.reason ?? null,
          },
        });
      }
      const discountApproval = approvals[index]!.get('sale.discount.approval');
      if (discountApproval) {
        appendAudit(db, {
          deviceId: input.deviceId,
          actorId: input.cashierId,
          action: 'sale.discount.approved',
          entityType: 'sale',
          entityId: saleId,
          occurredAt: at,
          details: {
            at,
            receiptNumber,
            productId: line.product.product_id,
            sku: line.product.sku,
            gross: line.unitPrice * line.quantity,
            discount: line.discount,
            approvedBy: discountApproval.approved_by,
            approvalId: discountApproval.approval_id,
            reason: discountApproval.reason,
          },
        });
      }
    });

    appendAudit(db, {
      deviceId: input.deviceId,
      actorId: input.cashierId,
      action: 'sale.created',
      entityType: 'sale',
      entityId: saleId,
      occurredAt: at,
      details: { receiptNumber, total, currency, lines: items.length },
    });

    enqueue(db, {
      deviceId: input.deviceId,
      eventType: 'sale.created',
      aggregateType: 'sale',
      aggregateId: saleId,
      createdAt: at,
      payload: {
        saleId,
        receiptNumber,
        shiftId: input.shiftId ?? null,
        cashierId: input.cashierId,
        customerRef: input.customerRef ?? null,
        currency,
        createdAt: at,
        clientTotals: { subtotal, discountTotal, taxTotal, total },
        items: items.map((item) => ({
          itemId: item.item_id,
          productId: item.product_id,
          sku: item.sku,
          name: item.name,
          quantity: item.quantity,
          unitPrice: item.unit_price,
          discount: item.discount,
          taxRateBp: item.tax_rate_bp,
          tax: item.tax,
          lineTotal: item.line_total,
          priceSource: item.price_source,
          overrideBy: item.override_by,
        })),
      },
    });

    const sale = get<SaleRow>(db, 'SELECT * FROM sales WHERE sale_id = ?', saleId)!;
    return { sale, items, receiptNumber };
  });
}

export function getSale(db: Db, saleId: string): SaleRow | undefined {
  return get<SaleRow>(db, 'SELECT * FROM sales WHERE sale_id = ?', saleId);
}

export function getSaleByReceipt(db: Db, deviceId: string, receiptNumber: string): SaleRow | undefined {
  return get<SaleRow>(
    db,
    'SELECT * FROM sales WHERE device_id = ? AND receipt_number = ?',
    deviceId,
    receiptNumber,
  );
}

export function listSaleItems(db: Db, saleId: string): SaleItemRow[] {
  return db
    .prepare('SELECT * FROM sale_items WHERE sale_id = ? ORDER BY rowid')
    .all(saleId) as unknown as SaleItemRow[];
}

/** Notional tax on a net amount — exported for reports and receipts. */
export function taxOn(net: Minor, taxRateBp: number): Minor {
  return applyRate(net, taxRateBp);
}
