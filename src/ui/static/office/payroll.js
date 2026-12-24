import { dayText, el, monthText, timeText, today } from '../shared/dom.js';
import { moneyLong, parseGhs, toGhsText } from '../shared/money.js';
import {
  ask, countOf, customerText, facts, field, formDialog, input, moneyInput, picker, readMoney, readReason, saveForm, table,
} from './parts.js';
import { importCard } from './payroll-import.js';

/**
 * One month's payroll deductions: what was due from whom, what the employer's report says,
 * and which of it has arrived in the bank. A line counts as money received only once an
 * admin records the bank transfer that brought it.
 */

/** What `state` in payroll_month_overview means. */
const STATES = {
  expected: 'Waiting for the report',
  missing: 'Not in the report',
  review: 'Needs a decision',
  matched: 'Matched, money not in yet',
  part_paid: 'Part paid',
  paid: 'Paid',
  nothing_due: 'Nothing due',
};

const add = (rows, column) => rows.reduce((sum, row) => sum + row[column], 0);

/** Months that nothing is due for, though nothing came off a salary for them: what settled them. */
async function settledBy(connection, people) {
  const ids = people.filter((row) => row.state === 'nothing_due').map((row) => row.deduction_id);
  const instalments = [];
  // A hundred at a time, so that the address doesn't get too long.
  for (let from = 0; from < ids.length; from += 100) {
    instalments.push(...await connection.read('hire_purchase_payments', {
      select: 'deduction_id,paid_amount,waived_amount,hire_purchase_allocations(amount,hire_purchase_receipts(payroll_line_id,recorded_by))',
      where: { deduction_id: `in.(${ids.slice(from, from + 100).join(',')})` }, order: 'hp_payment_id',
    }));
  }
  return new Map(ids.map((id) => {
    const mine = instalments.filter((instalment) => instalment.deduction_id === id);
    const money = mine.flatMap((instalment) => instalment.hire_purchase_allocations.map((part) => part.hire_purchase_receipts));
    const byReport = (receipt) => receipt.payroll_line_id !== null;
    // Only the old app didn't note who recorded it, and there an instalment was always paid by a deduction.
    const byOldApp = (receipt) => !byReport(receipt) && receipt.recorded_by === null;
    const paid = [
      money.some((receipt) => !byReport(receipt) && !byOldApp(receipt)) && 'by hand',
      money.some(byOldApp) && 'by a deduction recorded in the old app',
      money.some(byReport) && 'from another month\'s deduction',
    ].filter(Boolean).join(' and ');
    const waived = add(mine, 'waived_amount') > 0;
    const otherwise = waived ? 'Waived' : add(mine, 'paid_amount') > 0 ? 'Marked as paid in the old app' : STATES.nothing_due;
    return [id, paid ? `Paid ${paid}${waived ? ', the rest waived' : ''}` : otherwise];
  }));
}

/** As the database compares them: "00 123" is "123". */
const staffKey = (number) => number.replace(/\s/g, '').toUpperCase().replace(/^0+/, '');
const isSame = (one, other) => one.trim().toUpperCase() === other.trim().toUpperCase();

