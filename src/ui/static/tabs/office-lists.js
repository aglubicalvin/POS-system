import { contractList } from '../shared/contract-list.js';
import { el, fill, monthText, timeText, today } from '../shared/dom.js';
import { field } from '../shared/parts.js';
import { payrollSums, payrollTable } from '../shared/payroll-list.js';
import { ask } from './till.js';

const from = (at, otherwise) => (at
  ? el('p', { class: 'till-muted' }, `As the office had it on ${timeText(at)}. ${otherwise}`)
  : el('p', { class: 'till-notice' }, 'There is no list yet. It comes with the first sync.'));

/** The hire purchase contracts, to read. */
export async function contractsPage() {
  const { at, contracts } = await ask('/api/shop/contracts');
  return [
    el('h1', null, 'Hire purchase'),
    from(at, 'New contracts and payments are entered in the office pages.'),
    at && contractList(contracts, (contract) => contract.full_name),
  ];
}

/** What is due from whom in one month, and how much of it came in, to read. */
export async function payrollPage() {
  const { at, payroll } = await ask('/api/shop/payroll');
  const thisMonth = today().slice(0, 7);
  const months = [...new Set([thisMonth, ...payroll.map((row) => row.deduction_month)])].sort().reverse();
  const chosen = el('select', null, months.map((month) => el('option', { value: month, selected: month === thisMonth }, monthText(month))));
  const holder = el('div');
  const show = () => {
    const rows = payroll.filter((row) => row.deduction_month === chosen.value);
    fill(holder, payrollSums(rows), payrollTable(rows, (row) => row.full_name));
  };
  chosen.addEventListener('change', show);
  show();
  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Payroll deductions'), at && field('Month', chosen)),
    from(at, 'Reports and bank transfers are entered in the office pages.'),
    at && holder,
  ];
}
