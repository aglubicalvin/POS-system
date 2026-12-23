import { el } from './dom.js';
import { moneyLong } from './money.js';
import { facts, table } from './parts.js';

/** What `state` in payroll_month_overview means. */
const STATES = {
  expected: 'Waiting for the report',
  missing: 'Not in the report',
  review: 'Needs a decision',
  matched: 'Matched, money not in yet',
  part_paid: 'Part paid',
  paid: 'Paid',
  nothing_due: 'Nothing due: already paid or waived',
};

const add = (rows, column) => rows.reduce((sum, row) => sum + row[column], 0);

/** What one month's payroll brought in and what it still owes. `more` are other facts about that month. */
export const payrollSums = (rows, more = []) => facts([
  ['Received', el('strong', null, moneyLong(add(rows, 'received_amount')))],
  ['Still due', el('strong', null, moneyLong(add(rows, 'due')))],
  ...more,
]);

/**
 * What is due from whom in one month. The office pages and the till show the same list.
 * `name` is what the second column holds, such as a link. `settled` says how a month that
 * nothing is due for was settled; the till's copy doesn't know that.
 */
export const payrollTable = (rows, name, settled = () => null) => [
  el('p', null, 'Received is what came off the salary for this month, also when some of it paid another month.'),
  table('Due this month', [
    { title: 'Staff no.', cell: (row) => row.staff_number },
    { title: 'Name', cell: name },
    { title: 'Company', cell: (row) => row.company },
    { title: 'Deduction', number: true, cell: (row) => moneyLong(row.amount) },
    { title: 'Still due', number: true, cell: (row) => moneyLong(row.due) },
    { title: 'Received', number: true, cell: (row) => moneyLong(row.received_amount) },
    { title: 'State', long: true, cell: (row) => settled(row) ?? STATES[row.state] ?? row.state },
  ], rows, 'No instalment is due in this month.'),
];
