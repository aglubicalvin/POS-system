import { DomainError } from './errors.ts';
import { all, get, nowIso, run, scalar, transaction, type Db } from '../db/db.ts';
import { createApproval } from './approvals.ts';
import { appendAudit } from './audit.ts';
import { getSale, listSaleItems, type SaleItemRow, type SaleRow } from './checkout.ts';
import { newUuid } from './ids.ts';
import { formatGhs, sum, type Minor } from './money.ts';
import { enqueue } from './outbox.ts';
import { confirmPayment, createPayment, type PaymentMethod } from './payments.ts';
import { can, PermissionError, type Role } from './permissions.ts';
import { nextReceiptNumber } from './receipt-number.ts';
import { recordMovement } from './stock.ts';
import { requireUser } from './users.ts';

/**
 * Sales are immutable. A void or a refund never edits or deletes the original:
 * it writes a NEW sale row of kind 'void'/'refund' that references the original
 * and reverses stock with its own movements.
 */

export class SaleError extends DomainError {
  override name = 'SaleError';
}

export function voidSale(
  db: Db,
  input: { deviceId: string; saleId: string; userId: string; reason: string; at?: string },
): SaleRow {
  if (!input.reason.trim()) throw new SaleError('a void requires a reason');
  return transaction(db, () => {
    const user = requireUser(db, input.userId);
    const role: Role = user.role;
    if (!can(role, 'sale.void')) throw new PermissionError(`role '${role}' cannot void sales`);

    const original = getSale(db, input.saleId);
    if (!original) throw new SaleError(`sale ${input.saleId} not found`);
    if (original.status !== 'completed') throw new SaleError(`sale ${original.receipt_number} is ${original.status}`);
    if (original.kind !== 'sale') throw new SaleError('only a completed sale can be voided');

    const at = input.at ?? nowIso();
    const voidId = newUuid();
    const receiptNumber = nextReceiptNumber(db, input.deviceId, at);

    run(
      db,
      `INSERT INTO sales
         (sale_id, device_id, receipt_number, shift_id, cashier_id, customer_ref, currency,
          subtotal, discount_total, tax_total, total, kind, original_sale_id, status,
          voided_by, voided_reason, server_total, price_discrepancy, sync_state, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'void', ?, 'completed', NULL, NULL, NULL, 0, 'pending', ?)`,
      voidId,
      input.deviceId,
      receiptNumber,
      original.shift_id,
      input.userId,
      original.currency,
      original.subtotal,
      original.discount_total,
      original.tax_total,
      original.total,
      original.sale_id,
      at,
    );

    for (const item of listSaleItems(db, original.sale_id)) {
      copyItem(db, voidId, item);
      recordMovement(db, {
        deviceId: input.deviceId,
        productId: item.product_id,
        quantityDelta: item.quantity,
        reasonCode: 'void',
        refType: 'sale',
        refId: voidId,
        userId: input.userId,
        occurredAt: at,
      });
    }

    // Controlled status transition on the original; its financial fields are untouched.
    run(
      db,
      `UPDATE sales SET status = 'voided', voided_by = ?, voided_reason = ? WHERE sale_id = ?`,
      input.userId,
      input.reason,
      original.sale_id,
    );

    appendAudit(db, {
      deviceId: input.deviceId,
      actorId: input.userId,
      action: 'sale.voided',
      entityType: 'sale',
      entityId: voidId,
      occurredAt: at,
      details: { originalSaleId: original.sale_id, originalReceipt: original.receipt_number, reason: input.reason, total: original.total },
    });

    enqueue(db, {
      deviceId: input.deviceId,
      eventType: 'sale.voided',
      aggregateType: 'sale',
      aggregateId: voidId,
      createdAt: at,
      payload: {
        voidSaleId: voidId,
        originalSaleId: original.sale_id,
        receiptNumber,
        userId: input.userId,
        reason: input.reason,
        createdAt: at,
        total: original.total,
      },
    });

    return getSale(db, voidId)!;
  });
}

export interface RefundLine {
  itemId: string;
  quantity: number;
}