export async function payrollPage(app, asked) {
  const { connection } = app;
  const isAdmin = app.person.role === 'admin';
  const thisMonth = today().slice(0, 7);
  const isChosen = /^\d{4}-(0[1-9]|1[0-2])$/.test(asked ?? '');
  const month = isChosen ? asked : thisMonth;
  const where = { deduction_month: `eq.${month}` };
  const [people, reports, booked, takenBack] = await Promise.all([
    connection.read('payroll_month_overview', { where, order: 'full_name,deduction_id' }),
    connection.read('payroll_reports', { where, order: 'imported_at,report_id' }),
    connection.read('payroll_receipts', { order: 'recorded_at,request_id' }),
    connection.read('payroll_take_backs', { order: 'taken_back_at,request_id' }),
  ]);
  const all = reports.length === 0 ? [] : await connection.read('payroll_report_lines', {
    select: '*,customers(full_name)', where: { report_id: `in.(${reports.map((r) => r.report_id).join(',')})` }, order: 'staff_number,line_id',
  });
  const settled = await settledBy(connection, people);
  const current = reports.filter((report) => !report.discarded_at);
  const lines = current.flatMap((report) => all.filter((line) => line.report_id === report.report_id)
    .map((line) => ({ ...line, file: report.file_name ?? timeText(report.imported_at) })));
  const of = (...states) => lines.filter((line) => states.includes(line.state));
  const [review, matched, done] = [of('review'), of('matched'), of('paid', 'set_aside')];
  // A receipt's total stays as it was recorded; what was taken back since doesn't count.
  const receipts = booked.map((receipt) => ({
    ...receipt, total: receipt.total - add(takenBack.filter((back) => back.receipt_id === receipt.request_id), 'amount'),
  }));
  const isOf = (receipt) => (line) => line.receipt_id === receipt.request_id
    || takenBack.some((back) => back.line_id === line.line_id && back.receipt_id === receipt.request_id);
  // Also those of a discarded report: its money was taken back, but the whole amount may still be wrong.
  const transfers = receipts.filter((receipt) => all.some(isOf(receipt)));

  const chosen = input('month', { value: month, max: thisMonth, onchange: () => chosen.value && app.go(`payroll/${chosen.value}`) });
  const count = { text: 'Count it', act: (line) => countIt(app, line, lines) };
  const aside = { text: 'Set aside', act: (line) => setAside(app, line) };
  const back = { text: 'Take back', act: (line) => takeBack(app, line) };
  const note = { text: 'Add a note', act: (line) => addNote(app, line) };

  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Payroll deductions'), field('Month', chosen)),
    facts([
      ['Received', el('strong', null, moneyLong(add(people, 'received_amount')))],
      ['Still due', el('strong', null, moneyLong(add(people, 'due')))],
      ['Matched, money not in yet', moneyLong(add(matched, 'amount'))],
      ['Lines that need a decision', review.length],
    ]),
    review.length > 0 && [
      el('h2', null, 'Needs a decision'),
      table('Needs a decision', [
        ...LINE,
        { title: 'Why', long: true, cell: (line) => [line.reason, line.note && `Note: ${line.note}`].filter(Boolean).join('. ') },
        buttons(() => (isAdmin ? [count, aside] : [note])),
      ], review, ''),
    ],
    matched.length > 0 && [
      el('h2', null, 'Matched, money not in yet'),
      isAdmin ? moneyForm(app, month, matched, receipts, buttons(() => [aside])) : table('Matched lines', LINE, matched, ''),
    ],
    isAdmin && (isChosen ? importCard(app, month, people, matched) : askMonth(app, thisMonth)),
    el('h2', null, `Due in ${monthText(month)}`),
    el('p', null, 'Received is what came off the salary for this month, also when some of it paid another month.'),
    table('Due this month', [
      { title: 'Staff no.', cell: (row) => row.staff_number },
      { title: 'Name', cell: (row) => el('a', { href: `#customer/${row.customer_id}` }, row.full_name) },
      { title: 'Company', cell: (row) => row.company },
      { title: 'Deduction', number: true, cell: (row) => moneyLong(row.amount) },
      { title: 'Still due', number: true, cell: (row) => moneyLong(row.due) },
      { title: 'Received', number: true, cell: (row) => moneyLong(row.received_amount) },
      { title: 'State', cell: (row) => settled.get(row.deduction_id) ?? STATES[row.state] ?? row.state },
    ], people, 'No instalment is due in this month.'),
    transfers.length > 0 && [
      el('h2', null, 'Bank transfers'),
      table('Bank transfers', [
        { title: 'Transaction number', cell: (row) => row.reference },
        { title: 'Received', cell: (row) => dayText(row.received_on) },
        { title: 'For this list', number: true, cell: (row) => moneyLong(row.total) },
        { title: 'Whole transfer', number: true, cell: (row) => moneyLong(row.transfer_total) },
        ...(isAdmin ? [{ title: '', cell: (row) => small('Correct', row.reference, () => correct(app, row)) }] : []),
      ], transfers, ''),
    ],
    done.length > 0 && [
      el('h2', null, 'Received or set aside'),
      table('Received or set aside', [
        ...LINE,
        { title: 'State', long: true, cell: (line) => (line.state === 'paid' ? 'Received' : `Set aside: ${line.note ?? line.reason}`) },
        ...(isAdmin ? [buttons((line) => [line.state === 'paid' ? back : count])] : []),
      ], done, ''),
    ],
    reports.length > 0 && [
      el('h2', null, 'Imported reports'),
      table('Imported reports', [
        { title: 'File', cell: (row) => row.file_name },
        { title: 'Imported', cell: (row) => timeText(row.imported_at) },
        { title: 'Lines', number: true, cell: (row) => all.filter((line) => line.report_id === row.report_id).length },
        {
          title: '',
          long: true,
          cell: (row) => (row.discarded_at ? `Discarded: ${row.discard_reason}` : isAdmin && small('Discard', row.file_name, () => discard(app, row), 'is-danger')),
        },
      ], reports, ''),
    ],
  ];
}

