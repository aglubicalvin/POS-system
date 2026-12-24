import { dayText, el, timeText, today } from '../shared/dom.js';
import { moneyLong } from '../shared/money.js';
import { ask, badge, facts, field, formDialog, howItCame, input, methodText, moneyInput, readMoney, readReason, saveForm, table } from '../shared/parts.js';
import { privateDetails } from './private-details.js';
import { percent } from './rate.js';

const owedOn = (instalment) => instalment.amount - instalment.paid_amount - instalment.waived_amount;
/** Instalment 0 is a deposit that was reversed: it is owed again. */
const nameOf = (instalment) => (instalment.installment_no === 0 ? 'Deposit' : `Instalment ${instalment.installment_no}`);

/** One contract: what was agreed, what came in and what is still owed. */
export async function contractPage(app, contractId) {
  const { connection } = app;
  const isAdmin = app.person.role === 'admin';
  const where = { contract_id: `eq.${contractId}` };
  const [[contract], instalments, receipts] = await Promise.all([
    connection.read('hire_purchase_overview', { where, order: 'contract_id' }),
    connection.read('hire_purchase_payments', { where, order: 'installment_no' }),
    connection.read('hire_purchase_receipts', {
      select: 'payment_id,received_on,recorded_at,payments(amount,method,provider,provider_ref),hire_purchase_allocations(amount),'
        + 'hire_purchase_reversals(amount,was_deposit,reason)',
      where, order: 'received_on,recorded_at,payment_id',
    }),
  ]);
  if (!contract) throw new Error('This contract does not exist.');
  const isOpen = ['active', 'defaulted'].includes(contract.status);

  return [
    el('p', null, el('a', { href: '#contracts' }, '← All contracts')),
    el('div', { class: 'office-head' }, el('h1', null, `${contract.full_name}: ${contract.product_name}`), badge(contract.display_status)),
    facts([
      ['Still owed', el('strong', null, moneyLong(contract.remaining_balance))],
      ['Next due', contract.next_due_date && `${dayText(contract.next_due_date)}: ${moneyLong(contract.next_due_amount)}`],
      ['Staff no.', contract.staff_number],
      ['Company', contract.company],
      ['Telephone', contract.phone],
      ['Item', [contract.product_name, contract.brand].filter(Boolean).join(', ')],
      ['Price', `${contract.quantity} × ${moneyLong(contract.retail_price)}`],
      ['Tax on the price', moneyLong(contract.tax_amount)],
      [`Interest (${percent(contract.monthly_rate_bp)} a month × ${contract.duration_months} months)`, moneyLong(contract.interest_amount)],
      ['Total', moneyLong(contract.total_amount)],
      ['Deposit', `${moneyLong(contract.deposit)}${contract.deposit_reversed ? ', reversed' : ''}`],
      ['From, to', `${dayText(contract.start_date)} to ${dayText(contract.end_date)}`],
    ]),
    isAdmin && isOpen && paymentForm(app, contract),
    el('h2', null, 'Instalments'),
    table('Instalments', instalmentColumns(isAdmin && isOpen && ((row) => openWaive(app, contract, row))), instalments, 'No instalments: it was paid at once.'),
    el('h2', null, 'Money received'),
    table('Money received', receiptColumns(app, contract), receipts, 'Nothing yet.'),
    privateDetails(app, contract),
  ];
}

function instalmentColumns(waive) {
  const state = (row) => {
    if (row.status !== 'pending') return row.status === 'paid' ? 'Paid' : `Waived: ${row.waived_reason}`;
    return row.due_date < today() ? el('span', { class: 'is-late' }, 'Late') : 'To pay';
  };
  return [
    { title: 'No.', number: true, cell: (row) => row.installment_no || 'Deposit' },
    { title: 'Due', cell: (row) => dayText(row.due_date) },
    { title: 'Amount', number: true, cell: (row) => moneyLong(row.amount) },
    { title: 'Paid', number: true, cell: (row) => moneyLong(row.paid_amount) },
    { title: 'Waived', number: true, cell: (row) => moneyLong(row.waived_amount) },
    { title: 'Still owed', number: true, cell: (row) => moneyLong(owedOn(row)) },
    { title: 'State', cell: state },
    ...(waive ? [{
      title: '',
      cell: (row) => owedOn(row) > 0 && el('button', { type: 'button', class: 'is-small', 'aria-label': `Waive ${nameOf(row).toLowerCase()}`, onclick: () => waive(row) }, 'Waive'),
    }] : []),
  ];
}

