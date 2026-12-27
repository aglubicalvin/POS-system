import { dayText, el, fill, timeText } from '../shared/dom.js';
import { field, input, METHODS, table } from '../shared/parts.js';
import { money } from '../shared/money.js';
import { ask, openSale } from './till.js';

const WAIT_MS = 10_000;
const PAGE = 50;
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

const givenBack = (sale) => sale.givenBack > 0 && el('span', { class: 'is-late' }, `${sale.state === 'refunded' ? 'Refunded' : 'Partly refunded'}: ${money(sale.givenBack)} given back`);

const stateOf = (sale) => ({
  voided: badge('is-bad', 'Voided'),
  refunded: givenBack(sale) || 'Refunded',
  partly_refunded: givenBack(sale) || 'Partly refunded',
}[sale.state] ?? null);

/**
 * The sales of some days, today's to begin with: to read, and to open one in Find sale.
 * The till server decides whose sales these are: a cashier gets only their own.
 */
export function salesHistoryPage(app) {
  const seesAll = app.user.role !== 'cashier';
  // Empty until the first answer: the till server says which day it is, not this PC's clock.
  const from = input('date');
  const to = input('date');
  const receipt = input('search', { maxlength: 64, placeholder: 'Or its last digits' });
  const method = el('select', null, el('option', { value: '' }, 'All ways'), METHODS.map(([value, text]) => el('option', { value }, text)));
  const cashier = el('select', null, el('option', { value: '' }, 'All cashiers'));
  const holder = el('div', { 'aria-live': 'polite' });

  /** The last sale of each page before this one: where "Newer sales" goes back to. */
  let before = [];
  let asked = 0;

  /** Shows what the server has now. What was on the screen goes away first: it is no answer to this. */
  async function load(focus) {
    const mine = (asked += 1);
    fill(holder, el('p', { class: 'till-muted' }, 'Loading…'));
    const query = new URLSearchParams();
    const filters = { from: from.value, to: to.value, receipt: receipt.value.trim(), method: method.value, cashier: cashier.value, after: before.at(-1) };
    for (const [name, value] of Object.entries(filters)) if (value) query.set(name, value);
    try {
      const answer = await ask(`/api/sales/history?${query}`, null, { within: WAIT_MS });
      if (mine !== asked) return;
      from.value = answer.from;
      to.value = answer.to;
      if (seesAll && cashier.options.length === 1) cashier.append(...answer.cashiers.map((person) => el('option', { value: person.userId }, person.fullName)));
      fill(holder, list(answer, filters));
      if (focus) holder.querySelector(`[data-sale="${CSS.escape(focus)}"]`)?.focus();
    } catch (error) {
      if (mine !== asked) return;
      fill(holder, el('p', { role: 'alert' }, error.message), el('button', { type: 'button', onclick: () => load() }, 'Try again'));
    }
  }

  function list(answer, filters) {
    const oneDay = answer.from === answer.to;
    const first = before.length * PAGE + 1;
    const searched = filters.receipt || filters.method || filters.cashier;
    const go = (pages) => () => {
      before = pages;
      load();
    };
    // What happened in Find sale, such as a refund, belongs in this list.
    const open = (sale) => openSale(sale, () => holder.isConnected && load(sale.saleId));
    return [
      answer.count > 0 && el('p', { class: 'till-muted' },
        `Sales ${first} to ${first + answer.sales.length - 1} of ${answer.count}, ${oneDay ? dayText(answer.from) : `${dayText(answer.from)} to ${dayText(answer.to)}`}`),
      table('Sales', [
        // Together, so that all of it is in view on a phone too.
        { title: 'Time and receipt', cell: (sale) => [
          el('div', null, oneDay ? timeText(sale.createdAt).slice(-5) : timeText(sale.createdAt)),
          el('button', { type: 'button', class: 'is-small', 'data-sale': sale.saleId, onclick: () => open(sale) }, sale.receiptNumber),
          el('div', null, stateOf(sale)),
        ] },
        { title: 'Items', long: true, cell: (sale) => itemsText(sale.items) },
        { title: 'Total', number: true, cell: (sale) => money(sale.total) },
        { title: 'Paid by', cell: paidBy },
        { title: 'Received', number: true, cell: (sale) => money(sale.received) },
        { title: 'Cashier', cell: (sale) => sale.cashierName },
      ], answer.sales, searched ? 'No sales match.' : oneDay && answer.from === answer.today ? 'No sales yet today.' : 'No sales on these days.'),
      answer.count > PAGE && el('div', { class: 'office-buttons' },
        el('button', { type: 'button', disabled: before.length === 0, onclick: go(before.slice(0, -1)) }, 'Newer sales'),
        el('button', { type: 'button', disabled: !answer.more, onclick: go([...before, answer.sales.at(-1)?.saleId]) }, 'Older sales')),
    ];
  }

  function search(event) {
    event?.preventDefault();
    before = [];
    load();
  }
  for (const choice of [from, to, method, cashier]) choice.addEventListener('change', () => search());
  load();
  return [
    el('h1', null, 'Sales history'),
    el('p', { class: 'till-muted' }, `${seesAll ? 'Every till\'s sales' : 'Your own sales'}. "Received" leaves out unconfirmed MoMo.`),
    el('form', { class: 'office-form', novalidate: true, onsubmit: search },
      el('div', { class: 'office-fields is-tight' },
        field('From', from), field('To', to), field('Receipt number', receipt), field('Paid by', method), seesAll && field('Cashier', cashier),
        el('button', { type: 'submit' }, 'Search'))),
    holder,
  ];
}
