import { getSupabaseClient } from './supabase';
import { formatPeso } from './summary';
import { single, type Embedded } from './hire-purchase-payments';

export type PaymentChannel = 'cash' | 'ghana_card' | 'payroll_deduction' | 'momo';
export interface Customer {
  customer_id: string;
  staff_number: string | null;
  full_name: string;
  company: string | null;
  phone: string | null;
  email: string | null;
  payment_method_preference: PaymentChannel;
  is_active: boolean;
}
/**
 * One customer's month in `payroll_month_overview`: `due` is what its instalments still owe,
 * `received_amount` what came off the salary for it.
 */
export interface PayrollMonth {
  deduction_id: string;
  staff_number: string | null;
  full_name: string;
  amount: number;
  due: number;
  received_amount: number;
  state: 'expected' | 'review' | 'matched' | 'part_paid' | 'paid' | 'nothing_due' | 'missing';
}
export interface Purchase {
  sale_id: string;
  receipt_number: string;
  customer_id: string | null;
  staff_number: string | null;
  payment_channel: PaymentChannel;
  total: number;
  created_at: string;
  kind: string;
}
export interface HirePurchaseContract {
  contract_id: string;
  customer_id: string;
  staff_number: string | null;
  full_name: string;
  product_id: string;
  product_name: string;
  description: string | null;
  quantity: number;
  retail_price: number;
  duration_months: number;
  installment_amount: number;
  deposit: number;
  /** It never came, so it is owed again. */
  deposit_reversed: boolean;
  total_amount: number;
  remaining_balance: number;
  status: 'active' | 'completed' | 'defaulted' | 'cancelled';
  start_date: string;
  end_date: string | null;
  days_remaining: number | null;
  display_status: string;
}
export interface Installment {
  hp_payment_id: string;
  /** 0 is a deposit that was reversed, and is owed again. */
  installment_no: number;
  amount: number;
  paid_amount: number;
  waived_amount: number;
  due_date: string;
  status: string;
}
export interface InventoryRow {
  product_id: string;
  sku: string;
  name: string;
  image_url: string | null;
  thumbnail_url: string | null;
  quantity: number;
  low_stock_threshold: number;
  reorder_point: number;
  cost_price: number;
  inventory_value: number;
  low_stock: boolean;
}

function client() { return getSupabaseClient(); }

export async function listCustomers(search = ''): Promise<Customer[]> {
  const { data, error } = await client().from('customers').select('*').order('full_name').limit(500);
  if (error) throw new Error(`customers query failed: ${error.message}`);
  const rows = (data ?? []) as Customer[];
  const term = search.trim().toLocaleLowerCase();
  return term ? rows.filter((row) => [row.staff_number, row.full_name, row.company].some((v) => v?.toLocaleLowerCase().includes(term))) : rows;
}

export async function saveCustomer(input: Omit<Customer, 'customer_id'>, customerId?: string): Promise<void> {
  const query = customerId
    ? client().from('customers').update({ ...input, updated_at: new Date().toISOString() }).eq('customer_id', customerId)
    : client().from('customers').insert(input);
  const { error } = await query;
  if (error) throw new Error(`customer save failed: ${error.message}`);
}

export async function listPayroll(month: string): Promise<PayrollMonth[]> {
  const { data, error } = await client().from('payroll_month_overview')
    .select('deduction_id,staff_number,full_name,amount,due,received_amount,state')
    .eq('deduction_month', month).order('full_name').limit(1000);
  if (error) throw new Error(`payroll report failed: ${error.message}`);
  return (data ?? []) as PayrollMonth[];
}

const PAYROLL_STATES: Record<PayrollMonth['state'], string> = {
  expected: 'no report yet',
  review: 'waiting for a decision',
  matched: 'in the report, money not recorded yet',
  part_paid: 'part paid',
  paid: 'paid',
  nothing_due: 'nothing due',
  missing: 'not in the report',
};

