/**
 * CSV files that a spreadsheet saved. The till's product import and the office's payroll
 * reports read them the same way.
 */

/** The text a spreadsheet saved, the same whatever line endings or BOM it used. */
export function normaliseCsv(text) {
  return text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

/**
 * RFC 4180 CSV: quoted fields, "" for a quote, commas (or semicolons, as some Excel setups
 * write) between fields. Each row says on which line of the file it starts.
 */
export function parseCsv(text, separator = usualSeparator(text)) {
  const source = normaliseCsv(text);
  const rows = [];
  let cells = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === '\n') line += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === separator) {
      cells.push(cell);
      cell = '';
    } else if (ch === '\n') {
      cells.push(cell);
      rows.push({ line: rowLine, cells });
      cells = [];
      cell = '';
      line += 1;
      rowLine = line;
    } else cell += ch;
  }
  if (quoted) throw new Error(`a quote opened on line ${rowLine} is never closed`);
  cells.push(cell);
  rows.push({ line: rowLine, cells });
  return rows.filter((row) => row.cells.some((c) => c.trim() !== ''));
}

function usualSeparator(text) {
  const [firstLine] = normaliseCsv(text).split('\n', 1);
  return firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
}

/** Excel saves "CSV" in the Windows alphabet, "CSV UTF-8" in UTF-8 and "Unicode text" in UTF-16. */
export function csvText(from) {
  const bytes = new Uint8Array(from);
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) throw new Error('This is an Excel file. In Excel choose File, Save as, and the type CSV.');
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}
