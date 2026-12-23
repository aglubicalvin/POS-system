import { afterEach, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import { listContractPayments, paymentLine, reversePayment, type ContractPayment } from '../src/lib/hire-purchase-payments';
import { listMobileMoneyPayments } from '../src/lib/phase43';
import { newRequestId } from '../src/lib/request-id';
import { setSupabaseClient } from '../src/lib/supabase';

/** A database that answers every question with `answer`, and notes what it was asked. */
function database(answer: { data?: unknown; error?: { message: string } }) {
  const asked: unknown[] = [];
  const reply = { data: answer.data ?? null, error: answer.error ?? null };
  const query: Record<string, unknown> = { then: (done: (value: typeof reply) => unknown) => Promise.resolve(reply).then(done) };
  for (const step of ['select', 'eq', 'order', 'limit']) {
    query[step] = (...args: unknown[]) => { asked.push([step, ...args]); return query; };
  }
  setSupabaseClient({
    from: (table: string) => { asked.push(['from', table]); return query; },
    rpc: (name: string, args: unknown) => { asked.push(['rpc', name, args]); return Promise.resolve(reply); },
  } as unknown as SupabaseClient);
  return asked;
}
afterEach(() => setSupabaseClient(null));

const cash: ContractPayment = {
  payment_id: 'p1', received_on: '2027-01-29', amount: 32_500, method: 'cash', reference: null, deposit: false, reversed: null, fromSalary: false,
};

describe('paymentLine', () => {
  it('shows the day, the amount and how the money came in', () => {
    expect(paymentLine(cash)).toBe('2027-01-29 · GHS 325.00 · cash');
    expect(paymentLine({ ...cash, method: 'mobile_money', reference: 'MM-1', deposit: true })).toBe('2027-01-29 · GHS 325.00 · deposit, MoMo MM-1');
    expect(paymentLine({ ...cash, method: 'bank_transfer', reference: 'T-7' })).toBe('2027-01-29 · GHS 325.00 · bank transfer T-7');
    expect(paymentLine({ ...cash, method: 'credit', fromSalary: true })).toBe('2027-01-29 · GHS 325.00 · off the salary');
  });

  it('says that a reversed payment does not count, and why', () => {
    expect(paymentLine({ ...cash, reversed: 'Typed in twice' })).toBe('2027-01-29 · GHS 325.00 · cash · REVERSED, not counted: Typed in twice');
  });
});

describe('listContractPayments', () => {
  it('knows the deposit, what came off the salary and what was reversed', async () => {
    const asked = database({
      data: [
        {
          payment_id: 'd', received_on: '2027-01-01', hire_purchase_reversals: { reason: 'Never came' },
          payments: { amount: '50000', method: 'mobile_money', provider: null, provider_ref: 'MM-9', idempotency_key: 'hp-deposit:c1' },
        },
        {
          payment_id: 'i', received_on: '2027-02-01', hire_purchase_reversals: null,
          payments: { amount: 32500, method: 'credit', provider: 'payroll', provider_ref: 'x', idempotency_key: 'hp-installment:1' },
        },
      ],
    });
    expect(await listContractPayments('c1')).toEqual([
      { payment_id: 'd', received_on: '2027-01-01', amount: 50_000, method: 'mobile_money', reference: 'MM-9', deposit: true, reversed: 'Never came', fromSalary: false },
      { payment_id: 'i', received_on: '2027-02-01', amount: 32_500, method: 'credit', reference: 'x', deposit: false, reversed: null, fromSalary: true },
    ]);
    expect(asked).toContainEqual(['from', 'hire_purchase_receipts']);
    expect(asked).toContainEqual(['eq', 'contract_id', 'c1']);
  });
});

describe('reversePayment', () => {
  const request = { requestId: '5d1c6d8e-51f4-4a3b-9e0c-3f6f0d9b2a11', paymentId: 'p1', reason: '  Typed in twice ' };

  it('sends the payment, the reason and the ID of the request', async () => {
    const asked = database({ data: {} });
    await reversePayment(request);
    expect(asked).toEqual([['rpc', 'admin_reverse_hp_payment', { p_request_id: request.requestId, p_payment_id: 'p1', p_reason: 'Typed in twice' }]]);
  });

  it('asks for a reason before any network call', async () => {
    const asked = database({ data: {} });
    await expect(reversePayment({ ...request, reason: ' x ' })).rejects.toThrow('Say why the payment is reversed.');
    expect(asked).toEqual([]);
  });

  it('passes on why the database refused', async () => {
    database({ error: { message: 'this payment is already reversed' } });
    await expect(reversePayment(request)).rejects.toThrow('this payment is already reversed');
  });
});

describe('listMobileMoneyPayments', () => {
  it('marks a reversed payment, so it is neither counted nor matched with a statement', async () => {
    const row = { payment_id: 'p', sale_id: 's', amount: 100, status: 'confirmed', provider: null, provider_ref: 'MM-1', reconciled_at: null, created_at: '2027-01-01T00:00:00Z' };
    database({
      data: [
        { ...row, hire_purchase_receipts: { hire_purchase_reversals: { reason: 'Wrong customer' } } },
        { ...row, hire_purchase_receipts: { hire_purchase_reversals: null } },
        { ...row, hire_purchase_receipts: null },
      ],
    });
    expect((await listMobileMoneyPayments()).map((payment) => payment.reversed)).toEqual(['Wrong customer', null, null]);
  });
});

describe('newRequestId', () => {
  it('makes a different UUID each time', () => {
    const ids = Array.from({ length: 1_000 }, newRequestId);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