export function payrollLine(row: Pick<PayrollMonth, 'staff_number' | 'due' | 'received_amount' | 'state'>): string {
  const received = Number(row.received_amount);
  return [
    `Staff #: ${row.staff_number ?? '—'}`,
    ...(received > 0 ? [`${formatPeso(received)} received`] : []),
    `${formatPeso(Number(row.due))} due`,
    PAYROLL_STATES[row.state],
  ].join(' · ');
}

export async function listPurchases(search = ''): Promise<Purchase[]> {
  let query = client().from('sales').select('sale_id,receipt_number,customer_id,staff_number,payment_channel,total,created_at,kind')
    .order('created_at', { ascending: false }).limit(500);
  const term = search.trim().replace(/[%,()]/g, '');
  if (term) query = query.or(`staff_number.ilike.%${term}%,receipt_number.ilike.%${term}%`);
  const { data, error } = await query;
  if (error) throw new Error(`purchase history failed: ${error.message}`);
  return (data ?? []) as Purchase[];
}

export async function listHirePurchasePayments(contractId: string): Promise<Installment[]> {
  const { data, error } = await client().from('hire_purchase_payments').select('hp_payment_id,installment_no,amount,paid_amount,waived_amount,due_date,status').eq('contract_id', contractId).order('due_date');
  if (error) throw new Error(`installments query failed: ${error.message}`);
  return (data ?? []) as Installment[];
}

/** The deposit on a contract's card. One that was reversed is not money that came in. */
export function depositLine(row: Pick<HirePurchaseContract, 'deposit' | 'deposit_reversed'>): string {
  return `Deposit ${formatPeso(row.deposit)}${row.deposit_reversed ? ' reversed, owed again' : ''}`;
}

/** One installment as the schedule shows it. It can be paid in parts, and what is waived was never paid. */
export function installmentLine(row: Pick<Installment, 'installment_no' | 'amount' | 'paid_amount' | 'waived_amount' | 'due_date' | 'status'>): string {
  const amount = Number(row.amount);
  const paid = Number(row.paid_amount);
  const waived = Number(row.waived_amount);
  let state = row.status;
  if (waived > 0) state = `${formatPeso(paid)} paid, ${formatPeso(waived)} waived`;
  else if (paid > 0 && paid < amount) state = `${formatPeso(paid)} paid, ${formatPeso(amount - paid)} to go`;
  return `${row.due_date} · ${row.installment_no === 0 ? 'deposit ' : ''}${formatPeso(amount)} · ${state}`;
}

export async function listHirePurchase(): Promise<HirePurchaseContract[]> {
  const { data, error } = await client().from('hire_purchase_overview').select('*').order('end_date', { ascending: true }).limit(500);
  if (error) throw new Error(`hire-purchase query failed: ${error.message}`);
  return (data ?? []) as HirePurchaseContract[];
}

export function contractCountdown(endDate: string | null, status: string, today = new Date()): { label: string; overdue: boolean } {
  if (status !== 'active') return { label: status, overdue: false };
  if (!endDate) return { label: 'No end date', overdue: false };
  const end = new Date(`${endDate.slice(0, 10)}T00:00:00Z`);
  const now = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate()));
  const days = Math.ceil((end.getTime() - now.getTime()) / 86_400_000);
  return days < 0 ? { label: `${Math.abs(days)} days overdue`, overdue: true } : { label: `${days} days left`, overdue: false };
}

export async function listInventory(): Promise<InventoryRow[]> {
  const { data, error } = await client().from('admin_inventory_overview').select('*').order('low_stock', { ascending: false }).order('name').limit(1000);
  if (error) throw new Error(`inventory query failed: ${error.message}`);
  return (data ?? []) as InventoryRow[];
}

export async function updateProductMedia(input: { productId: string; description: string; imageUrl: string; thumbnailUrl: string }): Promise<void> {
  const { error } = await client().rpc('admin_update_product_media', {
    p_product_id: input.productId,
    p_description: input.description || null,
    p_image_url: input.imageUrl || null,
    p_thumbnail_url: input.thumbnailUrl || null,
  });
  if (error) throw new Error(`product media update failed: ${error.message}`);
}

