import { describe, expect, it } from 'vitest';
import { parseCsv } from '../src/domain/import.ts';
import { csvText } from '../src/ui/static/shared/csv.js';
import { guessColumns, readReport, reportLines } from '../src/ui/static/office/payroll-report.js';

/** The employer's payroll report: any spreadsheet's CSV, every row either a line or named. Invented people. */
const bytes = (text: string) => new TextEncoder().encode(text);
const read = (text: string) => {
  const rows = readReport(bytes(text));
  return { rows, ...reportLines(rows, guessColumns(rows)) };
};

describe('the text of a CSV file', () => {
  it('is read whatever alphabet the spreadsheet saved it in', () => {
    expect(csvText(bytes('\uFEFFÉsi'))).toBe('Ési');
    expect(csvText(Uint8Array.of(0xc9, 0x73, 0x69))).toBe('Ési'); // Excel's plain "CSV"
    expect(csvText(Uint8Array.of(0xff, 0xfe, 0xc9, 0, 0x73, 0, 0x69, 0))).toBe('Ési'); // "Unicode text"
  });

  it('is never made of an Excel file', () => {
    expect(() => csvText(bytes('PK\u0003\u0004 and more'))).toThrow('Save as');
    expect(() => readReport(bytes(' \n\n'))).toThrow('empty');
  });

  it('is split the same way as the till\'s own imports', () => {
    expect(parseCsv('a;b\r\n"x;1";"say ""hi"""\n\n')).toEqual([{ line: 1, cells: ['a', 'b'] }, { line: 2, cells: ['x;1', 'say "hi"'] }]);
    expect(() => parseCsv('a,b\n"x,1')).toThrow('line 2');
  });
});