const LINE = [
  { title: 'Staff no.', cell: (line) => line.staff_number },
  { title: 'Name in the report', cell: (line) => line.full_name },
  { title: 'Our customer', cell: (line) => line.customers?.full_name },
  { title: 'Deducted', number: true, cell: (line) => moneyLong(line.amount) },
  { title: 'Report', cell: (line) => line.file },
];

const small = (text, about, act, css = '') => el('button', { type: 'button', class: `is-small ${css}`, 'aria-label': `${text}: ${about}`, onclick: act }, text);
const buttons = (choicesOf) => ({
  title: '',
  cell: (line) => el('div', { class: 'office-buttons' }, choicesOf(line).map(({ text, act }) => small(text, line.staff_number, () => act(line)))),
});

const readWhole = (whole) => {
  const total = readMoney(whole, 'the whole transfer');
  if (total === 0) throw new Error('Enter the whole amount of the transfer, as the bank shows it.');
  return total;
};

/** On the first days of a month everybody has last month's report in hand, so no month is filled in. */
function askMonth(app, thisMonth) {
  const month = input('month', { max: thisMonth, onchange: () => month.value && app.go(`payroll/${month.value}`) });
  return el('section', { class: 'office-card' }, el('h2', null, 'Import the employer\'s report'), field('Month of the report', month));
}

