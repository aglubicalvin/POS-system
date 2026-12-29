import { get, type Db } from '../db/db.ts';
import { paymentLabel } from '../print/print-service.ts';
import { money } from '../ui/static/shared/money.js';
import { daysOf, endOf, ListQueryError, startOf } from './days.ts';

/**
 * The till server's activity log, to read. Every action has its words and the list of what
 * may be shown of it. Whatever isn't on that list stays on the till server: a detail that
 * somebody adds to an action later, and everything of an action that isn't here.
 */

/** Looks up the names behind the ids in the log. */
interface Names {
  person(id: unknown): string | null;
  product(id: unknown): string | null;
  supplier(id: unknown): string | null;
  receipt(saleId: unknown): string | null;
  /** 'sale', 'refund' or 'void'. */
  kindOfSale(saleId: unknown): string | null;
}

/** Turns one recorded value into text; null for one that isn't what it should be. */
type Format = (value: unknown, names: Names) => string | null;
type Detail = { label: string; text: string } | { label: string; from: string; to: string };
type Show = (details: Record<string, unknown>, names: Names) => Detail | null;

const isWhole = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
const text: Format = (value) => (typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : null);
const amount: Format = (value) => (isWhole(value) ? money(value) : null);
const number: Format = (value) => (isWhole(value) ? String(value) : null);
const change: Format = (value) => (isWhole(value) ? `${value > 0 ? '+' : ''}${value}` : null);
const percent: Format = (value) => (isWhole(value) ? `${value / 100}%` : null);
const yesNo: Format = (value) => (typeof value === 'boolean' ? (value ? 'yes' : 'no') : null);
const person: Format = (value, names) => names.person(value);
const oneOf = (words: Record<string, string>): Format => (value) => (typeof value === 'string' && Object.hasOwn(words, value) ? words[value]! : null);
const listOf = (each: Format): Format => (value, names) => {
  const shown = Array.isArray(value) ? value.map((one) => each(one, names)).filter((one) => one !== null) : [];
  return shown.length ? shown.join(', ') : null;
};
const part = (value: unknown, key: string): unknown => (typeof value === 'object' && value !== null && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined);

/** One recorded field, as it is. */
const field = (label: string, key: string, format: Format = text): Show => (details, names) => {
  const shown = format(part(details, key), names);
  return shown === null ? null : { label, text: shown };
};
const oldAndNew = (label: string, from: unknown, to: unknown, format: Format, names: Names): Detail | null => {
  if (from === undefined || to === undefined || from === to) return null;
  const [before, after] = [from, to].map((value) => (value === null ? 'nothing' : format(value, names)));
  return before && after ? { label, from: before, to: after } : null;
};
/** A value that changed, recorded in two fields. Nothing if it stayed the same. */
const changed = (label: string, fromKey: string, toKey: string, format: Format): Show => (details, names) =>
  oldAndNew(label, part(details, fromKey), part(details, toKey), format, names);
/** A value that changed, recorded as { from, to }. */
const changedIn = (label: string, key: string, format: Format = text): Show => (details, names) =>
  oldAndNew(label, part(part(details, key), 'from'), part(part(details, key), 'to'), format, names);

const RECEIPT = field('Receipt', 'receiptNumber');
const RECEIPT_OF_SALE = field('Receipt', 'saleId', (value, names) => names.receipt(value));
const PRODUCT_CODE = field('Product', 'sku');
const PRODUCT = field('Product', 'productId', (value, names) => names.product(value));
const REASON = field('Reason', 'reason');
const STAFF = [field('Name', 'fullName'), field('Role', 'role', oneOf({ cashier: 'Cashier', manager: 'Manager', admin: 'Admin' }))];

const paidWith: Format = (value) => (typeof value === 'string' ? paymentLabel(value, null) : null);
const PAYMENT = [RECEIPT_OF_SALE, field('Paid by', 'method', paidWith), field('Amount', 'amount', amount), field('Reference', 'providerRef')];

/** One way that money went back: "MTN MoMo GHS 1.50 (reference)". */
const payout: Format = (value, names) => {
  const [method, provider, back, reference] = ['method', 'provider', 'amount', 'reference'].map((key) => part(value, key));
  const sum = amount(back, names);
  if (typeof method !== 'string' || sum === null) return null;
  const how = paymentLabel(method, typeof provider === 'string' ? provider : null);
  return `${how} ${sum}${text(reference, names) ? ` (${text(reference, names)})` : ''}`;
};

