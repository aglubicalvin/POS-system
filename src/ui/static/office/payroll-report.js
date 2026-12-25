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
const TOTAL = /(\b|sub|grand)[ -]*totals?\b/i;
/** Under "Name" it must be the whole cell: somebody may be called Total. */
const ONLY_TOTAL = /^(sub|grand)?[ -]*totals?[ .:]*$/i;

/**
 * Which row holds the column names, and what each column holds, when the names say so. When
 * two columns could be the one (a loan's amount and the deduction), somebody has to choose.
 */
export function guessColumns(rows) {
  const kinds = rows.slice(0, 20).map(({ cells }) => {
    const all = (pattern) => cells.flatMap((cell, column) => (pattern.test(cell) ? [column] : []));
    const staff = all(STAFF);
    return { staff, amount: all(AMOUNT).filter((column) => !staff.includes(column)) };
  });
  const header = kinds.findIndex(({ staff, amount }) => staff.length > 0 && amount.length > 0);
  if (header < 0) return { header, staff: -1, name: -1, amount: -1 };
  const only = (columns) => (columns.length === 1 ? columns[0] : -1);
  return {
    header, staff: only(kinds[header].staff), name: rows[header].cells.findIndex((cell) => /\bname/i.test(cell)), amount: only(kinds[header].amount),
  };
}

const CURRENCY = /^\s*(GHS|GH¢|GH₵|¢|₵)/i;
const amountOf = (text) => parseGhs(text.replace(CURRENCY, ''));
/** "1" and "040.00": what 1,040.00 becomes when nothing says that its comma is not a separator. */
const isInPieces = (one, two) => /^\s*\d{1,3}$/.test(one.replace(CURRENCY, '')) && /^\d{3}(\.\d{1,2})?$/.test(two);

export function reportLines(rows, { header, staff, name, amount }) {
  if (staff < 0 || amount < 0 || staff === amount) throw new Error('Choose which column holds the staff number and which the amount.');
  const cell = (row, column) => (row.cells[column] ?? '').trim();
  const isTotal = (row) => TOTAL.test(cell(row, staff)) || ONLY_TOTAL.test(cell(row, name));
  const isGood = (row) => cell(row, staff) !== '' && !isTotal(row) && amountOf(cell(row, amount)) !== null;
  // Without column names, whatever stands above the first good line is a heading.
  const start = header >= 0 ? header + 1 : rows.findIndex(isGood);
  const columns = header >= 0 ? rows[header].cells.length : Math.min(...rows.filter(isGood).map((row) => row.cells.length));
  // A comma without quotes moves everything after it, so what stands under "Amount" is something else.
  // It can only have moved by as many cells as the row has too many.
  const isTorn = (row) => {
    const tooMany = row.cells.length - columns;
    return tooMany > 0 && row.cells.slice(amount + 1, amount + 1 + tooMany).some((text) => amountOf(text) !== null);
  };

  const [lines, left, problems] = [[], [], []];
  rows.forEach((row, index) => {
    const number = cell(row, staff);
    if (start < 0 || index < start || !number || isTotal(row)) {
      left.push(`Line ${row.line}: ${row.cells.map((text) => text.trim()).filter(Boolean).join(', ')}`);
      return;
    }
    const typed = cell(row, amount);
    const pesewas = amountOf(typed);
    const next = cell(row, amount + 1);
    if (isTorn(row)) {
      problems.push(`Line ${row.line} has ${row.cells.length} columns instead of ${columns}. `
        + 'A name or an amount with a comma in it needs quotes around it: save the list as CSV from Excel again, with a name above every column.');
    } else if (isInPieces(typed, next)) {
      problems.push(`Line ${row.line} (${number}): "${typed}" and "${next}" next to it may be one amount with a comma in it. `
        + `Write ${typed}${next} if it is, or ${typed}.00 if it is not.`);
    } else if (/^\d([.,]\d+)?E\+?\d+$/i.test(number)) {
      problems.push(`Line ${row.line}: Excel shortened the staff number to "${number}". Format that column as text and save the file again.`);
    } else if (!typed) {
      problems.push(`Line ${row.line} (${number}): there is no amount. Write 0.00 if nothing was deducted, or delete this row if it is not a person.`);
    } else if (pesewas === null) {
      problems.push(`Line ${row.line} (${number}): "${typed}" is not an amount like 325.00.`);
    } else {
      lines.push({ staff_number: number, full_name: name < 0 ? '' : cell(row, name), amount: pesewas });
    }
  });
  return { lines, left, problems };
}