/** Records the bank transfer that paid these lines, or some of them. */
function moneyForm(app, month, lines, receipts, more) {
  const ticks = new Map(lines.map((line) => [line, input('checkbox', { checked: true, 'aria-label': `${line.staff_number}: ${moneyLong(line.amount)} came in` })]));
  const chosen = () => lines.filter((line) => ticks.get(line).checked);
  const reference = input('text', { maxlength: 64 });
  const whole = moneyInput();
  const received = input('date', { value: today(), max: today(), min: `${month}-01` });
  const seen = input('checkbox');
  const sums = el('p', { 'aria-live': 'polite' });
  const usedBefore = () => receipts.filter((receipt) => isSame(receipt.reference, reference.value));

  function work() {
    const [total, used, came] = [add(chosen(), 'amount'), add(usedBefore(), 'total'), parseGhs(whole.value)];
    const rest = came === null ? null : came - used - total;
    sums.textContent = [
      `${countOf(chosen().length, 'line')}, ${moneyLong(total)}.`,
      used > 0 && `Payroll lists used ${moneyLong(used)} of this transfer before.`,
      rest > 0 && `${moneyLong(rest)} of the transfer is on no payroll list yet.`,
      rest < 0 && `That is ${moneyLong(-rest)} more than is left of the transfer.`,
    ].filter(Boolean).join(' ');
  }
  reference.addEventListener('change', () => {
    const [before] = usedBefore();
    if (before && !whole.value.trim()) whole.value = toGhsText(before.transfer_total);
  });

  const form = saveForm({
    button: 'Record this money',
    fields: [
      table('Matched lines', [{ title: 'Came in', cell: (line) => ticks.get(line) }, ...LINE, more], lines, ''),
      sums,
      el('div', { class: 'office-fields' },
        field('Bank\'s transaction number', reference),
        field('Whole transfer in GHS', whole, 'As the bank shows it, also when it pays more than these lines.'),
        field('Received on', received),
        el('label', { class: 'office-tick' }, seen, el('span', null, 'I have seen this money in the account'))),
    ],
    read() {
      const paid = chosen();
      if (paid.length === 0) throw new Error('Tick the lines that this transfer paid.');
      if (!reference.value.trim()) throw new Error('Enter the bank\'s transaction number.');
      const total = readWhole(whole);
      if (!received.value) throw new Error('Choose the day the money came in.');
      if (!seen.checked) throw new Error('Look in the account first, then tick that you have seen the money there.');
      return { p_line_ids: paid.map((line) => line.line_id), p_received_on: received.value, p_reference: reference.value.trim(), p_transfer_total: total };
    },
    check: (sent) => ask({
      title: `Record ${moneyLong(add(chosen(), 'amount'))} from ${countOf(chosen().length, 'line')}?`,
      lines: [
        `Transfer ${sent.p_reference} of ${moneyLong(sent.p_transfer_total)}, received on ${dayText(sent.p_received_on)}.`,
        'Check the amounts first. A wrong line can be taken back later, with a reason.',
      ],
      button: 'Record this money',
    }),
    save: (id, sent) => app.connection.call('admin_mark_payroll_paid', { p_request_id: id, ...sent }),
    saved: (answer, sent) => app.reload(`${moneyLong(answer.total)} from payroll is recorded.${
      answer.left > 0 ? ` ${moneyLong(answer.left)} of transfer ${sent.p_reference} is left.` : ''}`),
  });
  form.addEventListener('input', work);
  form.addEventListener('change', work);
  work();
  return form;
}

/** Counts a line for a customer's month, whatever the report said about it. */
async function countIt(app, line, lines) {
  let customers;
  try {
    customers = await app.connection.read('customers', { select: 'customer_id,full_name,staff_number,company,phone', order: 'full_name,customer_id' });
  } catch (error) {
    return app.fail(error);
  }
  const who = picker(customers, customerText, customers.find((c) => c.customer_id === line.customer_id));
  const why = input('text', { maxlength: 200 });
  // Another report's line for the same person is the same money: the database lets only one count.
  const replaced = el('p', { 'aria-live': 'polite' });
  const work = () => {
    const others = lines.filter((other) => other.state === 'matched' && other.report_id !== line.report_id
      && (staffKey(other.staff_number) === staffKey(line.staff_number) || other.customer_id === who.current()?.customer_id));
    replaced.textContent = others.length ? `It takes the place of ${others.map((other) => `${moneyLong(other.amount)} from ${other.file}`).join(' and ')}.` : '';
  };
  who.input.addEventListener('input', work);
  work();
  formDialog(app, {
    title: `Count ${moneyLong(line.amount)} of staff number ${line.staff_number}?`,
    lines: [line.reason && `It waits because: ${line.reason}.`, line.note && `Note: ${line.note}.`, 'No money is recorded yet: that is the next step.'],
    fields: [field('Customer', who.input), replaced, field('Why', why, 'The activity log keeps this.')],
    button: 'Count it',
    read: () => ({ customer: who.chosen('Choose the customer from the list.'), note: readReason(why, 'Say why it counts.') }),
    save: (_, { customer, note }) => app.connection.call('admin_resolve_payroll_line', {
      p_line_id: line.line_id, p_count_it: true, p_note: note, p_customer_id: customer.customer_id,
    }),
    saved: (_, { customer }) => `${moneyLong(line.amount)} counts for ${customer.full_name}.`,
  });
}