/** Only admins may read how money came in, so a manager sees the amounts alone. */
function receiptColumns(app, contract) {
  const isAdmin = app.person.role === 'admin';
  // The database gives at most one, as a row or in a list.
  const reversal = (row) => [row.hire_purchase_reversals].flat()[0];
  const spread = (row) => row.hire_purchase_allocations.reduce((sum, part) => sum + part.amount, 0);
  const amount = (row) => moneyLong(reversal(row)?.amount ?? row.payments?.amount ?? (spread(row) || contract.deposit));
  const isDeposit = (row) => reversal(row)?.was_deposit ?? row.hire_purchase_allocations.length === 0;
  const offSalary = (row) => row.payments?.method === 'payroll_deduction' || row.payments?.provider === 'payroll';
  return [
    { title: 'Received', cell: (row) => dayText(row.received_on) },
    { title: 'Amount', number: true, cell: amount },
    { title: 'For', cell: (row) => (isDeposit(row) ? 'Deposit' : 'Instalments') },
    ...(isAdmin ? [
      { title: 'Paid by', cell: (row) => row.payments && (offSalary(row) ? 'Payroll deduction' : methodText(row.payments.method)) },
      { title: 'Transaction number', cell: (row) => row.payments?.provider_ref },
    ] : []),
    { title: 'Recorded', cell: (row) => timeText(row.recorded_at) },
    {
      title: '',
      cell(row) {
        if (reversal(row)) return el('span', { class: 'is-late' }, `Reversed, not counted: ${reversal(row).reason}`);
        if (!isAdmin || offSalary(row) || contract.status === 'cancelled') return null;
        const reverse = () => openReversal(app, contract, row, amount(row));
        return el('button', { type: 'button', class: 'is-small', 'aria-label': `Reverse ${amount(row)}`, onclick: reverse }, 'Reverse');
      },
    },
  ];
}

function paymentForm(app, contract) {
  const amount = moneyInput();
  const received = input('date', { value: today(), max: today(), min: contract.start_date });
  const came = howItCame(amount);
  return el('section', { class: 'office-card' }, el('h2', null, 'Record a payment'), saveForm({
    button: 'Record the payment',
    fields: el('div', { class: 'office-fields' },
      field('Amount in GHS', amount, `Next due: ${moneyLong(contract.next_due_amount)}. The oldest instalment is paid first.`),
      field('Received on', received), came.fields),
    read() {
      const p_amount = readMoney(amount, 'the amount');
      if (p_amount === 0) throw new Error('Enter the amount that came in.');
      if (!received.value) throw new Error('Choose the day the money came in.');
      const { method, reference } = came.read();
      return { p_contract_id: contract.contract_id, p_amount, p_method: method, p_reference: reference, p_received_on: received.value };
    },
    check: (payment) => ask({
      title: `Record ${moneyLong(payment.p_amount)} from ${contract.full_name}?`,
      lines: [
        `${methodText(payment.p_method)}${payment.p_reference ? `, ${payment.p_reference}` : ''}, received on ${dayText(payment.p_received_on)}.`,
        'A wrong payment can be reversed, but it stays in the list. Check the amount first.',
      ],
      button: 'Record the payment',
    }),
    save: (id, payment) => app.connection.call('admin_record_hp_payment', { p_request_id: id, ...payment }),
    saved: (_, payment) => app.reload(`${moneyLong(payment.p_amount)} from ${contract.full_name} is recorded.`),
  }));
}

function openWaive(app, contract, instalment) {
  const reason = input('text', { maxlength: 200 });
  formDialog(app, {
    title: `Waive ${nameOf(instalment).toLowerCase()}?`,
    lines: [`${contract.full_name} won't have to pay ${moneyLong(owedOn(instalment))}. It is never counted as money received, and it can't be undone here.`],
    button: 'Waive it',
    fields: field('Why', reason, 'The activity log keeps this.'),
    read: () => readReason(reason, 'Say why the instalment is waived.'),
    save: (id, why) => app.connection.call('admin_waive_hp_installment', {
      p_request_id: id, p_installment_id: instalment.hp_payment_id, p_reason: why,
    }),
    saved: () => `${nameOf(instalment)} is waived.`,
  });
}

/** Takes back money that never came or was typed in wrongly. */
function openReversal(app, contract, receipt, amount) {
  const reason = input('text', { maxlength: 200 });
  formDialog(app, {
    title: `Reverse ${amount}?`,
    lines: [`For money that never came or was typed in wrongly. It stays in the list but no longer counts, and ${contract.full_name} owes it again. This can't be undone.`],
    button: 'Reverse it',
    fields: field('Why', reason, 'The activity log keeps this.'),
    read: () => readReason(reason, 'Say why the payment is reversed.'),
    save: (id, why) => app.connection.call('admin_reverse_hp_payment', { p_request_id: id, p_payment_id: receipt.payment_id, p_reason: why }),
    saved: () => `${amount} is reversed.`,
  });
}
