import { el } from './dom.js';
import { parseGhs } from './money.js';
import { createRequest } from './request.js';

/**
 * What the office pages, and the till's pages with the office's data, are made of: tables, fields, a question before something that
 * can't be undone, and a form that saves once.
 */

/**
 * A table that scrolls sideways by itself on a small screen.
 * @param {string} label what the table holds, for people who can't see it
 * @param {Array<{ title: string, number?: boolean, long?: boolean, cell: (row: any) => Node | string | null }>} columns
 *   `long`: text that may take several lines
 */
export function table(label, columns, rows, empty) {
  const css = (column) => (column.number ? 'is-number' : column.long && 'is-long');
  return el('div', { class: 'till-table-wrap', role: 'region', 'aria-label': label, tabindex: '0' },
    el('table', { class: 'till-table' },
      el('thead', null, el('tr', null, columns.map((column) => el('th', { scope: 'col', class: css(column) }, column.title)))),
      el('tbody', null, rows.length === 0
        ? el('tr', null, el('td', { class: 'till-empty', colspan: columns.length }, empty))
        : rows.map((row) => el('tr', null, columns.map((column) => el('td', { class: css(column) }, column.cell(row))))))));
}

/** countOf(1, 'line') -> '1 line', countOf(2, 'line') -> '2 lines' */
export const countOf = (n, what) => `${n} ${what}${n === 1 ? '' : 's'}`;

export function field(label, input, hint) {
  return el('label', { class: 'office-field' }, el('span', null, label), input, hint && el('small', null, hint));
}

export const input = (type, attributes) => el('input', { type, autocomplete: 'off', ...attributes });

export const moneyInput = (attributes) => input('text', { inputmode: 'decimal', placeholder: '0.00', ...attributes });

/** The amount that was typed, in pesewas. An empty field is 0. */
export function readMoney(from, what) {
  const amount = from.value.trim() === '' ? 0 : parseGhs(from.value);
  if (amount === null) throw new Error(`Enter ${what} like 325.00`);
  return amount;
}

/**
 * A field to type part of a name into and choose from what matches. Two rows never look
 * the same, so what is chosen is always clear. `chosen`: the row it starts with.
 */
export function picker(rows, describe, chosen) {
  const byText = new Map();
  for (const row of rows) {
    const text = describe(row).filter(Boolean).join(' · ');
    let unique = text;
    for (let n = 2; byText.has(unique); n += 1) unique = `${text} (${n})`;
    byText.set(unique, row);
  }
  const list = el('datalist', { id: `list-${(lists += 1)}` }, [...byText.keys()].map((value) => el('option', { value })));
  const box = input('text', { list: list.id, placeholder: 'Type a name or number', value: [...byText].find(([, row]) => row === chosen)?.[0] });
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

export const customerText = (c) => [c.full_name, c.staff_number ?? 'no staff number', c.company, c.phone];

/** Whether every word that somebody typed is somewhere in these texts. */
export function matches(typed, texts) {
  const text = texts.join(' ').toLowerCase();
  return typed.toLowerCase().split(/\s+/).every((word) => text.includes(word));
}

/** Name and value side by side; a row without a value is left out. */
export function facts(rows) {
  return el('dl', { class: 'office-facts' }, rows.filter(([, value]) => value !== null && value !== undefined && value !== '')
    .map(([name, value]) => el('div', null, el('dt', null, name), el('dd', null, value))));
}

const STATES = {
  active: ['On track', 'is-good'],
  warning: ['Warning: a month late', 'is-late'],
  defaulted: ['Defaulted: two months late', 'is-bad'],
  completed: ['Paid off', 'is-good'],
  cancelled: ['Cancelled', ''],
};

/** What `display_status` of a contract means. */
export function badge(state) {
  const [text, css] = STATES[state] ?? [state, ''];
  return el('span', { class: `office-badge ${css}` }, text);
}

/**
 * Asks before something that can't be undone.
 * @param {{ title: string, lines?: Array<Node | string>, button: string }} question
 * @returns {Promise<boolean>}
 */
export function ask({ title, lines = [], button }) {
  return new Promise((resolve) => {
    const dialog = openDialog(title, el('form', { method: 'dialog' },
      lines.map((line) => el('p', null, line)),
      el('div', { class: 'office-buttons' },
        el('button', { type: 'submit', value: 'yes' }, button),
        el('button', { type: 'button', onclick: () => dialog.close() }, 'Go back'))));
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'yes'));
  });
}