const cartLine: Format = (value, names) => {
  const [name, quantity] = [names.product(part(value, 'productId')), number(part(value, 'quantity'), names)];
  return name && quantity ? `${quantity} × ${name}` : null;
};

/** Which details were typed in, never what they say. The keys are the ones the audit entry records. */
const customerField = oneOf({
  full_name: 'name', staff_number: 'staff number', company: 'company', phone: 'telephone', ghana_card: 'Ghana card number', district_station: 'district or station',
  witness_full_name: "witness's name", witness_phone: "witness's telephone", witness_ghana_card: "witness's Ghana card number", witness_address: "witness's address", witness_form_signed_on: "witness's form signed on",
});

/** What the two limits were and are. */
const SETTINGS: Record<string, Show> = {
  cashier_discount_limit_bp: changed('Cashier discount limit', 'oldValue', 'newValue', percent),
  cash_variance_limit: changed('Cash-up limit', 'oldValue', 'newValue', amount),
};
const setting: Show = (details, names) => {
  const key = details.key;
  return typeof key === 'string' && Object.hasOwn(SETTINGS, key) ? SETTINGS[key]!(details, names) : null;
};

export const TYPES = {
  sales: 'Sales and receipts',
  refunds: 'Refunds and voids',
  payments: 'Payments',
  shifts: 'Shifts and cash-up',
  products: 'Products and prices',
  stock: 'Stock and deliveries',
  suppliers: 'Suppliers',
  customers: 'Customers, hire purchase and payroll',
  staff: 'Staff and tills',
  settings: 'Settings, imports and backups',
  other: 'Other',
} as const;
type Type = keyof typeof TYPES;

const stock = (what: string) => ({ type: 'stock' as const, what, shows: [PRODUCT, field('Change', 'quantityDelta', change), REASON] });