describe('an employer\'s report', () => {
  it('gives its lines in pesewas, and names every row it leaves out', () => {
    const { lines, left, problems } = read([
      'GHANA WATER LTD,,,', 'Payroll deductions December 2026,,,', 'S/N,STAFF NO.,EMPLOYEE NAME,AMOUNT (GHS)',
      '1,00100,Kofi Boateng,325.00', '2, S-200 ,"Mensah, Esi","1,250.50"', '3,S-300,,GHS 40', ',,TOTAL,"1,615.50"', ',Total,,"1,615.50"',
    ].join('\r\n'));
    expect(problems).toEqual([]);
    expect(lines).toEqual([
      { staff_number: '00100', full_name: 'Kofi Boateng', amount: 32_500 },
      { staff_number: 'S-200', full_name: 'Mensah, Esi', amount: 125_050 },
      { staff_number: 'S-300', full_name: '', amount: 4_000 },
    ]);
    expect(left).toEqual([
      'Line 1: GHANA WATER LTD', 'Line 2: Payroll deductions December 2026', 'Line 3: S/N, STAFF NO., EMPLOYEE NAME, AMOUNT (GHS)',
      'Line 7: TOTAL, 1,615.50', 'Line 8: Total, 1,615.50',
    ]);
  });

  it('never guesses an amount or a staff number it can\'t read', () => {
    const { lines, problems } = read('Staff ID;Name;Deduction\nS-1;Kofi;325,00\nS-2;Esi;-40.00\nS-3;Yaa;\n1.00123E+11;Ama;10.00\nS-5;Adu;0\n1,00123E+11;Efua;10.00\n');
    expect(problems).toEqual([
      'Line 2 (S-1): "325,00" is not an amount like 325.00.',
      'Line 3 (S-2): "-40.00" is not an amount like 325.00.',
      'Line 4 (S-3): there is no amount. Write 0.00 if nothing was deducted, or delete this row if it is not a person.',
      'Line 5: Excel shortened the staff number to "1.00123E+11". Format that column as text and save the file again.',
      'Line 7: Excel shortened the staff number to "1,00123E+11". Format that column as text and save the file again.',
    ]);
    expect(lines).toEqual([{ staff_number: 'S-5', full_name: 'Adu', amount: 0 }]);
  });

  const torn = (line: number, columns: number, instead = 3) => `Line ${line} has ${columns} columns instead of ${instead}. `
    + 'A name or an amount with a comma in it needs quotes around it: save the list as CSV from Excel again, with a name above every column.';
  const chosen = (text: string) => reportLines(readReport(bytes(text)), { header: -1, staff: 0, name: 1, amount: 2 });

  it('refuses a row that a comma without quotes has torn apart', () => {
    const { lines, problems } = read('Staff No,Name,Amount\n00456,Ama Owusu,1,250.00\n00123,Mensah, Kofi,2,325.00\nS-3,Yaa,40.00,,\nS-4,Adu\n');
    expect(problems).toEqual([
      torn(2, 4), torn(3, 5), 'Line 5 (S-4): there is no amount. Write 0.00 if nothing was deducted, or delete this row if it is not a person.',
    ]);
    expect(lines).toEqual([{ staff_number: 'S-3', full_name: 'Yaa', amount: 4_000 }]);
    // The name moved the amount, and another amount stands where it was.
    expect(read('Staff No,Name,Basic pay,Deduction,Remarks\nS-1,Mensah, Kofi,2500.00,325.00,').problems).toEqual([torn(2, 6, 5)]);
    // Without column names, the shortest line shows how many columns there are.
    expect(chosen('S-1,Kofi,1,250.00\nS-2,Esi,325.00').problems).toEqual([torn(1, 4)]);
  });

  it('refuses an amount in two pieces, also where the row is no longer than its heading', () => {
    const pieces = (line: number, who: string, one: string, two: string) => `Line ${line} (${who}): "${one}" and "${two}" next to it may be one amount with a comma in it. `
      + `Write ${one}${two} if it is, or ${one}.00 if it is not.`;
    for (const heading of ['Staff No,Name,Amount,Remarks', 'Staff No,Name,Amount,Paid,Remarks']) {
      const { lines, problems } = read(`${heading}\nS-4,Yaa,325.00,\nS-8,Adu,1,040.00\nS-9,Esi,GHS 12,500\n`);
      expect(problems).toEqual([pieces(3, 'S-8', '1', '040.00'), pieces(4, 'S-9', 'GHS 12', '500')]);
      expect(lines).toEqual([{ staff_number: 'S-4', full_name: 'Yaa', amount: 32_500 }]);
    }
    expect(chosen('S-4,Yaa,325.00,Accounts\nS-8,Adu,1,040.00').problems).toEqual([pieces(2, 'S-8', '1', '040.00')]);
  });

  it('takes a correct file whose rows are longer than its heading', () => {
    const both = [{ staff_number: 'S-4', full_name: 'Yaa', amount: 32_500 }, { staff_number: 'S-8', full_name: 'Adu', amount: 104_000 }];
    for (const heading of ['Staff No,Name,Amount,', 'Staff No,Name,Amount']) {
      expect(read(`${heading}\nS-4,Yaa,325.00,GCB\nS-8,Adu,1040.00,ADB`)).toMatchObject({ lines: both, problems: [] });
    }
    for (const text of ['S-4,Yaa,325.00,Accounts\nS-8,Adu,1040.00,Stores\nTOTAL,,1365.00', 'S-4,Yaa,325.00\nS-8,Adu,1040.00,arrears']) {
      expect(chosen(text)).toMatchObject({ lines: both, problems: [] });
    }
  });

  it('knows a row of totals wherever the word stands', () => {
    const { lines, left, problems } = read('Staff No,Name,Amount\nS-1,Kofi,325.00\nDept A Total,,325.00\nSubtotal,,325.00\n1,GRAND TOTALS,325.00\nS-4,Yaa Total,325.00\n');
    expect(problems).toEqual([]);
    expect(lines.map((l) => l.staff_number)).toEqual(['S-1', 'S-4']); // Yaa is a person
    expect(left.slice(1)).toEqual(['Line 3: Dept A Total, 325.00', 'Line 4: Subtotal, 325.00', 'Line 5: 1, GRAND TOTALS, 325.00']);
  });

  it('lets somebody choose when two columns could be the one', () => {
    const rows = readReport(bytes('Staff No,Name,Loan amount,Deduction\nS-1,Kofi,3900.00,325.00'));
    expect(guessColumns(rows)).toEqual({ header: 0, staff: 0, name: 1, amount: -1 });
    expect(() => reportLines(rows, guessColumns(rows))).toThrow('Choose which column');
    expect(reportLines(rows, { ...guessColumns(rows), amount: 3 }).lines).toEqual([{ staff_number: 'S-1', full_name: 'Kofi', amount: 32_500 }]);
    expect(guessColumns(readReport(bytes('Staff No,Payroll No,Amount\n1,2,3.00')))).toEqual({ header: 0, staff: -1, name: -1, amount: 2 });
  });

  it('takes any separator, also next to commas in amounts', () => {
    for (const separator of [';', '\t']) {
      expect(read(['Employee number', 'Amount'].join(separator) + `\nS-1${separator}1,300.00\nS-2${separator}2,000.00`).lines.map((l) => l.amount)).toEqual([130_000, 200_000]);
    }
    expect(read('Staff no,Name,Amount\nS-1,"Kofi; Esi",5.00\nS-2,"A; B",6.00').lines).toHaveLength(2);
  });

  it('without column names it recognises, waits until somebody chooses the columns', () => {
    const rows = readReport(bytes('REPORT,,\nNUM,WHO,GH\nS-1,Kofi,325.00\nS-2,Esi,40.00'));
    expect(guessColumns(rows)).toEqual({ header: -1, staff: -1, name: -1, amount: -1 });
    expect(() => reportLines(rows, guessColumns(rows))).toThrow('Choose which column holds the staff number and which the amount.');
    const chosen = reportLines(rows, { header: -1, staff: 0, name: 1, amount: 2 });
    expect(chosen.lines.map((l) => l.staff_number)).toEqual(['S-1', 'S-2']);
    expect(chosen.left).toEqual(['Line 1: REPORT', 'Line 2: NUM, WHO, GH']);
  });
});
