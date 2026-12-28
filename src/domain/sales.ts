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
import { openShiftForDevice } from './shifts.ts';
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
    // The void is a new record on this till's open shift; the original sale and its shift stay as they were.
    const shift = openShiftForDevice(db, input.deviceId);
    if (!shift) throw new SaleError('open a shift on this till before voiding a sale');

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
      shift.shift_id,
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
  /** How much goes back this way, in minor units: needed when a refund is split across methods. */
  amount?: Minor;
}

/** One way a sale can still be refunded, and the suggested part of a refund (cash first). */
export interface RefundPreviewMethod {
  method: PaymentMethod;
  provider: string | null;
  left: Minor;
  suggested: Minor;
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

/**
 * What was refunded of each of these sales: the money, and how many units. One read for all
 * of them, because it goes through every sale of the shop. Sales without a refund are left out.
 */
export function refundsOf(db: Db, saleIds: readonly string[]): Map<string, { givenBack: Minor; units: number }> {
  if (saleIds.length === 0) return new Map();
  const rows = all<{ sale_id: string; given_back: number; units: number }>(
    db,
    `SELECT r.original_sale_id AS sale_id, SUM(r.total) AS given_back,
            SUM((SELECT COALESCE(SUM(i.quantity), 0) FROM sale_items i WHERE i.sale_id = r.sale_id)) AS units
       FROM sales r
      WHERE r.original_sale_id IN (${saleIds.map(() => '?').join(', ')}) AND r.kind = 'refund'
      GROUP BY r.original_sale_id`,
    ...saleIds,
  );
  return new Map(rows.map((r) => [r.sale_id, { givenBack: r.given_back, units: r.units }]));
}

/**
 * Money of a sale actually received (confirmed), already given back, and still unconfirmed.
 * The + makes SQLite go by the sale: by status it would read nearly every payment of the shop.
 */
export function refundableMoney(db: Db, saleId: string): { received: Minor; givenBack: Minor; unconfirmed: Minor; left: Minor } {
  const received = Number(scalar(db, "SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND +status = 'confirmed'", saleId) ?? 0);
  const unconfirmed = Number(scalar(db, "SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND +status = 'pending'", saleId) ?? 0);
  const givenBack = refundsOf(db, [saleId]).get(saleId)?.givenBack ?? 0;
  return { received, givenBack, unconfirmed, left: received - givenBack };
}

/**
 * Money of a sale received on one channel (confirmed only), already refunded
 * on it, and what is left to give back that way. A channel is a method, and
 * for MoMo one network: `provider` is matched exactly (NULL included), so
 * MTN, Telecel and AT never share a balance. Amounts in minor units.
 */
export function refundableByMethod(
  db: Db,
  saleId: string,
  method: PaymentMethod,
  provider: string | null = null,
): { received: Minor; unconfirmed: Minor; refunded: Minor; left: Minor; provider: string | null } {
  // MoMo is one channel per network (provider matched exactly, NULL included);
  // every other method is one channel whatever its provider.
  const momo = method === 'mobile_money' ? 1 : 0;
  const paid = (status: string) =>
    Number(
      scalar(
        db,
        'SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND method = ? AND status = ? AND (? = 0 OR provider IS ?)',
        saleId,
        method,
        status,
        momo,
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
          AND (? = 0 OR p.provider IS ?)`,
      saleId,
      method,
      momo,
      provider,
    ) ?? 0,
  );
  const first = get<{ provider: string | null }>(
    db,
    `SELECT provider FROM payments WHERE sale_id = ? AND method = ? AND status = 'confirmed'
       AND (? = 0 OR provider IS ?) ORDER BY created_at LIMIT 1`,
    saleId,
    method,
    momo,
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

type PlannedRefund = {
  planned: Array<{ item: SaleItemRow; quantity: number; discount: Minor; tax: Minor; lineTotal: Minor }>;
  refundedTotal: Minor;
  subtotal: Minor;
  discountTotal: Minor;
  taxTotal: Minor;
};

/** What a refund of these lines gives back, line by line; refuses lines that cannot be refunded. */
function planRefund(db: Db, original: SaleRow, lines: RefundLine[]): PlannedRefund {
  const originalItems = listSaleItems(db, original.sale_id);
  const byId = new Map(originalItems.map((i) => [i.item_id, i]));
  const refunded = refundedByItem(db, original.sale_id);
  const seen = new Set<string>();

  const planned = lines.map((line) => {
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

  return {
    planned,
    refundedTotal: sum(planned.map((p) => p.lineTotal)),
    subtotal: sum(planned.map((p) => p.item.unit_price * p.quantity - p.discount)),
    discountTotal: sum(planned.map((p) => p.discount)),
    taxTotal: sum(planned.map((p) => p.tax)),
  };
}

const methodKey = (method: string, provider: string | null) => `${method}|${provider ?? ''}`;

function methodPhrase(method: string, provider: string | null | undefined): string {
  if (method === 'cash') return 'in cash';
  const network = provider?.startsWith('manual:') ? ` (${provider.slice(7).toUpperCase()})` : '';
  return `to ${METHOD_NAMES[method] ?? method}${network}`;
}

/** A refund channel: one per method, and for MoMo one per network. */
const channelKey = (method: string, provider: string | null) => (method === 'mobile_money' ? methodKey(method, provider) : method);

/**
 * The MoMo network a payout goes to. A named network is used as given; a
 * generic `mobile_money` payout goes to the sale's one confirmed MoMo network,
 * and is refused when the sale has none or more than one.
 */
function momoNetwork(db: Db, saleId: string, provider: string | null | undefined, unconfirmedNote: (amount: Minor) => string): string | null {
  if (provider) return provider;
  const networks = all<{ provider: string | null }>(
    db,
    "SELECT DISTINCT provider FROM payments WHERE sale_id = ? AND method = 'mobile_money' AND status = 'confirmed'",
    saleId,
  );
  if (networks.length === 1) return networks[0]!.provider;
  if (networks.length > 1) {
    throw new SaleError('this sale was paid on more than one MoMo network: say which network the money goes back to');
  }
  const pending = Number(
    scalar(db, "SELECT COALESCE(SUM(amount), 0) FROM payments WHERE sale_id = ? AND method = 'mobile_money' AND status = 'pending'", saleId) ?? 0,
  );
  if (pending > 0) throw new SaleError(`only ${ghs(0)} can still be refunded to MoMo` + unconfirmedNote(pending));
  throw new SaleError('this sale was not paid by MoMo: refund it the way it was paid');
}

/**
 * Check each part of a refund against the way the sale was paid. Each part is
 * put on its channel (a generic MoMo part on the sale's one network); a
 * channel appears once, and what a refund gives back on a channel plus what
 * was already refunded on it never exceeds what the sale received on it
 * (confirmed only). Throws on the first problem, before anything is written;
 * returns the payouts to record.
 */
function checkPayouts(
  db: Db,
  saleId: string,
  refundedTotal: Minor,
  parts: RefundMethodInput[],
): Array<{ method: PaymentMethod; provider: string | null; reference: string | null; amount: Minor }> {
  if (parts.length === 0) return [];
  for (const part of parts) {
    if (!Number.isInteger(part.amount) || (part.amount as number) <= 0) {
      throw new SaleError(`the ${METHOD_NAMES[part.method] ?? part.method} amount must be a positive whole number of pesewas`);
    }
  }
  const money = refundableMoney(db, saleId);
  const unconfirmedNote = (amount: Minor) =>
    amount > 0 ? `; ${ghs(amount)} of MoMo is not confirmed yet: confirm it or mark it not received first` : '';

  // Every part on its channel; a channel only once.
  const resolved = parts.map((part) => ({
    part,
    provider: part.method === 'mobile_money' ? momoNetwork(db, saleId, part.provider, unconfirmedNote) : part.method === 'cash' ? null : (part.provider ?? null),
  }));
  const seen = new Set<string>();
  for (const { part, provider } of resolved) {
    const key = channelKey(part.method, provider);
    if (seen.has(key)) {
      const name = part.method === 'cash' ? 'cash' : methodPhrase(part.method, provider).slice(3);
      throw new SaleError(`${name} is listed twice in this refund`);
    }
    seen.add(key);
  }
  const given = sum(parts.map((p) => p.amount as number));
  if (given !== refundedTotal) {
    throw new SaleError(`the amounts add up to ${ghs(given)} but this refund is ${ghs(refundedTotal)}`);
  }

  // What this refund puts on each channel, summed, against what is left on it.
  const onChannel = new Map<string, Minor>();
  for (const { part, provider } of resolved) {
    const key = channelKey(part.method, provider);
    onChannel.set(key, (onChannel.get(key) ?? 0) + (part.amount as number));
  }
  const result = resolved.map(({ part, provider }) => {
    const byMethod = refundableByMethod(db, saleId, part.method, provider);
    if (byMethod.received === 0 && byMethod.unconfirmed === 0) {
      throw new SaleError(
        part.method === 'cash'
          ? 'this sale was not paid in cash: refund it the way it was paid'
          : `this sale was not paid by ${methodPhrase(part.method, provider).slice(3)}: refund it the way it was paid`,
      );
    }
    if ((onChannel.get(channelKey(part.method, provider)) ?? 0) > byMethod.left) {
      const pending = part.method === 'cash' || part.method === 'mobile_money' ? money.unconfirmed : 0;
      throw new SaleError(`only ${ghs(Math.max(0, byMethod.left))} can still be refunded ${methodPhrase(part.method, provider)}` + unconfirmedNote(pending));
    }
    const reference = part.reference?.trim() ?? '';
    if (part.method !== 'cash' && !reference) throw new SaleError(REFERENCE_NEEDED[part.method] ?? 'this refund needs a reference');
    const recordedProvider = part.method === 'cash' ? null : part.method === 'mobile_money' ? provider : byMethod.provider;
    return { method: part.method, provider: recordedProvider, reference: part.method === 'cash' ? null : reference, amount: part.amount as number };
  });
  // Safety net for refunds recorded before refunds carried their own payment.
  if (refundedTotal > money.left) {
    throw new SaleError(`only ${ghs(Math.max(0, money.left))} of this sale was received and not yet refunded` + unconfirmedNote(money.unconfirmed));
  }
  return result;
}

/**
 * What a refund of these lines would give back, what each way the sale was
 * paid can still take, and a suggested split (cash first, then the order the
 * customer paid). Writes nothing.
 */
export function previewRefund(db: Db, saleId: string, lines: RefundLine[]): { refundedTotal: Minor; methods: RefundPreviewMethod[] } {
  if (lines.length === 0) throw new SaleError('a refund must reference at least one item');
  const original = getSale(db, saleId);
  if (!original) throw new SaleError(`sale ${saleId} not found`);
  if (original.kind !== 'sale') throw new SaleError('only a normal sale can be refunded');
  const { refundedTotal } = planRefund(db, original, lines);
  const paid = all<{ method: PaymentMethod; provider: string | null }>(
    db,
    `SELECT method, provider FROM payments WHERE sale_id = ? AND status IN ('confirmed', 'pending')
      ORDER BY CASE method WHEN 'cash' THEN 0 ELSE 1 END, created_at, rowid`,
    saleId,
  );
  const ways: Array<{ method: PaymentMethod; provider: string | null }> = [];
  for (const way of paid) {
    const provider = way.method === 'mobile_money' ? way.provider : null;
    if (!ways.some((w) => channelKey(w.method, w.provider) === channelKey(way.method, provider))) ways.push({ method: way.method, provider });
  }
  let remaining = refundedTotal;
  const methods = ways.map((way) => {
    const left = Math.max(0, refundableByMethod(db, saleId, way.method, way.provider).left);
    const suggested = Math.min(left, remaining);
    remaining -= suggested;
    return { method: way.method, provider: way.provider, left, suggested };
  });
  return { refundedTotal, methods };
}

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
    /** The refund's own id (a UUID), when the till chose it to find the refund again. */
    refundId?: string;
    /** The refunding till's open shift. Defaults to the original sale's shift (older callers). */
    shiftId?: string | null;
    refundMethod?: RefundMethodInput;
    /** The refund split across methods; each part needs an amount and the parts add up to the refund. */
    refundMethods?: RefundMethodInput[];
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

    const shiftId = input.shiftId === undefined ? original.shift_id : input.shiftId;
    // The payout lands in this shift, so it must still be open: it can close between the till's check and this transaction.
    if (input.shiftId !== undefined && input.shiftId !== null) {
      const shift = get<{ status: string; device_id: string }>(db, 'SELECT status, device_id FROM shifts WHERE shift_id = ?', shiftId);
      if (!shift) throw new SaleError(`shift ${shiftId} not found`);
      if (shift.status !== 'open') throw new SaleError('cannot refund against a closed shift');
      if (shift.device_id !== input.deviceId) throw new SaleError('shift belongs to another device');
    }

    const { planned, refundedTotal, subtotal, discountTotal, taxTotal } = planRefund(db, original, input.lines);

    // Where the money goes back: only the way it came, and to each method never
    // more than the sale received that way (MoMo: confirmed only) less what was
    // already refunded to it. A refund may be split across methods.
    const parts = input.refundMethods ?? (input.refundMethod ? [{ ...input.refundMethod, amount: refundedTotal }] : []);
    const payouts = checkPayouts(db, original.sale_id, refundedTotal, parts);

    const at = input.at ?? nowIso();
    const refundId = input.refundId ?? newUuid();
    const receiptNumber = nextReceiptNumber(db, input.deviceId, at);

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
    payouts.forEach((payout, index) => {
      const payment = createPayment(db, {
        saleId: refundId,
        method: payout.method,
        amount: payout.amount,
        idempotencyKey: index === 0 ? `${refundId}:refund` : `${refundId}:refund:${index}`,
        ...(payout.provider ? { provider: payout.provider } : {}),
        ...(payout.reference ? { providerRef: payout.reference } : {}),
      });
      confirmPayment(db, payment.payment_id, undefined, approverId);
    });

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
        ...(payouts.length === 1 ? { method: payouts[0]!.method, reference: payouts[0]!.reference, provider: payouts[0]!.provider } : {}),
        ...(payouts.length > 0 ? { payouts: payouts.map((p) => ({ method: p.method, provider: p.provider, reference: p.reference, amount: p.amount })) } : {}),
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
        shiftId,
        subtotal,
        discountTotal,
        taxTotal,
        lines: planned.map((p) => ({
          productId: p.item.product_id,
          sku: p.item.sku,
          name: p.item.name,
          quantity: p.quantity,
          unitPrice: p.item.unit_price,
          discount: p.discount,
          taxRateBp: p.item.tax_rate_bp,
          tax: p.tax,
          lineTotal: p.lineTotal,
        })),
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
