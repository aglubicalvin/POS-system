import { el, timeText } from '../shared/dom.js';
import { money } from '../shared/money.js';
import { input, METHODS, table } from '../shared/parts.js';
import { addPeople, choice, pagedList } from './paged-list.js';
import { openSale } from './till.js';

const ITEMS_SHOWN = 3;

const badge = (css, text) => el('span', { class: `office-badge ${css}` }, text);

const itemsText = (items) => [
  ...items.slice(0, ITEMS_SHOWN).map((item) => `${item.quantity} × ${item.name}`),
  ...(items.length > ITEMS_SHOWN ? [`and ${items.length - ITEMS_SHOWN} more`] : []),
].join(', ');

/** Each way the sale was paid. What is unconfirmed or never came is marked. */
const paidBy = (sale) => (sale.payments.length === 0 ? 'No payment' : sale.payments.map((payment) => el('div', null,
  sale.payments.length === 1 ? payment.label : `${payment.label} ${money(payment.amount)}`,
  payment.status === 'pending' && [' ', badge('', 'Unconfirmed')],
  payment.status === 'failed' && [' ', badge('is-late', 'Not received')])));

/** The ID tells two customers with one name apart. */
const buyerOf = ({ customer }) => (customer ? [el('div', null, customer.name ?? 'Name not here yet'), el('div', { class: 'till-muted' }, customer.number)] : el('span', { class: 'till-muted' }, 'Walk-in'));

/** How many different people came, and how many sales don't say who. */
const peopleText = ({ customers, withoutCustomer }) => [
  `${customers} different ${customers === 1 ? 'customer' : 'customers'}`,
  withoutCustomer > 0 && `${withoutCustomer} ${withoutCustomer === 1 ? 'sale' : 'sales'} without a name`,
].filter(Boolean).join(', and ');

const STATES = { voided: 'Voided', refunded: 'Refunded', partly_refunded: 'Partly refunded' };

function stateOf(sale) {
  if (sale.state === 'voided') return badge('is-bad', STATES.voided);
  const text = STATES[sale.state];
  return text && el('span', { class: 'is-late' }, sale.givenBack > 0 ? `${text}: ${money(sale.givenBack)} given back` : text);
}

/**
 * The sales of some days, today's to begin with: to read, and to open one in Find sale.
 * The till server decides whose sales these are: a cashier gets only their own.
 */
export function salesHistoryPage(app) {
  const seesAll = app.user.role !== 'cashier';
  const cashier = choice('All cashiers');
  return [
    el('h1', null, 'Sales history'),
    el('p', { class: 'till-muted' }, `${seesAll ? 'Every till\'s sales' : 'Your own sales'}. "Received" leaves out unconfirmed MoMo.`),
    pagedList({
      path: '/api/sales/history',
      inBody: true,
      what: 'Sales',
      filters: [
        ['receipt', 'Receipt number', input('search', { maxlength: 64, placeholder: 'Or its last digits' })],
        ['customer', 'Customer', input('search', { maxlength: 64, placeholder: 'Name, telephone or ID' })],
        ['method', 'Paid by', choice('All ways', METHODS)],
        seesAll && ['cashier', 'Cashier', cashier],
      ],
      first: (answer) => seesAll && addPeople(cashier, answer.cashiers),
      rows: (answer) => answer.sales,
      idOf: (sale) => sale.saleId,
      show: (answer, { oneDay, searched, reload }) => [answer.count > 0 && el('p', null, peopleText(answer)), table('Sales', [
        // Together, so that all of it is in view on a phone too.
        { title: 'Time and receipt', cell: (sale) => [
          el('div', null, oneDay ? timeText(sale.createdAt).slice(-5) : timeText(sale.createdAt)),
          // What happened in Find sale, such as a refund, belongs in this list.
          el('button', { type: 'button', class: 'is-small', 'data-row': sale.saleId, onclick: () => openSale(sale, () => reload(sale.saleId)) }, sale.receiptNumber),
          el('div', null, stateOf(sale)),
        ] },
        { title: 'Customer', name: true, cell: buyerOf },
        { title: 'Items', long: true, narrow: true, cell: (sale) => itemsText(sale.items) },
        { title: 'Total', number: true, cell: (sale) => money(sale.total) },
        { title: 'Paid by', cell: paidBy },
        { title: 'Received', number: true, cell: (sale) => money(sale.received) },
        { title: 'Cashier', name: true, cell: (sale) => sale.cashierName },
      ], answer.sales, searched ? 'No sales match.' : oneDay && answer.from === answer.today ? 'No sales yet today.' : 'No sales on these days.')],
    }),
  ];
}
