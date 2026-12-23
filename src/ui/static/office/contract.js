import { dayText, el, timeText, today } from '../shared/dom.js';
import { moneyLong } from '../shared/money.js';
import { ask, badge, facts, field, howItCame, input, methodText, moneyInput, openDialog, readMoney, saveForm, table } from './parts.js';
import { privateDetails } from './private-details.js';
import { percent } from './rate.js';

const owedOn = (instalment) => instalment.amount - instalment.paid_amount - instalment.waived_amount;

/** One contract: what was agreed, what came in and what is still owed. */
export async function contractPage(app, contractId) {
  const { connection } = app;
  const isAdmin = app.person.role === 'admin';
  const where = { contract_id: `eq.${contractId}` };
  const [[contract], instalments, receipts] = await Promise.all([
    connection.read('hire_purchase_overview', { where, order: 'contract_id' }),
    connection.read('hire_purchase_payments', { where, order: 'installment_no' }),
    connection.read('hire_purchase_receipts', {
      select: 'payment_id,received_on,recorded_at,payments(amount,method,provider_ref),hire_purchase_allocations(amount)',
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
      ['Deposit', moneyLong(contract.deposit)],
      ['From, to', `${dayText(contract.start_date)} to ${dayText(contract.end_date)}`],
    ]),
    isAdmin && isOpen && paymentForm(app, contract),
    el('h2', null, 'Instalments'),
    table('Instalments', instalmentColumns(isAdmin && isOpen && ((row) => openWaive(app, contract, row))), instalments, 'No instalments: it was paid at once.'),
    el('h2', null, 'Money received'),
    table('Money received', receiptColumns(contract, isAdmin), receipts, 'Nothing yet.'),
    privateDetails(app, contract),
  ];
}

function instalmentColumns(waive) {
  const state = (row) => {
    if (row.status !== 'pending') return row.status === 'paid' ? 'Paid' : `Waived: ${row.waived_reason}`;
    return row.due_date < today() ? el('span', { class: 'is-late' }, 'Late') : 'To pay';
  };
  return [
    { title: 'No.', number: true, cell: (row) => row.installment_no },
    { title: 'Due', cell: (row) => dayText(row.due_date) },
    { title: 'Amount', number: true, cell: (row) => moneyLong(row.amount) },
    { title: 'Paid', number: true, cell: (row) => moneyLong(row.paid_amount) },
    { title: 'Waived', number: true, cell: (row) => moneyLong(row.waived_amount) },
    { title: 'Still owed', number: true, cell: (row) => moneyLong(owedOn(row)) },
    { title: 'State', cell: state },
    ...(waive ? [{
      title: '',
      cell: (row) => owedOn(row) > 0 && el('button', { type: 'button', class: 'is-small', 'aria-label': `Waive instalment ${row.installment_no}`, onclick: () => waive(row) }, 'Waive'),
    }] : []),
  ];
}

/** Only admins may read how money came in, so a manager sees the amounts alone. */
function receiptColumns(contract, isAdmin) {
  const spread = (row) => row.hire_purchase_allocations.reduce((sum, part) => sum + part.amount, 0);
  return [
    { title: 'Received', cell: (row) => dayText(row.received_on) },
    { title: 'Amount', number: true, cell: (row) => moneyLong(row.payments?.amount ?? (spread(row) || contract.deposit)) },
    { title: 'For', cell: (row) => (row.hire_purchase_allocations.length ? 'Instalments' : 'Deposit') },
    ...(isAdmin ? [
      { title: 'Paid by', cell: (row) => row.payments && methodText(row.payments.method) },
      { title: 'Transaction number', cell: (row) => row.payments?.provider_ref },
    ] : []),
    { title: 'Recorded', cell: (row) => timeText(row.recorded_at) },
  ];
}

function paymentForm(app, contract) {
  const amount = moneyInput();
  const received = input('date', { value: today(), max: today(), min: contract.start_date });
  const came = howItCame();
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
        'A payment can\'t be taken back here, so check the amount first.',
      ],
      button: 'Record the payment',
    }),
    save: (id, payment) => app.connection.call('admin_record_hp_payment', { p_request_id: id, ...payment }),
    saved: (_, payment) => app.reload(`${moneyLong(payment.p_amount)} from ${contract.full_name} is recorded.`),
  }));
}

function openWaive(app, contract, instalment) {
  const reason = input('text', { maxlength: 200 });
  let saved = false;
  const dialog = openDialog(`Waive instalment ${instalment.installment_no}?`,
    el('p', null, `${contract.full_name} won't have to pay ${moneyLong(owedOn(instalment))}. It is never counted as money received, and it can't be undone here.`),
    saveForm({
      button: 'Waive it',
      fields: field('Why', reason, 'The activity log keeps this.'),
      read() {
        if (reason.value.trim().length < 3) throw new Error('Say why the instalment is waived.');
        return reason.value.trim();
      },
      save: (id, why) => app.connection.call('admin_waive_hp_installment', {
        p_request_id: id, p_installment_id: instalment.hp_payment_id, p_reason: why,
      }),
      saved() {
        saved = true;
        dialog.close();
      },
    }),
    el('button', { type: 'button', onclick: () => dialog.close() }, 'Go back'));
  // Whatever happened, the page shows what the database says now.
  dialog.addEventListener('close', () => app.reload(saved ? `Instalment ${instalment.installment_no} is waived.` : ''));
}
