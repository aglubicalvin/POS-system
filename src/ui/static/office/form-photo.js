import { el, timeText } from '../shared/dom.js';
import { ask, field, input, openDialog, saveForm } from '../shared/parts.js';
import { smallPhoto } from './small-photo.js';

/**
 * The photo of one signed form. It isn't fetched before somebody presses Open, because the
 * activity log records every opening.
 *
 * @param {import('./connection.js').OfficeConnection} connection
 * @param {{ witness_id: string, form_signed_on: string | null, photo_added_by: string | null, photo_added_at: string | null }} witness
 * @param {() => unknown} changed shows what the database says now
 */
export function formPhoto(connection, witness, changed) {
  const problem = el('p', { role: 'alert' });
  const chosen = input('file', { accept: 'image/*' });
  const call = (name, more) => connection.call(name, { p_witness_id: witness.witness_id, ...more });
  const has = Boolean(witness.photo_added_at);

  /** One press, one request: the button works again only when there is an answer. */
  const pressed = (work) => async ({ target: button }) => {
    problem.textContent = '';
    button.disabled = true;
    try {
      await work();
    } catch (error) {
      problem.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  };
  const open = pressed(async () => {
    const photo = await call('office_open_form_photo');
    openDialog('Photo of the signed form',
      el('img', { class: 'office-photo', alt: 'The signed form', src: `data:image/jpeg;base64,${photo}` }),
      el('button', { type: 'button', onclick: ({ target }) => target.closest('dialog').close() }, 'Close'));
  });
  const remove = pressed(async () => {
    const sure = await ask({
      title: 'Remove the photo of the signed form?',
      lines: ['It is gone for good. The activity log keeps who removed it.'],
      button: 'Remove',
    });
    if (!sure) return;
    await call('office_remove_form_photo');
    changed();
  });

  return el('section', null,
    el('h3', null, 'Photo of the signed form'),
    has && el('p', null, `Added on ${timeText(witness.photo_added_at)} by ${witness.photo_added_by}. The activity log records who opens it.`),
    has && el('div', { class: 'office-buttons' },
      el('button', { type: 'button', onclick: open }, 'Open the photo'),
      el('button', { type: 'button', class: 'is-danger', onclick: remove }, 'Remove the photo')),
    problem,
    !witness.form_signed_on
      ? el('p', { class: 'till-muted' }, 'Save the date on the form first. Then its photo can be added.')
      : saveForm({
        button: has ? 'Put this photo in its place' : 'Add the photo',
        fields: field('Photo', chosen, 'A JPEG or PNG file. It is made small, and the place and time in it are left out.'),
        read() {
          if (!chosen.files[0]) throw new Error('Choose the photo first.');
          return chosen.files[0];
        },
        save: async (_, file) => call('office_save_form_photo', { p_photo: await smallPhoto(file) }),
        saved: changed,
      }));
}