/** `whatBack`: what it is called for the money of a refund, which goes out. */
export const ACTIONS: Record<string, { type: Type; what: string; whatBack?: string; shows: Show[] }> = {
  'sale.created': { type: 'sales', what: 'Sale made', shows: [RECEIPT, field('Total', 'total', amount)] },
  'price.override': {
    type: 'sales', what: 'Price changed for one sale',
    shows: [RECEIPT, PRODUCT_CODE, changed('Price', 'oldPrice', 'newPrice', amount), field('Approved by', 'approvedBy', person), REASON],
  },
  'sale.discount.approved': {
    type: 'sales', what: 'Discount approved',
    shows: [RECEIPT, PRODUCT_CODE, field('Before', 'gross', amount), field('Discount', 'discount', amount), field('Approved by', 'approvedBy', person), REASON],
  },
  'cart.voided': { type: 'refunds', what: 'Cart cleared', shows: [field('Cart', 'lines', listOf(cartLine))] },
  'receipt.printed': { type: 'sales', what: 'Receipt printed', shows: [RECEIPT, field('Copy', 'copy', (value) => (value === true ? 'yes' : null))] },
  'sale.voided': { type: 'refunds', what: 'Sale voided', shows: [field('Receipt', 'originalReceipt'), field('Total', 'total', amount), REASON] },
  'sale.refunded': {
    type: 'refunds', what: 'Refund given',
    shows: [
      field('Receipt', 'originalReceipt'),
      (details, names) => field('Given back', 'payouts', listOf(payout))(details, names) ?? field('Given back', 'refundedTotal', amount)(details, names),
      field('Approved by', 'approverId', person),
      REASON,
    ],
  },
  'payment.confirmed': { type: 'payments', what: 'Payment received', whatBack: 'Money given back', shows: [...PAYMENT, field('Approved by', 'approverId', person), REASON] },
  'payment.failed': { type: 'payments', what: 'Payment marked as not received', shows: [...PAYMENT, field('Approved by', 'approverId', person), REASON] },
  'payment.momo_initiated': { type: 'payments', what: 'MoMo payment asked for', shows: [RECEIPT_OF_SALE, field('Amount', 'amount', amount), field('Reference', 'providerRef')] },
  'shift.opened': { type: 'shifts', what: 'Shift opened', shows: [field('Float', 'openingFloat', amount)] },
  'shift.closed': {
    type: 'shifts', what: 'Shift closed',
    shows: [field('Counted', 'cashCount', amount), field('Expected', 'expected', amount), field('Difference', 'variance', amount), field('Approved by', 'approverId', person)],
  },
  'product.created': {
    type: 'products', what: 'Product added',
    shows: [PRODUCT_CODE, field('Name', 'name'), field('Price', 'unitPrice', amount), field('Cost', 'costPrice', amount), field('Tax', 'taxRateBp', percent)],
  },
  'product.updated': {
    type: 'products', what: 'Product changed',
    shows: [PRODUCT_CODE, changed('Price', 'oldPrice', 'newPrice', amount), changed('Cost', 'oldCostPrice', 'newCostPrice', amount), changedIn('On sale', 'isActive', yesNo)],
  },
  'product.price_from_office': { type: 'products', what: 'Price set in the office', shows: [PRODUCT_CODE, changed('Price', 'oldPrice', 'newPrice', amount)] },
  'goods_received.created': {
    type: 'stock', what: 'Goods received',
    shows: [field('Supplier', 'supplierId', (value, names) => names.supplier(value)), field('Cost', 'totalCost', amount), field('Products', 'lines', number), field('Reference', 'reference')],
  },
  'stock.adjustment': stock('Stock adjusted'),
  'stock.disbursement': stock('Stock given out'),
  'stock.transfer_in': stock('Stock moved in'),
  'stock.transfer_out': stock('Stock moved out'),
  'stock.stocktake': stock('Stock corrected after a count'),
  'stock.refund': stock('Stock back after a refund'),
  'stock.void': stock('Stock back after a void'),
  'supplier.created': { type: 'suppliers', what: 'Supplier added', shows: [field('Name', 'name'), field('Telephone', 'phone'), field('E-mail', 'email')] },
  'supplier.changed': {
    type: 'suppliers', what: 'Supplier changed',
    shows: [field('Supplier', '$entity', (value, names) => names.supplier(value)), changedIn('Name', 'name'), changedIn('Telephone', 'phone'), changedIn('E-mail', 'email')],
  },
  'customer.list_opened': { type: 'customers', what: 'Customer list opened', shows: [field('Customers shown', 'shown', number)] },
  'hp.list_opened': { type: 'customers', what: 'Hire purchase list opened', shows: [field('Contracts shown', 'shown', number)] },
  'payroll.list_opened': { type: 'customers', what: 'Payroll deductions opened', shows: [field('Deductions shown', 'shown', number)] },
  'customer.details_typed': {
    type: 'customers', what: 'Customer details typed in',
    shows: [
      field('Customer', 'new_customer', (value) => (typeof value === 'boolean' ? (value ? 'new' : 'already known') : null)),
      field('Details', 'fields', listOf(customerField)),
      field('Approved by', 'approved_by', person),
    ],
  },
  'customer.added_at_sale': { type: 'customers', what: 'Customer added at a sale', shows: [field('Customer', 'number'), field('Details', 'fields', listOf(customerField))] },
  'sync.record_removed': { type: 'customers', what: 'Customer details taken out of the sync', shows: [field('Records', 'records', number)] },
  'user.created': { type: 'staff', what: 'Staff member added', shows: STAFF },
  'user.turned_on': { type: 'staff', what: 'Staff member turned on', shows: STAFF },
  'user.turned_off': { type: 'staff', what: 'Staff member turned off', shows: STAFF },
  'user.pin_changed': { type: 'staff', what: 'New PIN given', shows: STAFF },
  'device.paired': { type: 'staff', what: 'Till paired', shows: [field('Till', 'name')] },
  'shop.setup': { type: 'staff', what: 'Shop set up', shows: [field('Shop', 'shopName'), field('Till', 'tillName')] },
  'setting.changed': { type: 'settings', what: 'Setting changed', shows: [setting] },
  'import.completed': {
    type: 'settings', what: 'Data imported',
    shows: [field('What', 'kind', oneOf({ products: 'Products', 'opening-stock': 'Opening stock' })), field('Rows', 'rows', number), field('File', 'fileName')],
  },
  'backup.created': { type: 'settings', what: 'Backup made', shows: [field('File', 'file')] },
};

function namesIn(db: Db): Names {
  const finder = (sql: string) => {
    const found = new Map<string, string | null>();
    const statement = db.prepare(sql);
    return (id: unknown): string | null => {
      if (typeof id !== 'string') return null;
      if (!found.has(id)) found.set(id, (statement.get(id) as { name: string } | undefined)?.name ?? null);
      return found.get(id)!;
    };
  };
  return {
    person: finder('SELECT full_name AS name FROM users WHERE user_id = ?'),
    product: finder('SELECT name FROM products WHERE product_id = ?'),
    supplier: finder('SELECT name FROM suppliers WHERE supplier_id = ?'),
    receipt: finder('SELECT receipt_number AS name FROM sales WHERE sale_id = ?'),
    kindOfSale: finder('SELECT kind AS name FROM sales WHERE sale_id = ?'),
  };
}