/** A dialog that only asks why. */
function reasonDialog(app, { title, lines, button, label = 'Why', what, save, saved }) {
  const why = input('text', { maxlength: 200 });
  formDialog(app, { title, lines, button, fields: field(label, why, 'The activity log keeps this.'), read: () => readReason(why, what), save, saved: () => saved });
}

const setAside = (app, line) => reasonDialog(app, {
  title: `Set aside ${moneyLong(line.amount)} of staff number ${line.staff_number}?`,
  lines: ['It won\'t count for anybody. What is due stays due.'],
  button: 'Set aside', what: 'Say why it doesn\'t count.',
  save: (_, note) => app.connection.call('admin_resolve_payroll_line', { p_line_id: line.line_id, p_count_it: false, p_note: note }),
  saved: `The line of staff number ${line.staff_number} is set aside.`,
});

/** The money was recorded by mistake: another line, another month, or it never came. */
const takeBack = (app, line) => reasonDialog(app, {
  title: `Take back ${moneyLong(line.amount)} of staff number ${line.staff_number}?`,
  lines: ['All payments that this line made stop counting. What it paid is owed again, and the line waits for a decision.'],
  button: 'Take it back', what: 'Say why the money is taken back.',
  // The receipt this page shows goes along, so money that was recorded since is never taken back.
  save: (id, reason) => app.connection.call('admin_take_back_payroll_line', {
    p_request_id: id, p_line_id: line.line_id, p_receipt_id: line.receipt_id, p_reason: reason,
  }),
  saved: `${moneyLong(line.amount)} of staff number ${line.staff_number} is taken back.`,
});

const addNote = (app, line) => reasonDialog(app, {
  title: `A note on staff number ${line.staff_number}`,
  button: 'Save the note', label: 'Note', what: 'Write the note first.',
  save: (_, note) => app.connection.call('office_note_payroll_line', { p_line_id: line.line_id, p_note: note }),
  saved: 'The note is saved.',
});

const discard = (app, report) => reasonDialog(app, {
  title: `Discard ${report.file_name ?? 'this report'}?`,
  lines: ['For the wrong file or the wrong month. None of its lines count then.'],
  button: 'Discard', what: 'Say why the report is discarded.',
  save: (_, reason) => app.connection.call('admin_discard_payroll_report', { p_report_id: report.report_id, p_reason: reason }),
  saved: 'The report is discarded.',
});

/** The whole amount of a transfer was typed wrong. */
function correct(app, receipt) {
  const [whole, why] = [moneyInput({ value: toGhsText(receipt.transfer_total) }), input('text', { maxlength: 200 })];
  formDialog(app, {
    title: `Correct transfer ${receipt.reference}`,
    lines: [`It is recorded with ${moneyLong(receipt.transfer_total)}. What the customers paid stays as it is.`],
    fields: [field('Whole transfer in GHS', whole, 'As the bank shows it.'), field('Why', why, 'The activity log keeps this.')],
    button: 'Correct it',
    read: () => ({ total: readWhole(whole), reason: readReason(why, 'Say why it is corrected.') }),
    // The amount this page showed goes along, so somebody else's correction is never undone.
    save: (id, { total, reason }) => app.connection.call('admin_correct_payroll_transfer', {
      p_request_id: id, p_reference: receipt.reference, p_from: receipt.transfer_total, p_transfer_total: total, p_reason: reason,
    }),
    saved: (_, { total }) => `Transfer ${receipt.reference} is recorded with ${moneyLong(total)}.`,
  });
}