/** A dialog that goes away for good when it closes. */
export function openDialog(title, ...content) {
  const dialog = el('dialog', { class: 'office-dialog', 'aria-label': title }, el('h3', null, title), content);
  dialog.addEventListener('close', () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}

/** For when a form goes away before anybody knows whether its entry was saved. */
export const LOST_ENTRY = 'It isn\'t known whether your last entry was saved. Look for it before you enter it again.';
/** Whether a form in here waits for its answer, or lost it. */
export const isUnsure = (page = document) => page.querySelector('form[data-unsure]') !== null;

let onItsWay = Promise.resolve();
/** Settles once everything these forms have sent is answered, or will never be. */
export const answered = () => onItsWay;

/**
 * A form in a dialog, for one decision. `saved` gives the sentence to show afterwards.
 * Once something was sent, the page behind it shows what the database says now.
 */
export function formDialog(app, { title, lines = [], save, saved, ...form }) {
  let note = '';
  let sent = false;
  const dialog = openDialog(title, lines.filter(Boolean).map((line) => el('p', null, line)),
    saveForm({
      ...form,
      save(...request) {
        sent = true;
        return save(...request);
      },
      saved(result, details) {
        note = saved(result, details);
        if (dialog.open) dialog.close();
        else app.reload(note); // it was closed before the answer came
      },
    }),
    el('button', { type: 'button', onclick: () => dialog.close() }, 'Go back'));
  dialog.addEventListener('close', () => sent && app.reload(isUnsure(dialog) ? LOST_ENTRY : note));
}

/** Why somebody decided something. The database wants a reason too. */
export function readReason(from, what) {
  const why = from.value.trim();
  if (why.length < 3) throw new Error(what);
  return why;
}

const METHODS = [['cash', 'Cash'], ['mobile_money', 'Mobile money'], ['card', 'Card'], ['bank_transfer', 'Bank transfer']];
export const methodText = (method) => METHODS.find(([value]) => value === method)?.[1] ?? method;

/** "I have seen this money": what these fields say. Once one of them changes, it has to be looked up again. */
export function seenInAccount(...fields) {
  const tick = input('checkbox');
  const clear = () => {
    tick.checked = false;
  };
  for (const box of fields) box.addEventListener('input', clear);
  return {
    clear,
    line: el('label', { class: 'office-tick' }, tick, el('span', null, 'I have seen this money in the account')),
    check() {
      if (!tick.checked) throw new Error('Look in the account first, then tick that you have seen the money there.');
    },
  };
}

/** How this amount came in. Anything but cash counts only once somebody has seen it in the account. */
export function howItCame(amount) {
  const method = el('select', null, METHODS.map(([value, text]) => el('option', { value }, text)));
  const reference = input('text', { maxlength: 64 });
  const seen = seenInAccount(amount, reference);
  const more = el('div', { class: 'office-fields', hidden: true }, field('Transaction number', reference), seen.line);
  method.addEventListener('change', () => {
    more.hidden = method.value === 'cash';
    seen.clear();
  });
  return {
    fields: [field('Paid by', method), more],
    read() {
      if (method.value === 'cash') return { method: 'cash', reference: null };
      if (!reference.value.trim()) throw new Error('Enter the transaction number.');
      seen.check();
      return { method: method.value, reference: reference.value.trim() };
    },
  };
}

/**
 * A form that saves something, once. While it saves, and after a lost answer, its fields
 * stay as they were sent: pressing the button again then finds out whether it was saved.
 *
 * @template Details, Result
 * @param {{
 *   fields: unknown, button: string,
 *   read: () => Details,                                       throws what is wrong with the fields
 *   check?: (details: Details) => Promise<unknown>,            "are you sure?"; false stops
 *   save: (requestId: string, details: Details) => Promise<Result>,
 *   saved: (result: Result, details: Details) => unknown,
 *   refused?: () => unknown,
 *   watched?: boolean,                                         false: harmless to do twice, so nobody who goes on waits for its answer
 * }} options
 */
export function saveForm({ fields, button, read, check, save, saved, refused, watched = true }) {
  const request = createRequest(save);
  const problem = el('p', { role: 'alert' });
  const press = el('button', { type: 'submit' }, button);
  const box = el('fieldset', null, fields);
  let busy = false;
  /** What was sent last. It stays the same until there is an answer. */
  let details;

  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    problem.textContent = '';
    try {
      if (!request.unsure) {
        details = read();
        if (check && !(await check(details))) return;
      }
      box.disabled = true;
      press.textContent = 'Saving…';
      press.disabled = true;
      form.toggleAttribute('data-unsure', watched); // whoever leaves now doesn't know how it ends
      const asked = request.run(details);
      if (watched) onItsWay = Promise.allSettled([onItsWay, asked]);
      const answer = await asked;
      form.removeAttribute('data-unsure'); // before the next page asks
      saved(answer, details);
    } catch (error) {
      problem.textContent = request.unsure
        ? `${error.message} It isn't known yet whether this was saved. Press "Ask again" to find out: nothing is saved twice.`
        : error.message;
      if (!request.unsure) refused?.();
    } finally {
      busy = false;
      form.toggleAttribute('data-unsure', watched && request.unsure);
      box.disabled = request.unsure;
      press.disabled = false;
      press.textContent = request.unsure ? 'Ask again' : button;
    }
  }
  const form = el('form', { class: 'office-form', novalidate: true, onsubmit: submit }, box, problem, press);
  return form;
}