/** How the money goes back: cash from the drawer, or to the customer's original MoMo/card/bank. */
export interface RefundMethodInput {
  method: PaymentMethod;
  /** MoMo network as stored on payments ("manual:mtn"), for mobile money. */
  provider?: string | null;
  /** The reference of the money sent back (MoMo transaction id, card refund slip, bank reference). */
  reference?: string;
}

export interface RefundResult {
  refund: SaleRow;
  refundedTotal: Minor;
}

export class NothingToRefundError extends SaleError {
  override name = 'NothingToRefundError';
  override readonly status = 409;
}

const METHOD_NAMES: Record<string, string> = {
  cash: 'cash',
  card: 'card',
  bank_transfer: 'bank transfer',
  mobile_money: 'MoMo',
  credit: 'credit',
};

const REFERENCE_NEEDED: Record<string, string> = {
  mobile_money: 'a MoMo refund needs the transaction ID of the money sent back',
  card: 'a card refund needs the reference on the card machine refund slip',
  bank_transfer: 'a bank refund needs the reference of the transfer back',
};

/** How many of each ORIGINAL line have been refunded already (by refunds that recorded their lines). */
export function refundedByItem(db: Db, saleId: string): Map<string, number> {
  const rows = all<{ original_item_id: string; refunded: number }>(
    db,
    `SELECT rl.original_item_id, SUM(rl.quantity) AS refunded
       FROM refund_lines rl JOIN sale_items si ON si.item_id = rl.original_item_id
      WHERE si.sale_id = ?
      GROUP BY rl.original_item_id`,
    saleId,
  );
  return new Map(rows.map((r) => [r.original_item_id, r.refunded]));
}

/** Units of each product refunded from a sale by ANY refund (also ones made before refund_lines existed). */
function refundedByProduct(db: Db, saleId: string): Map<string, number> {
  const rows = all<{ product_id: string; refunded: number }>(
    db,
    `SELECT si.product_id, SUM(si.quantity) AS refunded
       FROM sales r JOIN sale_items si ON si.sale_id = r.sale_id
      WHERE r.original_sale_id = ? AND r.kind = 'refund'
      GROUP BY si.product_id`,
    saleId,
  );
  return new Map(rows.map((r) => [r.product_id, r.refunded]));
}

/** Money of a sale actually received (confirmed), already given back, and still unconfirmed. */
export function refundableMoney(db: Db, saleId: string): { received: Minor; givenBack: Minor; unconfirmed: Minor; left: Minor } {
  const received = Number(scalar(db, "SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND status = 'confirmed'", saleId) ?? 0);
  const unconfirmed = Number(scalar(db, "SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND status = 'pending'", saleId) ?? 0);
  const givenBack = Number(scalar(db, "SELECT COALESCE(SUM(total), 0) FROM sales WHERE original_sale_id = ? AND kind = 'refund'", saleId) ?? 0);
  return { received, givenBack, unconfirmed, left: received - givenBack };
}

/**
 * Money of a sale received by one method (confirmed only; for MoMo optionally
 * one network), already refunded to that method, and what is left to give back
 * that way. Amounts in minor units.
 */
export function refundableByMethod(
  db: Db,
  saleId: string,
  method: PaymentMethod,
  provider: string | null = null,
): { received: Minor; unconfirmed: Minor; refunded: Minor; left: Minor; provider: string | null } {
  const paid = (status: string) =>
    Number(
      scalar(
        db,
        'SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND method = ? AND status = ? AND (? IS NULL OR provider = ?)',
        saleId,
        method,
        status,
        provider,
        provider,
      ) ?? 0,
    );
  const received = paid('confirmed');
  const unconfirmed = paid('pending');
  const refunded = Number(
    scalar(
      db,
      `SELECT COALESCE(SUM(p.amount), 0) FROM payments p JOIN sales r ON r.sale_id = p.sale_id
        WHERE r.original_sale_id = ? AND r.kind = 'refund' AND p.method = ? AND p.status = 'confirmed'
          AND (? IS NULL OR p.provider = ?)`,
      saleId,
      method,
      provider,
      provider,
    ) ?? 0,
  );
  const first = get<{ provider: string | null }>(
    db,
    `SELECT provider FROM payments WHERE sale_id = ? AND method = ? AND status = 'confirmed'
       AND (? IS NULL OR provider = ?) ORDER BY created_at LIMIT 1`,
    saleId,
    method,
    provider,
    provider,
  );
  return { received, unconfirmed, refunded, left: received - refunded, provider: first?.provider ?? null };
}