export const MOBILE_MONEY_PROVIDER_HOOK = {
  selectionRequired: true,
  callbackRoute: '/api/payments/mobile-money/webhook',
  reconciliationRpc: 'admin_reconcile_mobile_money_payment',
  credentialsMustStayOnServer: true,
} as const;

export interface PaymentReconciliationResult {
  payment_id: string;
  matched: boolean;
  reason: 'matched' | 'amount-mismatch' | 'reference-mismatch' | 'not-confirmed';
}

/**
 * Request a server-side reconciliation check. The mobile app never changes
 * payment status: the server owns provider verification and audit logging.
 * Configure `MOMO_RECONCILIATION_URL` on the trusted backend, not in Expo.
 */
export async function updatePaymentReconciliation(paymentId: string, providerRef: string, amount: number): Promise<PaymentReconciliationResult> {
  if (!paymentId.trim() || !providerRef.trim() || !Number.isSafeInteger(amount) || amount <= 0) {
    throw new Error('Provide a payment, provider reference and positive amount in pesewas.');
  }
  const { data, error } = await client().rpc('admin_reconcile_mobile_money_payment', {
    p_payment_id: paymentId,
    p_provider_ref: providerRef.trim(),
    p_amount: amount,
  });
  if (error) throw new Error(`payment reconciliation failed: ${error.message}`);
  const raw = Array.isArray(data) ? data[0] : data;
  if (!raw || typeof raw !== 'object') {
    throw new Error('The reconciliation service returned an invalid result. Apply migration 0007 and configure the server provider hook.');
  }
  const result = raw as Partial<PaymentReconciliationResult>;
  const validReasons: PaymentReconciliationResult['reason'][] = ['matched', 'amount-mismatch', 'reference-mismatch', 'not-confirmed'];
  if (result.payment_id !== paymentId || typeof result.matched !== 'boolean' || !validReasons.includes(result.reason as PaymentReconciliationResult['reason'])) {
    throw new Error('The reconciliation service returned an invalid result. Apply migration 0007 and configure the server provider hook.');
  }
  if (result.matched !== (result.reason === 'matched')) {
    throw new Error('The reconciliation service returned an inconsistent result.');
  }
  return result as PaymentReconciliationResult;
}

export interface MobileMoneyPayment {
  payment_id: string;
  sale_id: string;
  amount: number;
  status: string;
  provider: string | null;
  provider_ref: string | null;
  reconciled_at: string | null;
  created_at: string;
  /** Why a hire purchase payment was taken back, or null. A reversed payment counts nowhere. */
  reversed: string | null;
  /** This belongs to a refund: money that goes out to the customer. Out only once it is confirmed. */
  paid_back: boolean;
}

/** What a payment is headed with. Only money that came in, or went out, may read as if it did. */
export function mobileMoneyState({ status, reversed, paid_back }: Pick<MobileMoneyPayment, 'status' | 'reversed' | 'paid_back'>): string {
  if (reversed !== null) return 'REVERSED, not counted';
  if (paid_back) return status === 'confirmed' ? 'PAID BACK to the customer' : `REFUND ${status.toUpperCase()}`;
  return status.toUpperCase();
}

export async function listMobileMoneyPayments(): Promise<MobileMoneyPayment[]> {
  const { data, error } = await client().from('payments')
    .select('payment_id,sale_id,amount,status,provider,provider_ref,reconciled_at,created_at,sales(kind),hire_purchase_receipts(hire_purchase_reversals(reason))')
    .eq('method', 'mobile_money').order('created_at', { ascending: false }).limit(500);
  if (error) throw new Error(`MoMo status query failed: ${error.message}`);
  type Row = Omit<MobileMoneyPayment, 'reversed' | 'paid_back'> & {
    sales: Embedded<{ kind: string }>;
    hire_purchase_receipts: Embedded<{ hire_purchase_reversals: Embedded<{ reason: string }> }>;
  };
  return ((data ?? []) as unknown as Row[]).map(({ sales, hire_purchase_receipts, ...payment }) => ({
    ...payment,
    reversed: single(single(hire_purchase_receipts)?.hire_purchase_reversals)?.reason ?? null,
    paid_back: single(sales)?.kind === 'refund',
  }));
}
