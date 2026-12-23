import { getSupabaseClient } from './supabase';
import { formatPeso } from './summary';

/** Money that was written down for one contract, the deposit included. */
export interface ContractPayment {
  payment_id: string;
  received_on: string;
  amount: number;
  method: string;
  reference: string | null;
  deposit: boolean;
  /** Why it was taken back, or null. A reversed payment counts nowhere. */
  reversed: string | null;
  /** Taken off the salary by the employer. It can't be reversed here. */
  fromSalary: boolean;
}

interface Row {
  payment_id: string;
  received_on: string;
  payments: Embedded<{ amount: number | string; method: string; provider: string | null; provider_ref: string | null; idempotency_key: string }>;
  hire_purchase_reversals: Embedded<{ reason: string }>;
}

/** What the database sends for a row that belongs to another: the row itself, or a list of at most one. */
export type Embedded<T> = T | T[] | null;
export function single<T>(value: Embedded<T> | undefined): T | null {
  return (Array.isArray(value) ? value[0] : value) ?? null;
}

const HOW: Record<string, string> = { cash: 'cash', mobile_money: 'MoMo', card: 'card', bank_transfer: 'bank transfer' };

export async function listContractPayments(contractId: string): Promise<ContractPayment[]> {
  const { data, error } = await getSupabaseClient().from('hire_purchase_receipts')
    .select('payment_id,received_on,payments(amount,method,provider,provider_ref,idempotency_key),hire_purchase_reversals(reason)')
    .eq('contract_id', contractId).order('recorded_at');
  if (error) throw new Error(`payments query failed: ${error.message}`);
  return ((data ?? []) as unknown as Row[]).map((row) => {
    const payment = single(row.payments);
    if (!payment) throw new Error('a payment of this contract could not be read');
    return {
      payment_id: row.payment_id,
      received_on: row.received_on,
      amount: Number(payment.amount),
      method: payment.method,
      reference: payment.provider_ref,
      deposit: payment.idempotency_key === `hp-deposit:${contractId}`,
      reversed: single(row.hire_purchase_reversals)?.reason ?? null,
      fromSalary: payment.method === 'payroll_deduction' || payment.provider === 'payroll',
    };
  });
}

export function paymentLine(payment: ContractPayment): string {
  const how = payment.fromSalary
    ? 'off the salary'
    : [HOW[payment.method] ?? payment.method, payment.reference].filter(Boolean).join(' ');
  const line = `${payment.received_on} · ${formatPeso(payment.amount)} · ${payment.deposit ? 'deposit, ' : ''}${how}`;
  return payment.reversed === null ? line : `${line} · REVERSED, not counted: ${payment.reversed}`;
}

/**
 * Takes back a payment that never came or was typed in wrongly. The database keeps the
 * payment, makes what it had paid owed again, and logs who did it and why. The same
 * `requestId` sent again does nothing more.
 */
export async function reversePayment(input: { requestId: string; paymentId: string; reason: string }): Promise<void> {
  const reason = input.reason.trim();
  if (reason.length < 3) throw new Error('Say why the payment is reversed.');
  const { error } = await getSupabaseClient().rpc('admin_reverse_hp_payment', {
    p_request_id: input.requestId,
    p_payment_id: input.paymentId,
    p_reason: reason,
  });
  if (error) throw new Error(error.message);
}