/** Every line of a sale with what is left to refund: for "void a completed sale" (refund everything left). */
export function remainingRefundLines(db: Db, saleId: string): RefundLine[] {
  const refunded = refundedByItem(db, saleId);
  return listSaleItems(db, saleId)
    .map((item) => ({ itemId: item.item_id, quantity: item.quantity - (refunded.get(item.item_id) ?? 0) }))
    .filter((line) => line.quantity > 0);
}

const ghs = (minor: Minor) => formatGhs(minor);

/**
 * Refund some or all of a sale.
 *
 * - The same items can never be refunded twice: refunds record how many of
 *   each ORIGINAL line they gave back (refund_lines), and a line can only give
 *   back what is left of it.
 * - Discount and VAT are given back in proportion, cumulatively, so refunding
 *   every unit one at a time returns exactly what the line cost.
 * - At the till (`refundMethod` given) a refund can never exceed the money
 *   actually received for the sale less earlier refunds, and the money goes
 *   back as cash or to the original MoMo/card/bank with a reference.
 * - A manager approves (`approverId`, logged with the reason). Without an
 *   approver the user must be allowed to refund themselves.
 */
export function refundSale(
  db: Db,
  input: {
    deviceId: string;
    saleId: string;
    userId: string;
    approverId?: string;
    reason: string;
    lines: RefundLine[];
    /** The refunding till's open shift. Defaults to the original sale's shift (older callers). */
    shiftId?: string | null;
    refundMethod?: RefundMethodInput;
    at?: string;
  },
): RefundResult {
  if (!input.reason.trim()) throw new SaleError('a refund requires a reason');
  if (input.lines.length === 0) throw new SaleError('a refund must reference at least one item');

  return transaction(db, () => {
    const user = requireUser(db, input.userId);
    const approverId = input.approverId ?? input.userId;
    const approver = approverId === input.userId ? user : requireUser(db, approverId);
    if (approverId === input.userId) {
      if (!can(user.role as Role, 'sale.refund')) throw new PermissionError(`role '${user.role}' cannot issue refunds`);
    } else if (!can(user.role as Role, 'sale.create')) {
      throw new PermissionError(`role '${user.role}' cannot ask for refunds`);
    }

    const original = getSale(db, input.saleId);
    if (!original) throw new SaleError(`sale ${input.saleId} not found`);
    if (original.kind !== 'sale') throw new SaleError('only a normal sale can be refunded');

    const originalItems = listSaleItems(db, original.sale_id);
    const byId = new Map(originalItems.map((i) => [i.item_id, i]));
    const refunded = refundedByItem(db, original.sale_id);
    const seen = new Set<string>();

    const planned = input.lines.map((line) => {
      const item = byId.get(line.itemId);
      if (!item) throw new SaleError(`item ${line.itemId} is not part of sale ${original.receipt_number}`);
      if (seen.has(item.item_id)) throw new SaleError(`${item.sku} is listed twice in this refund`);
      seen.add(item.item_id);
      if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
        throw new SaleError(`refund quantity for ${item.sku} must be a positive integer`);
      }
      const already = refunded.get(item.item_id) ?? 0;
      if (already + line.quantity > item.quantity) {
        throw new SaleError(
          already === 0
            ? `cannot refund ${line.quantity} of ${item.sku}; only ${item.quantity} were sold`
            : `only ${item.quantity - already} of ${item.sku} can still be refunded (${already} already refunded)`,
        );
      }
      // Cumulative shares: what this line has given back after this refund,
      // minus what it had given back before. The parts add up to the whole.
      const share = (amount: number, units: number) => Math.round((amount * units) / item.quantity);
      const discount = share(item.discount, already + line.quantity) - share(item.discount, already);
      const tax = share(item.tax, already + line.quantity) - share(item.tax, already);
      const gross = item.unit_price * line.quantity;
      return { item, quantity: line.quantity, discount, tax, lineTotal: gross - discount + tax };
    });

    // Units per product, counting refunds made before refund_lines existed too.
    const sold = new Map<string, number>();
    for (const item of originalItems) sold.set(item.product_id, (sold.get(item.product_id) ?? 0) + item.quantity);
    const byProduct = refundedByProduct(db, original.sale_id);
    for (const p of planned) byProduct.set(p.item.product_id, (byProduct.get(p.item.product_id) ?? 0) + p.quantity);
    for (const [productId, units] of byProduct) {
      if (units > (sold.get(productId) ?? 0)) {
        const sku = originalItems.find((i) => i.product_id === productId)?.sku ?? productId;
        throw new SaleError(`${sku} has already been refunded in full on sale ${original.receipt_number}`);
      }
    }

    const refundedTotal = sum(planned.map((p) => p.lineTotal));
    const subtotal = sum(planned.map((p) => p.item.unit_price * p.quantity - p.discount));
    const discountTotal = sum(planned.map((p) => p.discount));
    const taxTotal = sum(planned.map((p) => p.tax));

    // Where the money goes back: only the way it came, and to each method never
    // more than the sale received that way (MoMo: confirmed only) less what was
    // already refunded to it. The whole-sale cap below stays as a safety net for
    // refunds recorded before refunds carried their own payment.
    let payout: { method: PaymentMethod; provider: string | null; reference: string | null } | null = null;
    if (input.refundMethod) {
      const { method } = input.refundMethod;
      const wanted = input.refundMethod.provider ?? null;
      const network = wanted?.startsWith('manual:') ? ` (${wanted.slice(7).toUpperCase()})` : '';
      const byMethod = refundableByMethod(db, original.sale_id, method, method === 'cash' ? null : wanted);
      if (byMethod.received === 0 && byMethod.unconfirmed === 0) {
        throw new SaleError(
          method === 'cash'
            ? 'this sale was not paid in cash: refund it the way it was paid'
            : `this sale was not paid by ${METHOD_NAMES[method] ?? method}${network}: refund in cash or the way it was paid`,
        );
      }
      const unconfirmedNote = (amount: Minor) =>
        amount > 0 ? `; ${ghs(amount)} of MoMo is not confirmed yet: confirm it or mark it not received first` : '';
      if (refundedTotal > byMethod.left) {
        const to = method === 'cash' ? 'in cash' : `to ${METHOD_NAMES[method] ?? method}${network}`;
        const momoPending = method === 'cash' || method === 'mobile_money' ? refundableMoney(db, original.sale_id).unconfirmed : 0;
        throw new SaleError(`only ${ghs(Math.max(0, byMethod.left))} can still be refunded ${to}` + unconfirmedNote(momoPending));
      }
      const money = refundableMoney(db, original.sale_id);
      if (refundedTotal > money.left) {
        throw new SaleError(`only ${ghs(Math.max(0, money.left))} of this sale was received and not yet refunded` + unconfirmedNote(money.unconfirmed));
      }
      let provider: string | null = null;
      if (method !== 'cash') {
        provider = byMethod.provider;
        if (!input.refundMethod.reference?.trim()) throw new SaleError(REFERENCE_NEEDED[method] ?? 'this refund needs a reference');
      }
      payout = { method, provider, reference: method === 'cash' ? null : input.refundMethod.reference!.trim() };
    }

    const at = input.at ?? nowIso();
    const refundId = newUuid();
    const receiptNumber = nextReceiptNumber(db, input.deviceId, at);
    const shiftId = input.shiftId === undefined ? original.shift_id : input.shiftId;

    run(
      db,
      `INSERT INTO sales
         (sale_id, device_id, receipt_number, shift_id, cashier_id, customer_ref, currency,
          subtotal, discount_total, tax_total, total, kind, original_sale_id, status,
          voided_by, voided_reason, server_total, price_discrepancy, sync_state, created_at)
       VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, 'refund', ?, 'completed', NULL, NULL, NULL, 0, 'pending', ?)`,
      refundId,
      input.deviceId,
      receiptNumber,
      shiftId,
      input.userId,
      original.currency,
      subtotal,
      discountTotal,
      taxTotal,
      refundedTotal,
      original.sale_id,
      at,
    );

    for (const p of planned) {
      run(
        db,
        `INSERT INTO sale_items
           (item_id, sale_id, product_id, sku, name, quantity, unit_price, discount,
            tax_rate_bp, tax, line_total, price_source, override_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        newUuid(),
        refundId,
        p.item.product_id,
        p.item.sku,
        p.item.name,
        p.quantity,
        p.item.unit_price,
        p.discount,
        p.item.tax_rate_bp,
        p.tax,
        p.lineTotal,
        p.item.price_source,
      );
      run(db, 'INSERT INTO refund_lines (refund_sale_id, original_item_id, quantity) VALUES (?, ?, ?)', refundId, p.item.item_id, p.quantity);
      recordMovement(db, {
        deviceId: input.deviceId,
        productId: p.item.product_id,
        quantityDelta: p.quantity,
        reasonCode: 'refund',
        refType: 'sale',
        refId: refundId,
        userId: input.userId,
        occurredAt: at,
      });
    }

    run(
      db,
      'INSERT INTO refund_details (refund_sale_id, original_sale_id, reason, requested_by, approved_by) VALUES (?, ?, ?, ?, ?)',
      refundId,
      original.sale_id,
      input.reason.trim(),
      input.userId,
      approverId,
    );
    if (approverId !== input.userId) {
      createApproval(db, {
        deviceId: input.deviceId,
        requestedBy: input.userId,
        approverId,
        approverRole: approver.role as Role,
        action: 'sale.refund',
        entityType: 'sale',
        entityId: refundId,
        reason: input.reason.trim(),
      });
    }

    // The money paid back: a confirmed payment on the refund sale (cash out of
    // the drawer, or the MoMo/card/bank reference of the money sent back).
    if (payout && refundedTotal > 0) {
      const payment = createPayment(db, {
        saleId: refundId,
        method: payout.method,
        amount: refundedTotal,
        idempotencyKey: `${refundId}:refund`,
        ...(payout.provider ? { provider: payout.provider } : {}),
        ...(payout.reference ? { providerRef: payout.reference } : {}),
      });
      confirmPayment(db, payment.payment_id, undefined, approverId);
    }

    run(db, `UPDATE sales SET status = 'refunded' WHERE sale_id = ?`, original.sale_id);

    appendAudit(db, {
      deviceId: input.deviceId,
      actorId: input.userId,
      action: 'sale.refunded',
      entityType: 'sale',
      entityId: refundId,
      occurredAt: at,
      details: {
        originalSaleId: original.sale_id,
        originalReceipt: original.receipt_number,
        reason: input.reason.trim(),
        refundedTotal,
        lines: planned.length,
        approverId,
        ...(payout ? { method: payout.method, reference: payout.reference, provider: payout.provider } : {}),
      },
    });

    enqueue(db, {
      deviceId: input.deviceId,
      eventType: 'sale.refunded',
      aggregateType: 'sale',
      aggregateId: refundId,
      createdAt: at,
      payload: {
        refundSaleId: refundId,
        originalSaleId: original.sale_id,
        receiptNumber,
        userId: input.userId,
        reason: input.reason,
        createdAt: at,
        refundedTotal,
        lines: planned.map((p) => ({ productId: p.item.product_id, quantity: p.quantity, lineTotal: p.lineTotal })),
      },
    });

    const refund = getSale(db, refundId)!;
    return { refund, refundedTotal };
  });
}

function copyItem(db: Db, saleId: string, item: SaleItemRow): void {
  run(
    db,
    `INSERT INTO sale_items
       (item_id, sale_id, product_id, sku, name, quantity, unit_price, discount,
        tax_rate_bp, tax, line_total, price_source, override_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    newUuid(),
    saleId,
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
}

export { getSale, listSaleItems };
