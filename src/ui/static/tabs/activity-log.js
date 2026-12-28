import { el, timeText } from '../shared/dom.js';
import { table } from '../shared/parts.js';
import { addPeople, choice, pagedList } from './paged-list.js';

const detailText = (detail) => `${detail.label}: ${'to' in detail ? `${detail.from} → ${detail.to}` : detail.text}`;

/** Who did what at the tills, for managers and admins, to read. The till server decides what is shown. */
export function activityLogPage() {
  const person = choice('Everybody', [['nobody', 'The till itself']]);
  const type = choice('Everything');
  return [
    el('h1', null, 'Activity log'),
    el('p', { class: 'till-muted' }, 'Only what happened on this shop\'s till server. What is done in the office pages is not in this list.'),
    pagedList({
      path: '/api/activity',
      what: 'Entries',
      filters: [['person', 'Person', person], ['type', 'Type', type]],
      first(answer) {
        addPeople(person, answer.people);
        type.append(...answer.types.map(([value, text]) => el('option', { value }, text)));
      },
      rows: (answer) => answer.entries,
      idOf: (entry) => entry.id,
      show: (answer, { oneDay, searched }) => table('Activity', [
        { title: 'When and who', cell: (entry) => [
          el('div', null, oneDay ? timeText(entry.at).slice(-5) : timeText(entry.at)),
          el('div', null, entry.who),
          el('div', { class: 'till-muted' }, entry.till),
        ] },
        { title: 'What happened', long: true, cell: (entry) => [el('strong', null, entry.what), entry.details.map((detail) => el('div', null, detailText(detail)))] },
      ], answer.entries, searched ? 'Nothing matches.' : oneDay && answer.from === answer.today ? 'Nothing yet today.' : 'Nothing on these days.'),
    }),
  ];
}
