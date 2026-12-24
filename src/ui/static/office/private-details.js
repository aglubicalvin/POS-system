import { el, fill, timeText, today } from '../shared/dom.js';
import { newId } from '../shared/ids.js';
import { ask, facts, field, input, saveForm } from '../shared/parts.js';
import { formPhoto } from './form-photo.js';

const CARD = { maxlength: 20, placeholder: 'GHA-123456789-0' };

/**
 * A customer's Ghana card, district or station, and the witness of one contract. Nothing is
 * fetched before somebody presses Show, because the activity log records every opening, and
 * Hide takes the values off the page again.
 *
 * @param {{ connection: import('./connection.js').OfficeConnection }} app
 * @param {{ customer_id: string, contract_id?: string }} of
 */
export function privateDetails({ connection }, { customer_id: customerId, contract_id: contractId = null }) {
  const box = el('section', { class: 'office-card' });
  const problem = el('p', { role: 'alert' });

  function hide() {
    problem.textContent = '';
    fill(box,
      el('h2', null, 'Private details'),
      el('p', { class: 'till-muted' }, 'Ghana card, district or station, and the witness. The activity log records who opens them.'),
      problem,
      el('button', { type: 'button', onclick: show }, 'Show private details'));
  }

  const read = () => connection.call('office_read_private_details', { p_customer_id: customerId });
  const failed = (error) => {
    hide();
    problem.textContent = error.message;
  };

  async function show(event) {
    event?.target.setAttribute('disabled', '');
    try {
      const details = await read();
      fill(box,
        el('div', { class: 'office-head' }, el('h2', null, 'Private details'), el('button', { type: 'button', onclick: hide }, 'Hide')),
        customerForm(details),
        contractId && witnessForm(details.witnesses));
    } catch (error) {
      failed(error);
    }
  }

  function customerForm(details) {
    const card = input('text', { ...CARD, value: details.ghana_card });
    const district = input('text', { maxlength: 120, value: details.district_station });
    const done = el('p', { role: 'status' });
    return [el('h3', null, 'Customer'), saveForm({
      button: 'Save',
      fields: el('div', { class: 'office-fields' }, field('Ghana card no.', card), field('District / station', district)),
      read() {
        done.textContent = '';
        return { p_customer_id: customerId, p_ghana_card: card.value, p_district_station: district.value };
      },
      save: (_, sent) => connection.call('office_save_private_details', sent),
      saved: () => (done.textContent = 'Saved.'),
    }), done];
  }

  function witnessForm(witnesses) {
    const mine = witnesses.find((w) => w.contract_id === contractId);
    // Entered at the till, before the contract was made.
    const waiting = mine ? [] : witnesses.filter((w) => w.contract_id === null);
    // The ID stays the same, so saving again changes this witness and adds no other.
    const id = mine?.witness_id ?? newId();
    const name = input('text', { maxlength: 120, value: mine?.full_name });
    const phone = input('tel', { maxlength: 20, value: mine?.phone });
    const card = input('text', { ...CARD, value: mine?.ghana_card });
    const address = input('text', { maxlength: 200, value: mine?.address });
    const signed = input('date', { max: today(), value: mine?.form_signed_on });
    const save = (witnessId, fields) => connection.call('office_save_witness', {
      p_witness_id: witnessId, p_customer_id: customerId, p_contract_id: contractId,
      p_full_name: null, p_phone: null, p_ghana_card: null, p_address: null, p_form_signed_on: null, ...fields,
    });

    return [
      el('h3', null, 'Witness of this contract'),
      waiting.map((w) => saveForm({
        fields: el('p', null, `${w.full_name} is entered as a witness of this customer, without a contract.`),
        button: `Use ${w.full_name} for this contract`,
        read: () => w.witness_id,
        save: (_, witnessId) => save(witnessId, {}),
        saved: () => show(),
      })),
      saveForm({
        button: mine ? 'Save the witness' : 'Add the witness',
        fields: [
          el('div', { class: 'office-fields' },
            field('Name', name), field('Telephone', phone), field('Ghana card no.', card),
            field('Digital address / house no.', address),
            field('Signed form checked: date on it', signed, 'The signed paper stays in your file. A photo of it can be added below.')),
          mine?.form_checked_by && facts([['Form checked by', `${mine.form_checked_by}, ${timeText(mine.form_checked_at)}`]]),
        ],
        read() {
          if (!name.value.trim()) throw new Error('Enter the name of the witness.');
          return {
            p_full_name: name.value, p_phone: phone.value, p_ghana_card: card.value, p_address: address.value,
            p_form_signed_on: signed.value || null,
          };
        },
        save: (_, fields) => save(id, fields),
        saved: () => show(),
      }),
      mine && photoOf(mine),
      mine && el('button', { type: 'button', class: 'is-danger', onclick: () => remove(mine) }, 'Remove this witness'),
    ];
  }

  /** The photo's part is drawn anew by itself, so what somebody typed above it stays. */
  function photoOf(witness) {
    const part = formPhoto(connection, witness, async () => {
      if (!part.isConnected) return;
      try {
        const now = (await read()).witnesses.find((w) => w.witness_id === witness.witness_id);
        if (!now) throw new Error('Somebody removed this witness meanwhile.');
        // Into the same object: the question before removing this witness names the photo there is now.
        part.replaceWith(photoOf(Object.assign(witness, now)));
      } catch (error) {
        fill(part, el('p', { role: 'alert' }, `This is done, but it can't be shown now. ${error.message}`));
      }
    });
    return part;
  }

  async function remove(witness) {
    const lines = ['The activity log keeps who removed it.'];
    if (witness.photo_id) lines.unshift('The photo of the signed form is removed too, for good.');
    if (!(await ask({ title: `Remove ${witness.full_name} as a witness?`, lines, button: 'Remove' }))) return;
    try {
      await connection.call('office_remove_witness', { p_witness_id: witness.witness_id });
      await show();
    } catch (error) {
      failed(error);
    }
  }

  hide();
  return box;
}
