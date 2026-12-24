import { el, timeText } from '../shared/dom.js';
import { ask as question, countOf, facts, table } from '../shared/parts.js';
import { ask } from './till.js';

/** What the office hasn't got yet, and why. Every record is tried again by itself; managers can hurry it. */
export async function syncPage(app) {
  const [status, problems] = await Promise.all([ask('/api/shop/status'), ask('/api/shop/problems')]);
  app.showSync(status);
  const problem = el('p', { role: 'alert' }, status.problem);

  const act = (path, body) => async ({ target: button }) => {
    button.disabled = true;
    try {
      await ask(path, body);
      await app.reload();
    } catch (error) {
      problem.textContent = error.message;
      button.disabled = false;
    }
  };
  const takeOut = (row) => async (event) => {
    const sure = await question({
      title: `Take out "${row.what}"?`,
      lines: [
        'It is deleted from this till and not sent any more, and neither is an older entry that it replaced.',
        "If it is still needed, type it in again. If the office's answer got lost before, the office may have it already.",
      ],
      button: 'Take out',
    });
    if (sure) await act('/api/shop/problems/remove', { eventId: row.eventId })(event);
  };

  return [
    el('h1', null, 'Sync with the office'),
    problem,
    facts([
      ['Last synced', status.lastSyncedAt ? timeText(status.lastSyncedAt) : 'Not yet'],
      ['Not in the office yet', countOf(status.toSend, 'record')],
      ['Refused by the office', countOf(status.refused, 'record')],
    ]),
    status.clockAheadMinutes !== null && el('p', { class: 'till-notice' }, clock(status.clockAheadMinutes)),
    problems.length > 0
      ? table('Not in the office yet', [
        { title: 'What', cell: (row) => row.what },
        { title: 'Till', cell: (row) => row.till },
        { title: 'From', cell: (row) => timeText(row.at) },
        { title: 'Why', long: true, cell: (row) => row.reason },
        {
          title: '',
          cell: (row) => row.canRemove
            && el('button', { type: 'button', class: 'is-small is-danger', 'aria-label': `Take out: ${row.what}`, onclick: takeOut(row) }, 'Take out'),
        },
      ], problems, '')
      : el('p', null, status.toSend > 0 ? 'The rest is on its way.' : 'Everything is in the office.'),
    el('div', { class: 'office-buttons' }, el('button', { type: 'button', onclick: act('/api/shop/problems/retry', {}) }, 'Try again now')),
  ];
}

const clock = (minutes) =>
  `The clock of the server PC is ${countOf(Math.abs(minutes), 'minute')} ${minutes > 0 ? 'ahead' : 'behind'}. Set it right, because sales are saved with its time.`;