/** What happened, and its details. */
function inWords(entry: { action: string; entity_id: string | null; details: string | null }, names: Names): { type: Type; what: string; details: Detail[] } {
  const known = Object.hasOwn(ACTIONS, entry.action) ? ACTIONS[entry.action]! : undefined;
  if (!known) return { type: 'other', what: entry.action, details: [] };
  const details = { ...recordOf(entry.details), $entity: entry.entity_id };
  return {
    type: known.type,
    what: known.whatBack && names.kindOfSale(part(details, 'saleId')) === 'refund' ? known.whatBack : known.what,
    details: known.shows.map((show) => show(details, names)).filter((detail) => detail !== null),
  };
}

function recordOf(json: string | null): object {
  try {
    const recorded: unknown = JSON.parse(json ?? '{}');
    return typeof recorded === 'object' && recorded !== null ? recorded : {};
  } catch {
    return {};
  }
}

const PAGE = 50;
/** For `person`: what the till did by itself. */
const NOBODY = 'nobody';

/** One page of the log, today's unless the query names days. The caller checks who may read it. */
export function activityLog(db: Db, query: URLSearchParams, now = new Date()) {
  const { today, from, to } = daysOf(query, now);
  const conditions = ['a.occurred_at >= ?', 'a.occurred_at < ?'];
  const params: Array<string | number> = [startOf(from), endOf(to)];
  const who = query.get('person');
  if (who === NOBODY) conditions.push('a.actor_id IS NULL');
  else if (who) {
    conditions.push('a.actor_id = ?');
    params.push(who);
  }
  const type = query.get('type');
  if (type) {
    if (!Object.hasOwn(TYPES, type)) throw new ListQueryError(`unknown type '${type.slice(0, 40)}'`);
    const actions = Object.keys(ACTIONS).filter((action) => type === 'other' || ACTIONS[action]!.type === type);
    conditions.push(`a.action ${type === 'other' ? 'NOT IN' : 'IN'} (${actions.map(() => '?').join(', ')})`);
    params.push(...actions);
  }
  const where = conditions.join(' AND ');
  const after = query.get('after');
  if (after && !get(db, `SELECT 1 FROM audit_log a WHERE a.audit_id = ? AND ${where}`, after, ...params)) {
    throw new ListQueryError('That entry is not in this list. Search again.');
  }
  const found = db
    .prepare(
      `SELECT a.audit_id, a.occurred_at, a.actor_id, a.action, a.entity_id, a.details, u.full_name, d.name AS till_name
         FROM (SELECT a.*, a.rowid AS n FROM audit_log a
                WHERE ${where}${after ? ' AND (a.occurred_at, a.rowid) < (SELECT occurred_at, rowid FROM audit_log WHERE audit_id = ?)' : ''}
                ORDER BY a.occurred_at DESC, a.rowid DESC LIMIT ?) a
         LEFT JOIN users u ON u.user_id = a.actor_id
         LEFT JOIN devices d ON d.device_id = a.device_id
        ORDER BY a.occurred_at DESC, a.n DESC`,
    )
    .all(...params, ...(after ? [after] : []), PAGE + 1) as Array<{
      audit_id: string; occurred_at: string; actor_id: string | null; action: string; entity_id: string | null; details: string | null; full_name: string | null; till_name: string | null;
    }>;
  const names = namesIn(db);
  return {
    today,
    from,
    to,
    count: get<{ n: number }>(db, `SELECT COUNT(*) AS n FROM audit_log a WHERE ${where}`, ...params)!.n,
    more: found.length > PAGE,
    people: (db.prepare('SELECT user_id, full_name FROM users ORDER BY full_name, user_id').all() as Array<{ user_id: string; full_name: string }>)
      .map((u) => ({ userId: u.user_id, fullName: u.full_name })),
    types: Object.entries(TYPES),
    entries: found.slice(0, PAGE).map((entry) => ({
      id: entry.audit_id,
      at: entry.occurred_at,
      who: entry.actor_id === null ? 'The till itself' : entry.full_name ?? 'Unknown',
      till: entry.till_name ?? 'Unknown',
      ...inWords(entry, names),
    })),
  };
}
