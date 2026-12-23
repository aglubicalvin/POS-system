import { dayText, el } from '../shared/dom.js';
import { moneyLong } from '../shared/money.js';
import { badge, field, input, table } from './parts.js';

const LATE = ['defaulted', 'warning'];
/** What needs attention comes first. */
const place = (contract) => (LATE.includes(contract.display_status) ? LATE.indexOf(contract.display_status) : LATE.length);

const COLUMNS = [
  // As on the shop's paper form.
  { title: 'Name of staff', cell: (c) => el('a', { href: `#contract/${c.contract_id}` }, c.full_name) },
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

/** The list of contracts. Opening it is in the activity log, because it shows districts. */
export async function contractsPage({ connection, person }) {
  // The saved status follows the calendar here. What the list shows is worked out for today anyway.
  if (person.role === 'admin') await connection.call('hp_refresh_status');
  const contracts = await connection.call('office_hp_list');
  contracts.sort((a, b) => place(a) - place(b));

  const search = input('search', { placeholder: 'Name, staff no., item' });
  const state = el('select', null, SHOWN.map(([value, text]) => el('option', { value }, text)));
  const holder = el('div');
  const show = () => {
    const words = search.value.toLowerCase().split(/\s+/).filter(Boolean);
    const wanted = SHOWN.find(([value]) => value === state.value)[2];
    const rows = contracts.filter((c) => {
      const text = [c.full_name, c.staff_number, c.phone, c.product_name, c.brand, c.district_station].join(' ').toLowerCase();
      return wanted(c) && words.every((word) => text.includes(word));
    });
    holder.replaceChildren(table('Hire purchase contracts', COLUMNS, rows, contracts.length ? 'No contract matches.' : 'No contracts yet.'));
  };
  search.addEventListener('input', show);
  state.addEventListener('change', show);
  show();

  const owed = contracts.filter((c) => ['active', 'defaulted'].includes(c.status)).reduce((sum, c) => sum + c.remaining_balance, 0);
  const late = (which) => contracts.filter((c) => c.display_status === which).length;
  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Hire purchase'),
      person.role === 'admin' && el('a', { class: 'office-button', href: '#new' }, 'New contract')),
    el('p', null, `${contracts.length} contracts, ${moneyLong(owed)} still owed. ${late('warning')} with a warning, ${late('defaulted')} defaulted.`),
    el('div', { class: 'office-fields' }, field('Search', search), field('Show', state)),
    holder,
  ];
}
