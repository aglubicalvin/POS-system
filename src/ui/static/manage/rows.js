import { el } from '../shared/dom.js';

/**
 * One line of a list in the Manage window: a name, what there is to say about it, and its
 * buttons. The line wraps, so that no button is cut off on a phone.
 */
export const row = ({ name, about, off, buttons }) =>
  el('li', { class: off ? 'is-off' : null },
    el('span', { class: 'manage-row-name' }, el('strong', null, name), el('small', null, about)),
    buttons);

/** A button for this one row. People who can't see the row hear whose button it is. */
export const rowButton = (text, name, onclick) => el('button', { type: 'button', 'aria-label': `${text}: ${name}`, onclick }, text);
