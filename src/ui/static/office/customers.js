import { dayText, el } from '../shared/dom.js';
import { newId } from '../shared/ids.js';
import { moneyLong } from '../shared/money.js';
import { badge, facts, field, input, matches, saveForm, table } from './parts.js';
import { privateDetails } from './private-details.js';

const FIELDS = 'customer_id,full_name,staff_number,company,phone,email,is_active';

/** Everybody the shop knows, from the office, the phone app or a till. */
export async function customersPage({ connection, person }) {
  const customers = await connection.read('customers', { select: FIELDS, order: 'full_name,customer_id' });
  const search = input('search', { placeholder: 'Name, staff no., telephone' });
  const holder = el('div');
  const show = () => holder.replaceChildren(table('Customers', [
    { title: 'Name', cell: (c) => el('a', { href: `#customer/${c.customer_id}` }, c.full_name) },
    { title: 'Staff no.', cell: (c) => c.staff_number },
    { title: 'Company', cell: (c) => c.company },
    { title: 'Telephone', cell: (c) => c.phone },
    { title: '', cell: (c) => !c.is_active && 'No new contracts' },
  ], customers.filter((c) => matches(search.value, [c.full_name, c.staff_number, c.company, c.phone])), customers.length ? 'No customer matches.' : 'No customers yet.'));
  search.addEventListener('input', show);
  show();
  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Customers'),
      person.role === 'admin' && el('a', { class: 'office-button', href: '#customer/new' }, 'Add a customer')),
    el('div', { class: 'office-fields' }, field('Search', search)),
    holder,
  ];
}

/** One customer: who they are, their private details and their contracts. Only an admin changes who they are. */
export async function customerPage(app, id) {
  const back = el('p', null, el('a', { href: '#customers' }, '← All customers'));
  const isAdmin = app.person.role === 'admin';
  if (id === 'new') {
    if (!isAdmin) throw new Error('Only an admin can add a customer here.');
    return [back, el('h1', null, 'New customer'), customerForm(app, null)];
  }
  const where = { customer_id: `eq.${id}` };
  const [[customer], contracts] = await Promise.all([
    app.connection.read('customers', { select: FIELDS, where, order: 'customer_id' }),
    app.connection.read('hire_purchase_overview', { where, order: 'start_date,contract_id' }),
  ]);
  if (!customer) throw new Error('This customer does not exist.');
  return [
    back,
    el('div', { class: 'office-head' }, el('h1', null, customer.full_name),
      isAdmin && customer.is_active && el('a', { class: 'office-button', href: `#new/${id}` }, 'New contract')),
    isAdmin ? customerForm(app, customer) : facts([
      ['Staff no.', customer.staff_number], ['Company', customer.company], ['Telephone', customer.phone], ['E-mail', customer.email],
    ]),
    privateDetails(app, { customer_id: id }),
    el('h2', null, 'Hire purchase'),
    table('Contracts', [
      { title: 'Item', cell: (c) => el('a', { href: `#contract/${c.contract_id}` }, c.product_name) },
      { title: 'From', cell: (c) => dayText(c.start_date) },
      { title: 'Status', cell: (c) => badge(c.display_status) },
      { title: 'Still owed', number: true, cell: (c) => moneyLong(c.remaining_balance) },
    ], contracts, 'No contracts yet.'),
  ];
}

function customerForm(app, customer) {
  // Made here and kept, so pressing the button twice adds one customer.
  const id = customer?.customer_id ?? newId();
  const text = (name, type = 'text', maxlength = 120) => input(type, { maxlength, value: customer?.[name] });
  const [name, staff, company, phone, email] = [text('full_name'), text('staff_number', 'text', 40), text('company'), text('phone', 'tel', 20), text('email', 'email')];
  const active = input('checkbox', { checked: customer?.is_active ?? true });
  return saveForm({
    button: customer ? 'Save' : 'Add the customer',
    fields: el('div', { class: 'office-fields' },
      field('Name', name),
      field('Staff number', staff, 'As the employer writes it. Payroll reports are matched by it.'),
      field('Company', company), field('Telephone', phone), field('E-mail', email),
      customer && el('label', { class: 'office-tick' }, active, el('span', null, 'Can make new contracts'))),
    read() {
      if (!name.value.trim()) throw new Error('Enter the name.');
      const orNothing = (box) => box.value.trim() || null;
      return {
        customer_id: id, full_name: name.value.trim(), staff_number: orNothing(staff), company: orNothing(company),
        phone: orNothing(phone), email: orNothing(email), is_active: active.checked, updated_at: new Date().toISOString(),
      };
    },
    /** Two customers with one staff number couldn't be told apart in the employer's report. */
    async check(row) {
      if (!row.staff_number) return true;
      const key = (number) => number.replace(/\s/g, '').toUpperCase().replace(/^0+/, '');
      const others = await app.connection.read('customers', { select: 'customer_id,full_name,staff_number', order: 'customer_id' });
      const other = others.find((c) => c.customer_id !== id && c.staff_number && key(c.staff_number) === key(row.staff_number));
      if (other) throw new Error(`${other.full_name} has this staff number already.`);
      return true;
    },
    save: (_, row) => app.connection.save('customers', row),
    saved: (_, row) => app.go(`customer/${id}`, `${row.full_name} is saved.`),
  });
}
