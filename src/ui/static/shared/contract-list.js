import { dayText, el, fill } from './dom.js';
import { moneyLong } from './money.js';
import { badge, countOf, field, input, matches, table } from './parts.js';

const LATE = ['defaulted', 'warning'];
/** What needs attention comes first. */
const place = (contract) => (LATE.includes(contract.display_status) ? LATE.indexOf(contract.display_status) : LATE.length);

const COLUMNS = [
  // As on the shop's paper form, after the name of staff.
  { title: 'Staff no.', cell: (c) => c.staff_number },
  { title: 'District / station', cell: (c) => c.district_station },
  { title: 'Telephone', cell: (c) => c.phone },
  { title: 'Item', cell: (c) => c.product_name },
  { title: 'Brand', cell: (c) => c.brand },
  { title: 'Qty', number: true, cell: (c) => c.quantity },
  { title: 'Unit price', number: true, cell: (c) => moneyLong(c.retail_price) },
  { title: 'Interest', number: true, cell: (c) => moneyLong(c.interest_amount) },
  { title: 'Total amount', number: true, cell: (c) => moneyLong(c.total_amount) },
  { title: 'Duration', number: true, cell: (c) => `${c.duration_months} months` },
  // What the paper can't say.
  { title: 'Status', cell: (c) => badge(c.display_status) },
  { title: 'Still owed', number: true, cell: (c) => moneyLong(c.remaining_balance) },
  { title: 'Next due', cell: (c) => (c.next_due_date ? `${dayText(c.next_due_date)}: ${moneyLong(c.next_due_amount)}` : null) },
  { title: 'Form signed', cell: (c) => (c.form_signed_on ? dayText(c.form_signed_on) : 'Not yet') },
];

const SHOWN = [
  ['all', 'All contracts', () => true],
  ['late', 'Late: warning or defaulted', (c) => LATE.includes(c.display_status)],
  ['active', 'On track', (c) => c.display_status === 'active'],
  ['completed', 'Paid off', (c) => c.display_status === 'completed'],
];

/**
 * The hire purchase contracts, late ones first, with a search. The office pages and the till
 * show the same list; `name` is what the first column holds, such as a link.
 */
export function contractList(contracts, name) {
  const sorted = [...contracts].sort((a, b) => place(a) - place(b));
  const columns = [{ title: 'Name of staff', cell: name }, ...COLUMNS];
  const search = input('search', { placeholder: 'Name, staff no., item' });
  const state = el('select', null, SHOWN.map(([value, text]) => el('option', { value }, text)));
  const holder = el('div');
  const show = () => {
    const wanted = SHOWN.find(([value]) => value === state.value)[2];
    const rows = sorted.filter((c) => wanted(c)
      && matches(search.value, [c.full_name, c.staff_number, c.phone, c.product_name, c.brand, c.district_station]));
    fill(holder, table('Hire purchase contracts', columns, rows, sorted.length ? 'No contract matches.' : 'No contracts yet.'));
  };
  search.addEventListener('input', show);
  state.addEventListener('change', show);
  show();

  const owed = sorted.filter((c) => ['active', 'defaulted'].includes(c.status)).reduce((sum, c) => sum + c.remaining_balance, 0);
  const late = (which) => sorted.filter((c) => c.display_status === which).length;
  return [
    el('p', null, `${countOf(sorted.length, 'contract')}, ${moneyLong(owed)} still owed. ${late('warning')} with a warning, ${late('defaulted')} defaulted.`),
    el('div', { class: 'office-fields' }, field('Search', search), field('Show', state)),
    holder,
  ];
}
