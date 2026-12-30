import { dayText, el, fill } from '../shared/dom.js';
import { field, input } from '../shared/parts.js';
import { ask } from './till.js';

const WAIT_MS = 10_000;

/**
 * A list of some days, page by page, newest first, with fields to narrow it down. The till
 * server answers with { today, from, to, count, more }, and without days it takes today's.
 * What was on the screen always goes away before something else is asked for, so nothing old
 * ever passes for an answer.
 *
 * @param {{
 *   path: string,
 *   inBody?: boolean,                                   send the filters in the body: they can name a person
 *   what: string,                                       what is listed, such as "Sales"
 *   filters: Array<[name: string, label: string, control: HTMLInputElement | HTMLSelectElement] | false>,
 *   first?: (answer: object) => void,                   with the first answer: to fill in choices
 *   rows: (answer: object) => Array<object>,
 *   idOf: (row: object) => string,
 *   show: (answer: object, list: { oneDay: boolean, searched: boolean, reload: (focus?: string) => void }) => Node,
 * }} options `reload` can put the focus on the element with that data-row
 */
export function pagedList({ path, inBody, what, filters, first, rows, idOf, show }) {
  // Empty until the first answer: the till server says which day it is, not this PC's clock.
  const from = input('date');
  const to = input('date');
  const more = filters.filter(Boolean);
  const holder = el('div', { 'aria-live': 'polite' });
  /** The last row of each page before this one, and how many rows those pages had. */
  let before = [];
  let asked = 0;
  let answered = false;

  async function load(focus) {
    const mine = (asked += 1);
    fill(holder, el('p', { class: 'till-muted' }, 'Loading…'));
    const typed = Object.fromEntries(more.map(([name, , control]) => [name, control.value.trim()]));
    const wanted = Object.fromEntries(Object.entries({ from: from.value, to: to.value, ...typed, after: before.at(-1)?.id }).filter(([, value]) => value));
    try {
      const answer = await (inBody ? ask(path, wanted, { within: WAIT_MS }) : ask(`${path}?${new URLSearchParams(wanted)}`, null, { within: WAIT_MS }));
      if (mine !== asked) return;
      from.value = answer.from;
      to.value = answer.to;
      if (!answered) first?.(answer);
      answered = true;
      fill(holder, page(answer, Object.values(typed).some(Boolean)));
      if (focus) holder.querySelector(`[data-row="${CSS.escape(focus)}"]`)?.focus();
    } catch (error) {
      if (mine !== asked) return;
      fill(holder, el('p', { role: 'alert' }, error.message), el('button', { type: 'button', onclick: () => load() }, 'Try again'));
    }
  }

  function page(answer, searched) {
    const shown = rows(answer);
    const oneDay = answer.from === answer.to;
    const start = before.reduce((sum, { size }) => sum + size, 0);
    const go = (pages) => () => {
      before = pages;
      load();
    };
    return [
      shown.length > 0 && el('p', { class: 'till-muted' },
        `${what} ${start + 1} to ${start + shown.length} of ${answer.count}, ${oneDay ? dayText(answer.from) : `${dayText(answer.from)} to ${dayText(answer.to)}`}`),
      show(answer, { oneDay, searched, reload: (row) => holder.isConnected && load(row) }),
      (start > 0 || answer.more) && el('div', { class: 'office-buttons' },
        el('button', { type: 'button', disabled: start === 0, onclick: go(before.slice(0, -1)) }, 'Newer'),
        el('button', { type: 'button', disabled: !answer.more, onclick: go([...before, { id: shown.length ? idOf(shown.at(-1)) : '', size: shown.length }]) }, 'Older')),
    ];
  }

  function search(event) {
    event?.preventDefault();
    before = [];
    load();
  }
  for (const control of [from, to, ...more.map(([, , each]) => each)]) control.addEventListener('change', () => search());
  load();
  return [
    el('form', { class: 'office-form', novalidate: true, onsubmit: search },
      el('div', { class: 'office-fields is-tight' },
        field('From', from), field('To', to), more.map(([, label, control]) => field(label, control)),
        el('button', { type: 'submit' }, 'Search'))),
    holder,
  ];
}

/** A list to choose one from, or none: "All cashiers". */
export const choice = (all, options = []) => el('select', null, el('option', { value: '' }, all), options.map(([value, text]) => el('option', { value }, text)));

/** Adds the staff to such a list. */
export const addPeople = (select, people) => select.append(...people.map((person) => el('option', { value: person.userId }, person.fullName)));
