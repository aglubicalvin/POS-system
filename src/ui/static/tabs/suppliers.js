import { dayText, el, fill } from '../shared/dom.js';
import { field, input, matches, saveForm, table } from '../shared/parts.js';
import { ask } from './till.js';

/** The shop's suppliers, for managers and admins: look one up, add one, change one. */
export async function suppliersPage(app) {
  const { suppliers } = await ask('/api/suppliers');
  const search = input('search', { placeholder: 'Name, telephone, e-mail' });
  const holder = el('div');
  const edit = (supplier) => app.show(supplierForm(app, supplier));
  const show = () => fill(holder, table('Suppliers', [
    { title: 'Name', cell: (s) => s.name },
    { title: 'Telephone', cell: (s) => s.phone },
    { title: 'E-mail', cell: (s) => s.email },
    { title: 'Deliveries', cell: (s) => (s.deliveries ? `${s.deliveries}, last ${dayText(s.lastDeliveryAt)}` : 'None yet') },
    { title: '', cell: (s) => el('button', { type: 'button', class: 'is-small', 'aria-label': `Change: ${s.name}`, onclick: () => edit(s) }, 'Change') },
  ], suppliers.filter((s) => matches(search.value, [s.name, s.phone, s.email])), suppliers.length ? 'No supplier matches.' : 'No suppliers yet.'));
  search.addEventListener('input', show);
  show();
  return [
    el('div', { class: 'office-head' }, el('h1', null, 'Suppliers'), el('button', { type: 'button', onclick: () => edit(null) }, 'New supplier')),
    el('p', { class: 'till-muted' }, 'A new name typed under Goods received comes into this list by itself.'),
    el('div', { class: 'office-fields' }, field('Search', search)),
    holder,
  ];
}

function supplierForm(app, supplier) {
  const name = input('text', { maxlength: 80, value: supplier?.name });
  const phone = input('tel', { maxlength: 40, value: supplier?.phone });
  const email = input('email', { maxlength: 120, value: supplier?.email });
  return [
    el('p', null, el('button', { type: 'button', class: 'is-small', onclick: () => app.reload() }, '← All suppliers')),
    el('h1', null, supplier?.name ?? 'New supplier'),
    saveForm({
      button: 'Save',
      fields: el('div', { class: 'office-fields' }, field('Name', name), field('Telephone', phone), field('E-mail', email)),
      read: () => ({ name: name.value, phone: phone.value, email: email.value }),
      // A new supplier takes the id of the request: sent again, it is the same one.
      save: (requestId, details) => ask('/api/suppliers', { supplierId: supplier?.supplierId ?? requestId, ...details, updatedAt: supplier?.updatedAt }),
      saved: (saved) => app.reload(`${saved.name} is saved.`),
    }),
  ];
}
