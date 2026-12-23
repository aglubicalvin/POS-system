import { csvText, normaliseCsv, parseCsv } from '../shared/csv.js';
import { parseGhs } from '../shared/money.js';

/**
 * An employer's payroll report: from a spreadsheet's CSV file to lines for the database.
 * Every row of the file is either a line or named on the page, so nobody goes missing
 * without being seen. Whose line it is, and whether it counts, the database decides.
 */

/** The rows of the file. Employers use any separator, and amounts have commas of their own. */
export function readReport(bytes) {
  const text = csvText(bytes);
  const lines = normaliseCsv(text).split('\n').map((line) => line.replace(/"[^"]*"/g, ''));
  const mostHave = (separator) => lines.filter((line) => line.includes(separator)).length * 2 >= lines.length;
  const rows = parseCsv(text, ['\t', ';'].find(mostHave) ?? ',');
  if (rows.length === 0) throw new Error('This file is empty.');
  return rows;
}

const STAFF = /\b(staff|employee|emp|personnel|payroll|service)\b.*\b(no|num|number|id|code)\b/i;
const AMOUNT = /amount|deduct/i;

/** Which row holds the column names, and what each column holds, when the names say so. */
export function guessColumns(rows) {
  const find = (cells, pattern) => cells.findIndex((cell) => pattern.test(cell));
  const header = rows.slice(0, 20).findIndex(({ cells }) => {
    const staff = find(cells, STAFF);
    return staff >= 0 && find(cells, AMOUNT) >= 0 && find(cells, AMOUNT) !== staff;
  });
  if (header < 0) return { header, staff: -1, name: -1, amount: -1 };
  const { cells } = rows[header];
  return { header, staff: find(cells, STAFF), name: find(cells, /\bname/i), amount: find(cells, AMOUNT) };
}

const amountOf = (text) => parseGhs(text.replace(/^\s*(GHS|GH¢|GH₵|¢|₵)/i, ''));

export function reportLines(rows, { header, staff, name, amount }) {
  if (staff < 0 || amount < 0 || staff === amount) throw new Error('Choose which column holds the staff number and which the amount.');
  const cell = (row, column) => (row.cells[column] ?? '').trim();
  const isTotal = (text) => /^(grand|sub)?[ -]*total/i.test(text);
  // Without column names, whatever stands above the first good line is a heading.
  const start = header >= 0 ? header + 1 : rows.findIndex((row) => cell(row, staff) && amountOf(cell(row, amount)) !== null);

  const [lines, left, problems] = [[], [], []];
  rows.forEach((row, index) => {
    const number = cell(row, staff);
    if (start < 0 || index < start || !number || isTotal(number)) {
      left.push(`Line ${row.line}: ${row.cells.map((text) => text.trim()).filter(Boolean).join(', ')}`);
      return;
    }
    const typed = cell(row, amount);
    const pesewas = amountOf(typed);
    if (/^\d(\.\d+)?E\+?\d+$/i.test(number)) {
      problems.push(`Line ${row.line}: Excel shortened the staff number to "${number}". Format that column as text and save the file again.`);
    } else if (!typed) {
      problems.push(`Line ${row.line} (${number}): there is no amount. Write 0.00 if nothing was deducted.`);
    } else if (pesewas === null) {
      problems.push(`Line ${row.line} (${number}): "${typed}" is not an amount like 325.00.`);
    } else {
      lines.push({ staff_number: number, full_name: name < 0 ? '' : cell(row, name), amount: pesewas });
    }
  });
  return { lines, left, problems };
}
