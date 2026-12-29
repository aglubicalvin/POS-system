import { dayText, el, fill, today } from '../shared/dom.js';
import { field, input, matches, saveForm, table } from '../shared/parts.js';
import { ask, managerApproval } from './till.js';

/**
 * The shop's customers, their private details masked for everybody. A cashier types somebody
 * in after a manager's PIN, a manager without one. Nobody can read it here afterwards: that
 * is for the office pages.
 */
export async function customersPage(app) {
  const { at, customers } = await ask('/api/shop/customers');
  const search = input('search', { placeholder: 'Name, ID, staff no., company' });
  const holder = el('div');
  const show = () => fill(holder, table('Customers', [
    { title: 'Name', cell: (c) => c.fullName },
    { title: 'Customer ID', cell: (c) => c.number },
    { title: 'Staff no.', cell: (c) => c.staffNumber },
    { title: 'Company', cell: (c) => c.company },
    { title: 'Telephone', cell: (c) => c.phone },
    { title: 'Ghana card', cell: (c) => c.ghanaCard ?? 'Not yet' },
    { title: 'District / station', cell: (c) => (c.hasDistrictStation ? 'Entered' : 'Not yet') },
    { title: 'Witness', cell: (c) => c.witnesses.map(witnessText).join('; ') || 'Not yet' },
    { title: '', cell: (c) => (c.waiting ? 'Waiting to be sent' : !c.isActive && 'No new contracts') },
    { title: '', cell: (c) => el('button', { type: 'button', class: 'is-small', 'aria-label': `Add details: ${c.fullName}`, onclick: () => start(c) }, 'Add details') },
  ], customers.filter((c) => matches(search.value, [c.fullName, c.number, c.staffNumber, c.company])), customers.length ? 'No customer matches.' : 'No customers yet.'));
  search.addEventListener('input', show);
  show();

  /** The form for somebody new (null) or for a customer in the list. */
  async function start(customer) {
    let approvalId = null;
    if (app.user.role === 'cashier') {
      approvalId = await managerApproval(`Typing in ${customer ? `details of ${customer.fullName}` : 'a new customer'} needs a manager.`, customer?.customerId ?? null);
      if (!approvalId) return;
    }
    app.show(customerForm(app, customer, approvalId));
  }

  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Customers'), el('button', { type: 'button', onclick: () => start(null) }, 'New customer')),
    !at && el('p', { class: 'till-notice' }, "The office's customers aren't here yet. They come with the first sync."),
    el('div', { class: 'office-fields' }, field('Search', search)),
    holder,
  ];
}

const witnessText = (w) => `${w.fullName}, ${w.formSignedOn ? `form signed ${dayText(w.formSignedOn)}` : 'form not signed yet'}`;

function customerForm(app, customer, approved) {
  let approvalId = approved;
  const text = (maxlength, more) => input('text', { maxlength, ...more });
  const card = { placeholder: 'GHA-123456789-0' };
  const about = { fullName: text(120), staffNumber: text(40), company: text(120), phone: input('tel', { maxlength: 40 }) };
  const own = { ghanaCard: text(40, card), districtStation: text(120) };
  const witness = {
    fullName: text(120), phone: input('tel', { maxlength: 40 }), ghanaCard: text(40, card), address: text(200), formSignedOn: input('date', { max: today() }),
  };
  const values = (fields) => Object.fromEntries(Object.entries(fields).map(([name, box]) => [name, box.value]));

  return [
    el('p', null, el('button', { type: 'button', class: 'is-small', onclick: () => app.reload() }, '← All customers')),
    el('h1', null, customer?.fullName ?? 'New customer'),
    el('p', { class: 'till-muted' }, customer
      ? 'What you leave empty stays as it is. Once saved, only the office can read it.'
      : 'Only the name is needed. Once saved, only the office can read the private details.'),
    saveForm({
      button: 'Save',
      fields: [
        el('h2', null, 'Customer'),
        el('div', { class: 'office-fields' },
          !customer && [
            field("Customer's name", about.fullName),
            field('Staff number', about.staffNumber, 'As the employer writes it. Payroll reports are matched by it.'),
            field('Company', about.company),
            field("Customer's telephone", about.phone),
          ],
          field("Customer's Ghana card no.", own.ghanaCard),
          field('District / station', own.districtStation)),
        el('h2', null, 'Witness'),
        el('div', { class: 'office-fields' },
          field("Witness's name", witness.fullName),
          field("Witness's telephone", witness.phone),
          field("Witness's Ghana card no.", witness.ghanaCard),
          field('Digital address / house no.', witness.address),
          field('Signed form checked: date on it', witness.formSignedOn, 'The signed paper stays in your file.')),
      ],
      read: () => ({ customerId: customer?.customerId ?? null, ...(customer ? {} : values(about)), ...values(own), witness: values(witness) }),
      async save(requestId, details) {
        const send = () => ask('/api/shop/customers', { requestId, ...details, approvalId });
        try {
          return await send();
        } catch (error) {
          if (error.body?.code !== 'approval_required') throw error;
          // The manager's approval counts for a quarter of an hour.
          approvalId = await managerApproval('The approval has run out. A manager has to approve this again.', details.customerId);
          if (!approvalId) throw Object.assign(new Error('Not saved: a manager has to approve this.'), { answered: true });
          return send();
        }
      },
      saved: (_, details) => app.reload(`${customer?.fullName ?? details.fullName.trim()} is saved. The office gets the details with the next sync.`),
    }),
  ];
}
