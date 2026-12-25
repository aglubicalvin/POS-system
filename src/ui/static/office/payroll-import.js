import { el, fill, monthText } from '../shared/dom.js';
import { moneyLong } from '../shared/money.js';
import { ask, countOf, field, input, saveForm, table } from '../shared/parts.js';
import { guessColumns, readReport, reportLines } from './payroll-report.js';

const split = (matched, review, amount) => `Matches: ${countOf(matched, 'line')}${amount === undefined ? '' : `, ${moneyLong(amount)}`}. Needs a decision: ${countOf(review, 'line')}.`;

/**
 * Importing the employer's report of a month: choose the file, see what the database makes
 * of every line, then import it. Nothing is money received yet.
 *
 * @param people  the month's rows of payroll_month_overview
 * @param counted  lines of earlier reports of this month that count
 */
export function importCard(app, month, people, counted) {
  const file = input('file', { accept: '.csv,.txt,text/csv' });
  const columns = el('div', { class: 'office-fields' });
  const preview = el('div', { 'aria-live': 'polite' });
  let rows = null;
  let read = () => null;
  /** What the preview shows and the button imports: always the same lines. */
  let ready = null;
  let asked = 0;

  async function choose() {
    const mine = (asked += 1);
    [rows, ready] = [null, null];
    fill(columns);
    fill(preview);
    const [picked] = file.files;
    if (!picked) return;
    try {
      const bytes = await picked.arrayBuffer();
      if (mine !== asked) return; // another file was chosen meanwhile
      rows = readReport(bytes);
    } catch (error) {
      return mine === asked && fill(preview, el('p', { role: 'alert' }, error.message));
    }
    const guess = guessColumns(rows);
    const named = rows[Math.max(guess.header, 0)].cells;
    const widest = Math.max(...rows.map((row) => row.cells.length));
    const select = (column, otherwise) => el('select', { onchange: check }, el('option', { value: -1 }, otherwise),
      Array.from({ length: widest }, (_, n) => el('option', { value: n, selected: n === column }, `Column ${n + 1}${named[n]?.trim() ? `: ${named[n].trim()}` : ''}`)));
    const [staff, name, amount] = [select(guess.staff, 'Choose a column'), select(guess.name, 'Not in the file'), select(guess.amount, 'Choose a column')];
    fill(columns, field('Staff number', staff), field('Name', name), field('Amount', amount));
    read = () => reportLines(rows, { header: guess.header, staff: Number(staff.value), name: Number(name.value), amount: Number(amount.value) });
    await check();
  }

  async function check() {
    const mine = (asked += 1);
    ready = null;
    const show = (...nodes) => mine === asked && fill(preview, nodes);
    try {
      const { lines, left, problems } = read();
      if (problems.length) return show(el('p', { role: 'alert' }, 'Put this right in the file, then choose it again.'), list(problems));
      if (lines.length === 0) throw new Error('No line of this file has a staff number and an amount.');
      show(el('p', { class: 'till-muted' }, 'Checking the lines…'));
      const answer = await app.connection.call('admin_preview_payroll_report', { p_month: month, p_lines: lines });
      const fresh = answer.filter((line) => !line.already);
      const matched = fresh.filter((line) => line.state === 'matched');
      if (mine !== asked) return;
      ready = { lines, fresh: fresh.length, matched: matched.length, amount: matched.reduce((sum, line) => sum + line.amount, 0) };
      show(...report(answer, left));
    } catch (error) {
      show(el('p', { role: 'alert' }, error.message));
    }
  }

  function report(answer, left) {
    const isIn = (row) => answer.some((line) => line.deduction_id === row.deduction_id);
    const named = (row) => `${row.full_name} (${row.staff_number ?? 'no staff number'}), ${moneyLong(row.due)} due`;
    const absent = people.filter((row) => row.due > 0 && !isIn(row));
    const stillCounts = absent.filter((row) => counted.some((line) => line.deduction_id === row.deduction_id));
    const missing = absent.filter((row) => !stillCounts.includes(row));
    const already = answer.length - ready.fresh;
    return [
      el('p', null, `${split(ready.matched, ready.fresh - ready.matched, ready.amount)}${already ? ` Imported before, and left as it is: ${countOf(already, 'line')}.` : ''}`),
      table('What the report says', [
        { title: 'Staff no.', cell: (line) => line.staff_number },
        { title: 'Name in the report', cell: (line) => line.full_name },
        { title: 'Our customer', cell: (line) => line.customer },
        { title: 'Deducted', number: true, cell: (line) => moneyLong(line.amount) },
        { title: 'Due', number: true, cell: (line) => moneyLong(line.due) },
        { title: 'Result', long: true, cell: (line) => (line.already ? 'Imported before' : line.state === 'matched' ? 'Matches' : `Needs a decision: ${line.reason}`) },
      ], answer, ''),
      missing.length > 0 && [el('h3', null, 'Due this month, but not in this file'), list(missing.map(named))],
      stillCounts.length > 0 && [
        el('h3', null, 'In an earlier report, but not in this file'),
        el('p', null, 'Their earlier line still counts. Set it aside if the employer took them off.'), list(stillCounts.map(named)),
      ],
      left.length > 0 && [el('h3', null, 'Rows of the file that are left out'), list(left)],
    ];
  }

  file.addEventListener('change', () => void choose());
  return el('section', { class: 'office-card' }, el('h2', null, `Import the employer's report of ${monthText(month)}`), saveForm({
    button: 'Import this report',
    fields: [el('div', { class: 'office-fields' }, field('File', file, 'A CSV file. In Excel choose File, Save as, and the type CSV.')), columns, preview],
    read() {
      if (!rows) throw new Error('Choose the file first.');
      if (!ready) throw new Error('This file can\'t be imported yet. Look at what is written above.');
      if (ready.fresh === 0) throw new Error('Everything in this file was imported before.');
      return { name: file.files[0].name, ...ready };
    },
    check: ({ name, fresh, matched }) => ask({
      title: `Import ${name} for ${monthText(month)}?`,
      lines: [split(matched, fresh - matched), 'Look at the month once more: every month\'s report looks alike.', 'No money is recorded yet.'],
      button: 'Import it',
    }),
    save: (id, { name, lines }) => app.connection.call('admin_import_payroll_report', { p_request_id: id, p_month: month, p_file_name: name, p_lines: lines }),
    // Without a report_id somebody else imported the same lines meanwhile.
    saved: (answer, { name }) => app.reload(`${name} is imported.${answer.report_id ? ` ${split(answer.matched, answer.review)}` : ''}`),
    // Somebody may have imported or decided something meanwhile.
    refused: () => rows && check(),
  }));
}

const list = (texts) => el('ul', null, texts.map((text) => el('li', null, text)));
