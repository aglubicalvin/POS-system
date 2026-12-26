import { describe, expect, it } from 'vitest';
import {
  contractCountdown,
  depositLine,
  installmentLine,
  mobileMoneyState,
  payrollLine,
  updatePaymentReconciliation,
} from '../src/lib/phase43';

describe('contractCountdown', () => {
  it('counts down to the end date in whole UTC days', () => {
    expect(contractCountdown('2026-03-23', 'active', new Date(2026, 2, 22))).toEqual({ label: '1 days left', overdue: false });
  });

  it('marks overdue when the end date has passed', () => {
    expect(contractCountdown('2026-03-21', 'active', new Date(2026, 2, 22))).toEqual({ label: '1 days overdue', overdue: true });
  });

  it('returns the raw status and no overdue flag for non-active contracts', () => {
    expect(contractCountdown('2026-03-23', 'completed', new Date(2026, 2, 22))).toEqual({ label: 'completed', overdue: false });
  });

  it('handles a missing end date on an active contract', () => {
    expect(contractCountdown(null, 'active', new Date(2026, 2, 22))).toEqual({ label: 'No end date', overdue: false });
  });
});

describe('installmentLine', () => {
  const row = { installment_no: 1, due_date: '2027-01-29', amount: 107_500, paid_amount: 0, waived_amount: 0, status: 'pending' };

  it('shows an untouched or fully paid installment with its status', () => {
    expect(installmentLine(row)).toBe('2027-01-29 · GHS 1,075.00 · pending');
    expect(installmentLine({ ...row, paid_amount: 107_500, status: 'paid' })).toBe('2027-01-29 · GHS 1,075.00 · paid');
  });

  it('shows what a part payment leaves, to the pesewa', () => {
    expect(installmentLine({ ...row, paid_amount: 107_499 })).toBe('2027-01-29 · GHS 1,075.00 · GHS 1,074.99 paid, GHS 0.01 to go');
  });

  it('keeps what was waived apart from what was paid', () => {
    expect(installmentLine({ ...row, paid_amount: 500, waived_amount: 107_000, status: 'waived' }))
      .toBe('2027-01-29 · GHS 1,075.00 · GHS 5.00 paid, GHS 1,070.00 waived');
  });

  it('says when a reversed deposit is what is owed', () => {
    expect(installmentLine({ ...row, installment_no: 0 })).toBe('2027-01-29 · deposit GHS 1,075.00 · pending');
  });
});

describe('depositLine', () => {
  it('never shows a reversed deposit as money that came in', () => {
    expect(depositLine({ deposit: 50_000, deposit_reversed: false })).toBe('Deposit GHS 500.00');
    expect(depositLine({ deposit: 50_000, deposit_reversed: true })).toBe('Deposit GHS 500.00 reversed, owed again');
  });
});

describe('mobileMoneyState', () => {
  const payment = { status: 'confirmed', reversed: null, paid_back: false };

  it('never shows money that went out, or was reversed, as money that came in', () => {
    expect(mobileMoneyState(payment)).toBe('CONFIRMED');
    expect(mobileMoneyState({ ...payment, paid_back: true })).toBe('PAID BACK to the customer');
    expect(mobileMoneyState({ ...payment, paid_back: true, status: 'pending' })).toBe('REFUND PENDING');
    expect(mobileMoneyState({ ...payment, paid_back: true, status: 'failed' })).toBe('REFUND FAILED');
    expect(mobileMoneyState({ ...payment, reversed: 'Typed twice' })).toBe('REVERSED, not counted');
  });
});

describe('payrollLine', () => {
  const row = { staff_number: 'S-1', amount: 32_500, due: 32_500, received_amount: 0, state: 'expected' as const };

  it('shows what is still due, not what was planned, once some of it came in or was waived', () => {
    expect(payrollLine(row)).toBe('Staff #: S-1 · GHS 325.00 due · no report yet');
    expect(payrollLine({ ...row, due: 12_500, received_amount: 20_000, state: 'part_paid' }))
      .toBe('Staff #: S-1 · GHS 200.00 received · GHS 125.00 due · part paid');
    expect(payrollLine({ ...row, due: 0, received_amount: 32_500, state: 'paid' }))
      .toBe('Staff #: S-1 · GHS 325.00 received · GHS 0.00 due · paid');
    expect(payrollLine({ ...row, due: 0, state: 'nothing_due' })).toBe('Staff #: S-1 · GHS 0.00 due · nothing due');
  });

  it('never calls a matched line received', () => {
    expect(payrollLine({ ...row, staff_number: null, state: 'matched' }))
      .toBe('Staff #: — · GHS 325.00 due · in the report, money not recorded yet');
  });
});

describe('updatePaymentReconciliation validation', () => {
  it('rejects empty ids or references before any network call', async () => {
    await expect(updatePaymentReconciliation('  ', 'ref', 100)).rejects.toThrow('Provide a payment, provider reference and positive amount in pesewas.');
    await expect(updatePaymentReconciliation('p1', '', 100)).rejects.toThrow('Provide a payment, provider reference and positive amount in pesewas.');
  });

  it('rejects non-positive or non-integer amounts before any network call', async () => {
    await expect(updatePaymentReconciliation('p1', 'ref', 0)).rejects.toThrow('Provide a payment, provider reference and positive amount in pesewas.');
    await expect(updatePaymentReconciliation('p1', 'ref', 10.5)).rejects.toThrow('Provide a payment, provider reference and positive amount in pesewas.');
  });
});
