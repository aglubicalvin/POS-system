import { dayText, el, fill, today } from '../shared/dom.js';
import { moneyLong } from '../shared/money.js';
import { ask, facts, field, howItCame, input, moneyInput, readMoney, saveForm } from './parts.js';
import { percent } from './rate.js';

/**
 * A new hire purchase contract. The database works out every figure; this page shows them
 * while the form is filled in, and saves only what was shown.
 */
export async function newContractPage(app) {
  const { connection } = app;
  const isActive = { is_active: 'is.true' };
  const [customers, products] = await Promise.all([
    connection.read('customers', { select: 'customer_id,full_name,staff_number,company,phone', where: isActive, order: 'full_name,customer_id' }),
    connection.read('products', { select: 'product_id,sku,name,unit_price', where: isActive, order: 'name,product_id' }),
  ]);

  const customer = picker(customers, (c) => [c.full_name, c.staff_number ?? 'no staff number', c.company, c.phone]);
  const item = picker(products, (p) => [p.name, p.sku, moneyLong(p.unit_price)]);
  const noStaffNumber = el('small', { class: 'is-late', hidden: true },
    'No staff number: their payroll deductions can\'t be matched with the employer\'s report. Add it first if they pay through payroll.');
  const quantity = input('text', { inputmode: 'numeric', value: '1' });
  const brand = input('text', { maxlength: 60 });
  const months = input('text', { inputmode: 'numeric', placeholder: '12' });
  const start = input('date', { value: today() });
  const deposit = moneyInput();
  const came = howItCame(deposit);
  const depositCame = el('div', { class: 'office-fields', hidden: true }, came.fields);

  /** What the figures depend on; throws what is still missing. */
  const goods = () => ({
    p_product_id: item.chosen('Choose the item from the list.').product_id,
    p_quantity: whole(quantity, 'the quantity'),
    p_deposit: readMoney(deposit, 'the deposit'),
    p_months: whole(months, 'the number of months'),
    p_start_date: start.value,
  });

  // Only the figures for what the form says right now count.
  const figures = el('div', { class: 'office-figures', 'aria-live': 'polite' });
  let quote = null;
  let asked = 0;
  let timer;
  const typed = () => [item.input, quantity, months, start, deposit].map((box) => (box.querySelector?.('input') ?? box).value).join('|');
  let last = '';
  async function work() {
    const mine = (asked += 1);
    quote = null;
    const show = (...nodes) => mine === asked && fill(figures, nodes);
    let wanted;
    try {
      wanted = goods();
    } catch (missing) {
      return show(el('p', { class: 'till-muted' }, missing.message));
    }
    show(el('p', { class: 'till-muted' }, 'Working it out…'));
    try {
      const answer = await connection.call('admin_quote_hire_purchase', wanted);
      if (mine === asked) quote = answer;
      show(quoteTable(answer, wanted.p_months), el('p', null, scheduleText(answer.schedule)));
    } catch (error) {
      show(el('p', { role: 'alert' }, error.message));
    }
  }
  function changed() {
    noStaffNumber.hidden = !customer.current() || Boolean(customer.current().staff_number);
    depositCame.hidden = deposit.value.trim() === '';
    // The customer or the brand doesn't change the figures.
    if (typed() === last) return;
    last = typed();
    quote = null;
    asked += 1;
    clearTimeout(timer);
    timer = setTimeout(work, 300);
  }

  const form = saveForm({
    button: 'Make the contract',
    fields: [
      el('div', { class: 'office-fields' },
        field('Customer', customer.input, noStaffNumber),
        field('Item', item.input),
        field('Brand', brand),
        field('Quantity', quantity),
        field('Months', months, '1 to 60'),
        field('Start', start, 'The first instalment is due a month later.'),
        field('Deposit in GHS', deposit, 'Leave it empty if there is none.')),
      depositCame,
      figures,
    ],
    read() {
      const who = customer.chosen('Choose the customer from the list.');
      const wanted = goods();
      if (!quote) throw new Error('Wait for the figures and check them first.');
      const { method, reference } = wanted.p_deposit > 0 ? came.read() : { method: null, reference: null };
      return {
        who, quote,
        sent: {
          p_customer_id: who.customer_id, ...wanted, p_brand: brand.value.trim(),
          p_deposit_method: method, p_deposit_reference: reference, p_expected_total: quote.total,
        },
      };
    },
    check: ({ who, quote: q }) => ask({
      title: `Make the contract for ${who.full_name}?`,
      lines: [`${item.current()?.name}: ${moneyLong(q.total)} in all, ${moneyLong(q.deposit)} paid now.`, scheduleText(q.schedule)],
      button: 'Make the contract',
    }),
    save: (id, { sent }) => connection.call('admin_create_hire_purchase_contract', { p_request_id: id, ...sent }),
    saved: (contractId, { who }) => app.go(`contract/${contractId}`, `The contract for ${who.full_name} is saved.`),
    // The price or the rate may have changed since: show the new figures.
    refused: work,
  });
  form.addEventListener('input', changed);
  last = typed();
  void work();

  return [el('h1', null, 'New contract'),
    customers.length === 0 && el('p', { class: 'till-notice' }, 'There are no customers yet. Add them in the phone app first.'),
    form];
}

/**
 * A field to type part of a name into and choose from what matches. Two rows never look
 * the same, so what is chosen is always clear.
 */
function picker(rows, describe) {
  const byText = new Map();
  for (const row of rows) {
    const text = describe(row).filter(Boolean).join(' · ');
    let unique = text;
    for (let n = 2; byText.has(unique); n += 1) unique = `${text} (${n})`;
    byText.set(unique, row);
  }
  const list = el('datalist', { id: `list-${(lists += 1)}` }, [...byText.keys()].map((value) => el('option', { value })));
  const box = input('text', { list: list.id, placeholder: 'Type a name or number' });
  const current = () => byText.get(box.value.trim()) ?? null;
  return {
    input: el('span', { class: 'office-picker' }, box, list),
    current,
    chosen(otherwise) {
      const row = current();
      if (!row) throw new Error(otherwise);
      return row;
    },
  };
}
let lists = 0;

function whole(from, what) {
  const number = /^\s*\d{1,6}\s*$/.test(from.value) ? Number(from.value) : 0;
  if (number < 1) throw new Error(`Enter ${what} as a whole number.`);
  return number;
}

function quoteTable(q, months) {
  return facts([
    ['Price', moneyLong(q.price)],
    [`Tax on the price (${percent(q.tax_rate_bp)})`, moneyLong(q.tax)],
    [`Interest (${percent(q.monthly_rate_bp)} a month × ${months} months)`, moneyLong(q.interest)],
    ['Total', el('strong', null, moneyLong(q.total))],
    ['Deposit', moneyLong(q.deposit)],
    ['To pay in instalments', el('strong', null, moneyLong(q.financed))],
  ]);
}

/** "11 × GHS 333.33, then GHS 333.37. First due 23 Jan 2027, last 23 Dec 2027." */
function scheduleText(schedule) {
  const [first, last] = [schedule.at(0), schedule.at(-1)];
  if (!first) return 'Nothing is left to pay in instalments.';
  const amounts = first.amount === last.amount
    ? `${schedule.length} × ${moneyLong(first.amount)}`
    : `${schedule.length - 1} × ${moneyLong(first.amount)}, then ${moneyLong(last.amount)}`;
  return `${amounts}. First due ${dayText(first.due_date)}, last ${dayText(last.due_date)}.`;
}
