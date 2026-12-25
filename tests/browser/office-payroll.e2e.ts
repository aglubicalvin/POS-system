import type { FakeOffice } from '../helpers/fake-office.ts';
import { expect, heading, open, shop, test } from './office-fixture.ts';

/** The office's payroll page, from the employer's file to money in the bank. Invented people. */

const month = (name: string, staff: string, more: object = {}) => ({
  deduction_id: `month-${staff}`, deduction_month: '2026-12', customer_id: `customer-${staff}`, staff_number: staff, full_name: name,
  company: 'Ghana Water', amount: 32_500, due: 32_500, received_amount: 0, state: 'expected', ...more,
});
const line = (staff: string, report: string, more: object = {}) => ({
  line_id: `line-${staff}-${report}`, report_id: report, staff_number: staff, full_name: null, amount: 32_500, customer_id: `customer-${staff}`,
  deduction_id: `month-${staff}`, state: 'matched', reason: null, note: null, receipt_id: null, customers: { full_name: `Our ${staff}` }, ...more,
});
const report = (id: string, more: object = {}) => ({
  report_id: id, deduction_month: '2026-12', file_name: `${id}.csv`, imported_at: '2026-12-30T09:00:00Z', discarded_at: null, discard_reason: null, ...more,
});

/** December: one paid, one matched, one with another amount, one nobody knows, Yaa, whom no report names, and Abena, who paid a part. */
function december(office: FakeOffice) {
  shop(office);
  Object.assign(office.rows, {
    payroll_month_overview: [
      month('Ama Sarpong', 'S-1', { due: 0, received_amount: 32_500, state: 'paid' }), month('Kofi Boateng', 'S-2', { state: 'matched' }),
      month('Esi Mensah', 'S-3', { state: 'review' }), month('Yaa Owusu', 'S-4', { state: 'missing' }),
      month('Abena Darko', 'S-5', { due: 12_500, received_amount: 20_000, state: 'part_paid' }),
      month('Last Month', 'S-1', { deduction_month: '2026-11' }),
    ],
    payroll_reports: [report('first'), report('second', { imported_at: '2026-12-30T10:00:00Z' }), report('wrong', { discarded_at: '2026-12-30T08:00:00Z', discard_reason: 'November\'s file' })],
    payroll_report_lines: [
      line('S-1', 'first', { state: 'paid', receipt_id: 'receipt-1' }), line('S-2', 'first'),
      line('S-3', 'second', { amount: 20_000, state: 'review', reason: 'GHS 325.00 is due this month', note: 'Esi was on leave' }),
      line('S-9', 'second', { state: 'review', reason: 'no customer has this staff number', customer_id: null, deduction_id: null, customers: null }),
      line('S-4', 'wrong', { state: 'set_aside' }),
    ],
    payroll_take_backs: [],
    payroll_receipts: [{ request_id: 'receipt-1', received_on: '2026-12-30', reference: 'BT-1', total: 32_500, transfer_total: 100_000, recorded_at: '2026-12-30T11:00:00Z' }],
    customers: [
      { customer_id: 'customer-S-2', full_name: 'Kofi Boateng', staff_number: 'S-2', company: 'Ghana Water', phone: '0240000000', is_active: true },
      { customer_id: 'customer-S-3', full_name: 'Esi Mensah', staff_number: 'S-3', company: null, phone: null, is_active: true },
    ],
  });
}

const file = (text: string, name = 'december.csv') => ({ name, mimeType: 'text/csv', buffer: Buffer.from(text) });

test.beforeEach(({ page }) => page.clock.setFixedTime('2026-12-31T10:00:00Z'));

for (const [width, height] of [[1280, 800], [360, 800]] as const) {
  test(`shows a month in plain words, and fits the screen (${width} px)`, async ({ page, till, office }) => {
    december(office);
    await page.setViewportSize({ width, height });
    await open(page, till, office, 'admin', '#payroll');
    await expect(heading(page, 'Payroll deductions')).toBeVisible();
    await expect(page.locator('.office-facts').first()).toHaveText(
      'ReceivedGHS 525.00Still dueGHS 1,100.00Matched, money not in yetGHS 325.00Lines that need a decision2');
    const people = page.getByRole('region', { name: 'Due this month' }).locator('tbody tr');
    await expect(people.locator('td:last-child')).toHaveText(['Paid', 'Matched, money not in yet', 'Needs a decision', 'Not in the report', 'Part paid']);
    await expect(page.getByText('Received is what came off the salary for this month, also when some of it paid another month.')).toBeVisible();
    await expect(page.getByRole('region', { name: 'Imported reports' })).toContainText('Discarded: November\'s file');
    // The discarded report's lines are nowhere to decide about.
    await expect(page.getByRole('region', { name: 'Needs a decision' }).locator('tbody tr')).toHaveCount(2);
    expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    await page.getByLabel('Month', { exact: true }).fill('2026-11');
    await expect(page.getByRole('link', { name: 'Last Month' })).toBeVisible();
    expect(page.url()).toContain('#payroll/2026-11');
  });
}

test('a month that never came off a salary says how it was settled', async ({ page, till, office }) => {
  december(office);
  /** `paid`: the amounts that settled it, the line of the employer's report that brought them, if any, and who recorded it. */
  const settled = (name: string, waived: number, ...paid: Array<[number, string?, (string | null)?]>) => {
    office.rows.payroll_month_overview!.push(month(name, name, { due: 0, state: 'nothing_due' }));
    office.rows.hire_purchase_payments!.push({
      hp_payment_id: name, deduction_id: `month-${name}`, waived_amount: waived, paid_amount: 32_500 - waived,
      hire_purchase_allocations: paid.map(([amount, line = null, by = 'an-admin']) => ({ amount, hire_purchase_receipts: { payroll_line_id: line, recorded_by: by } })),
    });
  };
  office.rows.hire_purchase_payments = [];
  settled('Hand', 0, [20_000], [12_500]);
  settled('Hand-and-waived', 12_500, [20_000]);
  settled('Waived', 32_500);
  settled('November', 0, [32_500, 'line-of-november']);
  settled('Both', 0, [2_500, 'line-of-november'], [30_000]);
  // From before the reports: the old app's payroll form didn't note who used it, and once saved no payment at all.
  settled('Old-form', 0, [32_500, undefined, null]);
  settled('Old-mark', 0);
  await open(page, till, office, 'manager', '#payroll');
  const state = (name: string) => page.getByRole('region', { name: 'Due this month' })
    .locator('tr', { has: page.getByRole('link', { name, exact: true }) }).locator('td:last-child');
  await expect(state('Hand')).toHaveText('Paid by hand');
  await expect(state('Hand-and-waived')).toHaveText('Paid by hand, the rest waived');
  await expect(state('Waived')).toHaveText('Waived');
  await expect(state('November')).toHaveText('Paid from another month\'s deduction');
  await expect(state('Both')).toHaveText('Paid by hand and from another month\'s deduction');
  await expect(state('Old-form')).toHaveText('Paid by a deduction recorded in the old app');
  await expect(state('Old-mark')).toHaveText('Marked as paid in the old app');
});

test('a manager can write a note, and nothing else', async ({ page, till, office }) => {
  december(office);
  await open(page, till, office, 'manager', '#payroll');
  await expect(page.getByRole('region', { name: 'Matched lines' })).toBeVisible();
  await expect(page.getByRole('button', { name: /Count|Set aside|Record|Discard|Correct|Import/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Add a note: S-3' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Save the note' }).click();
  await expect(dialog.getByText('Write the note first.')).toBeVisible();
  await dialog.getByLabel('Note').fill('On half pay this month');
  await dialog.getByRole('button', { name: 'Save the note' }).click();
  await expect(page.getByText('The note is saved.')).toBeVisible();
  expect(office.calls).toEqual([{ name: 'office_note_payroll_line', args: { p_line_id: 'line-S-3-second', p_note: 'On half pay this month' } }]);
});

test.describe('importing a report', () => {
  /** Answers as the database would for December: S-2 and S-4 have GHS 325.00 due. */
  const check = ({ p_lines }: Record<string, any>) => p_lines.map((given: any) => {
    const name = { 'S-2': 'Kofi Boateng', 'S-4': 'Yaa Owusu' }[given.staff_number as string];
    const reason = !name ? 'no customer has this staff number' : given.amount === 32_500 ? null : 'GHS 325.00 is due this month';
    return { ...given, already: false, customer: name ?? null, deduction_id: name ? `month-${given.staff_number}` : null, due: name ? 32_500 : 0, state: reason ? 'review' : 'matched', reason };
  });

  /** The same request again gets the same answer. */
  const imported = () => ({ already: 0, matched: 1, matched_amount: 32_500, review: 1, report_id: 'new' });

  test('asks first of which month the report is', async ({ page, till, office }) => {
    december(office);
    await open(page, till, office, 'admin', '#payroll');
    // On the first days of a month everybody has last month's report in hand.
    await expect(page.getByRole('heading', { name: 'Import the employer\'s report', exact: true })).toBeVisible();
    await expect(page.locator('input[type=file]')).toHaveCount(0);
    await page.getByLabel('Month of the report').fill('2026-11');
    await expect(page.getByRole('heading', { name: 'Import the employer\'s report of Nov 2026' })).toBeVisible();
    await expect(page.locator('input[type=file]')).toBeVisible();
    expect(page.url()).toContain('#payroll/2026-11');
  });

  test('shows and imports the file that was chosen last', async ({ page, till, office }) => {
    december(office);
    office.functions.admin_preview_payroll_report = check;
    office.functions.admin_import_payroll_report = imported;
    await open(page, till, office, 'admin', '#payroll/2026-12');
    await page.evaluate(() => {
      // The first file takes longer to read than the second.
      const { File, setTimeout } = globalThis as any;
      const read = File.prototype.arrayBuffer;
      let wait = 500;
      File.prototype.arrayBuffer = async function arrayBuffer() {
        const mine = wait;
        wait = 0;
        await new Promise((done) => setTimeout(done, mine));
        (globalThis as any).filesRead = ((globalThis as any).filesRead ?? 0) + 1;
        return read.call(this);
      };
    });
    await page.locator('input[type=file]').setInputFiles(file('Staff No,Amount\nS-8,900.00\n', 'wrong.csv'));
    await page.locator('input[type=file]').setInputFiles(file('Staff No,Amount\nS-4,325.00\n', 'right.csv'));
    await expect.poll(() => page.evaluate(() => (globalThis as any).filesRead)).toBe(2);
    await expect(page.getByText('Matches: 1 line, GHS 325.00. Needs a decision: 0 lines.')).toBeVisible();
    await page.getByRole('button', { name: 'Import this report' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Import it' }).click();
    await expect.poll(() => office.callsOf('admin_import_payroll_report')).toEqual([
      expect.objectContaining({ p_file_name: 'right.csv', p_lines: [{ staff_number: 'S-4', full_name: '', amount: 32_500 }] }),
    ]);
  });

  test('shows every line and every row it leaves out, and imports it once', async ({ page, till, office }) => {
    december(office);
    office.functions.admin_preview_payroll_report = check;
    office.functions.admin_import_payroll_report = imported;
    office.loseAnswerOf.push('admin_import_payroll_report');
    await open(page, till, office, 'admin', '#payroll/2026-12');
    await page.locator('input[type=file]').setInputFiles(file('GHANA WATER,,\nStaff No,Name,Amount\nS-4,Yaa,325.00\nS-8,Adu,"1,040.00"\n,TOTAL,"1,365.00"\n'));
    await expect(page.getByText('Matches: 1 line, GHS 325.00. Needs a decision: 1 line.')).toBeVisible();
    const rows = page.getByRole('region', { name: 'What the report says' }).locator('tbody tr');
    await expect(rows.nth(0)).toHaveText('S-4YaaYaa OwusuGHS 325.00GHS 325.00Matches');
    await expect(rows.nth(1)).toContainText('Needs a decision: no customer has this staff number');
    await expect(page.getByText('Line 5: TOTAL, 1,365.00')).toBeVisible();
    await expect(page.getByText('Esi Mensah (S-3), GHS 325.00 due')).toBeVisible();
    await expect(page.getByText('In an earlier report, but not in this file').locator('xpath=following-sibling::ul[1]')).toHaveText('Kofi Boateng (S-2), GHS 325.00 due');

    await page.getByRole('button', { name: 'Import this report' }).click();
    await expect(page.getByRole('dialog')).toContainText('Import december.csv for Dec 2026?');
    await page.getByRole('dialog').getByRole('button', { name: 'Import it' }).click();
    await expect(page.getByText('It isn\'t known yet whether this was saved.')).toBeVisible();
    await page.getByRole('button', { name: 'Ask again' }).click();
    await expect(page.getByRole('status')).toHaveText('december.csv is imported. Matches: 1 line. Needs a decision: 1 line.');
    const [first, second, ...more] = office.callsOf('admin_import_payroll_report');
    expect(more).toEqual([]);
    expect(second).toEqual(first);
    expect(first).toMatchObject({
      p_month: '2026-12', p_file_name: 'december.csv',
      p_lines: [{ staff_number: 'S-4', full_name: 'Yaa', amount: 32_500 }, { staff_number: 'S-8', full_name: 'Adu', amount: 104_000 }],
    });
  });

  test('waits for the columns, and for a file without mistakes', async ({ page, till, office }) => {
    december(office);
    office.functions.admin_preview_payroll_report = check;
    office.functions.admin_import_payroll_report = imported;
    await open(page, till, office, 'admin', '#payroll/2026-12');
    const send = page.getByRole('button', { name: 'Import this report' });
    await send.click();
    await expect(page.getByText('Choose the file first.')).toBeVisible();

    await page.locator('input[type=file]').setInputFiles(file('Staff No,Amount\nS-2,325.00\nS-4,"325,00"\n'));
    await expect(page.getByText('Line 3 (S-4): "325,00" is not an amount like 325.00.')).toBeVisible();
    await send.click();
    await expect(page.getByText('This file can\'t be imported yet.')).toBeVisible();
    expect(office.calls).toEqual([]);

    await page.locator('input[type=file]').setInputFiles(file('S-2,325.00\nS-4,40.00\n', 'plain.csv'));
    await expect(page.getByText('Choose which column holds the staff number and which the amount.')).toBeVisible();
    await page.locator('label', { hasText: /^Staff number/ }).locator('select').selectOption({ label: 'Column 1: S-2' });
    await page.locator('label', { hasText: /^Amount/ }).locator('select').selectOption({ label: 'Column 2: 325.00' });
    await expect(page.getByText('Matches: 1 line, GHS 325.00. Needs a decision: 1 line.')).toBeVisible();
    await send.click();
    await page.getByRole('dialog').getByRole('button', { name: 'Import it' }).click();
    await expect(page.getByRole('status')).toHaveText('plain.csv is imported. Matches: 1 line. Needs a decision: 1 line.');
  });
});

test('counting a line needs a customer and a reason, and says what it replaces', async ({ page, till, office }) => {
  december(office);
  await open(page, till, office, 'admin', '#payroll');
  await page.getByRole('button', { name: 'Count it: S-9' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('It waits because: no customer has this staff number.');
  await dialog.getByRole('button', { name: 'Count it' }).click();
  await expect(dialog.getByText('Choose the customer from the list.')).toBeVisible();
  await dialog.getByLabel('Customer').fill('Kofi Boateng · S-2 · Ghana Water · 0240000000');
  await expect(dialog.getByText('It takes the place of GHS 325.00 from first.csv.')).toBeVisible();
  await dialog.getByRole('button', { name: 'Count it' }).click();
  await expect(dialog.getByText('Say why it counts.')).toBeVisible();
  await dialog.getByLabel('Why').fill('New staff number');
  await dialog.getByRole('button', { name: 'Count it' }).click();
  await expect(page.getByText('GHS 325.00 counts for Kofi Boateng.')).toBeVisible();

  // The manager's note helps to decide, but it isn't the admin's reason.
  await page.getByRole('button', { name: 'Count it: S-3' }).click();
  await expect(dialog).toContainText('Note: Esi was on leave.');
  await expect(dialog.getByLabel('Why')).toHaveValue('');
  await dialog.getByRole('button', { name: 'Go back' }).click();

  await page.getByRole('button', { name: 'Set aside: S-3' }).click();
  await dialog.getByLabel('Why').fill('Paid in cash');
  await dialog.getByRole('button', { name: 'Set aside' }).click();
  await expect(page.getByText('The line of staff number S-3 is set aside.')).toBeVisible();
  expect(office.callsOf('admin_resolve_payroll_line')).toEqual([
    { p_line_id: 'line-S-9-second', p_count_it: true, p_note: 'New staff number', p_customer_id: 'customer-S-2' },
    { p_line_id: 'line-S-3-second', p_count_it: false, p_note: 'Paid in cash' },
  ]);
});

test('money is recorded only for ticked lines, once it was seen in the bank', async ({ page, till, office }) => {
  december(office);
  office.rows.payroll_report_lines!.push(line('S-4', 'second', { amount: 40_000 }));
  office.functions.admin_mark_payroll_paid = () => ({ lines: 1, total: 32_500, left: 35_000 });
  await open(page, till, office, 'admin', '#payroll');
  await expect(page.getByText('2 lines, GHS 725.00.')).toBeVisible();
  await page.getByLabel('S-4: GHS 400.00 came in').uncheck();
  await expect(page.getByText('1 line, GHS 325.00.')).toBeVisible();
  // A transfer that paid another list before: its whole amount is known already.
  await page.getByLabel('Bank\'s transaction number').fill('bt-1');
  await page.getByLabel('Whole transfer in GHS').focus();
  await expect(page.getByLabel('Whole transfer in GHS')).toHaveValue('1000.00');
  await expect(page.getByText('Payroll lists used GHS 325.00 of this transfer before. GHS 350.00 of the transfer is on no payroll list yet.')).toBeVisible();

  const record = page.getByRole('button', { name: 'Record this money' });
  await record.click();
  await expect(page.getByText('Look in the account first')).toBeVisible();
  // Looking at a line's dialog and going back keeps what was typed.
  await page.getByRole('button', { name: 'Set aside: S-2' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Go back' }).click();
  await expect(page.getByLabel('Bank\'s transaction number')).toHaveValue('bt-1');
  // Seen for one amount and one number: another one has to be looked up again.
  const seen = page.getByLabel('I have seen this money in the account');
  for (const [box, other, right] of [['Whole transfer in GHS', '1200', '1000'], ['Bank\'s transaction number', 'bt-2', 'bt-1']] as const) {
    await seen.check();
    await page.getByLabel(box).fill(other);
    await expect(seen).not.toBeChecked();
    await page.getByLabel(box).fill(right);
  }
  await seen.check();
  await record.click();
  await expect(page.getByRole('dialog')).toContainText('Record GHS 325.00 from 1 line?');
  await expect(page.getByRole('dialog')).toContainText('Transfer bt-1 of GHS 1,000.00, received on 31 Dec 2026.');
  await expect(page.getByRole('dialog')).toContainText('A wrong line can be taken back later, with a reason.');
  expect(office.callsOf('admin_mark_payroll_paid')).toEqual([]);
  await page.getByRole('dialog').getByRole('button', { name: 'Record this money' }).dblclick();
  await expect(page.getByText('GHS 325.00 from payroll is recorded. GHS 350.00 of transfer bt-1 is left.')).toBeVisible();
  const [sent, ...more] = office.callsOf('admin_mark_payroll_paid');
  expect(more).toEqual([]);
  expect(sent).toMatchObject({ p_line_ids: ['line-S-2-first'], p_received_on: '2026-12-31', p_reference: 'bt-1', p_transfer_total: 100_000 });
});

test('a wrong transfer amount and a wrong file can be put right, with a reason', async ({ page, till, office }) => {
  december(office);
  await open(page, till, office, 'admin', '#payroll');
  await page.getByRole('button', { name: 'Correct: BT-1' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('Why').fill('Typed wrong');
  await dialog.getByLabel('Whole transfer in GHS').fill('');
  await dialog.getByRole('button', { name: 'Correct it' }).click();
  await expect(dialog).toContainText('Enter the whole amount of the transfer, as the bank shows it.');
  await dialog.getByLabel('Whole transfer in GHS').fill('1,200');
  office.loseAnswerOf.push('admin_correct_payroll_transfer');
  await dialog.getByRole('button', { name: 'Correct it' }).click();
  await dialog.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByText('Transfer BT-1 is recorded with GHS 1,200.00.')).toBeVisible();

  await page.getByRole('button', { name: 'Discard: second.csv' }).click();
  await dialog.getByLabel('Why').fill('Wrong month');
  await dialog.getByRole('button', { name: 'Discard' }).click();
  await expect(page.getByText('The report is discarded.')).toBeVisible();
  const correction = {
    name: 'admin_correct_payroll_transfer',
    args: {
      p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_reference: 'BT-1', p_from: 100_000, p_transfer_total: 120_000, p_reason: 'Typed wrong',
    },
  };
  expect(office.calls[1]).toEqual(office.calls[0]);
  expect(office.calls).toEqual([
    correction,
    correction,
    { name: 'admin_discard_payroll_report', args: { p_report_id: 'second', p_reason: 'Wrong month' } },
  ]);
});

test('money that was recorded by mistake is taken back once, with a reason', async ({ page, till, office }) => {
  december(office);
  office.loseAnswerOf.push('admin_take_back_payroll_line');
  await open(page, till, office, 'admin', '#payroll');
  await page.getByRole('button', { name: 'Take back: S-1' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('Take back GHS 325.00 of staff number S-1?');
  await expect(dialog).toContainText('What it paid is owed again, and the line waits for a decision.');
  const takeBack = dialog.getByRole('button', { name: 'Take it back' });
  await takeBack.click();
  await expect(dialog).toContainText('Say why the money is taken back.');
  await dialog.getByLabel('Why').fill('Not in the bank yet');
  await takeBack.click();
  // The answer got lost: the same request goes again.
  await dialog.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByText('GHS 325.00 of staff number S-1 is taken back.')).toBeVisible();
  const [first, again, ...more] = office.callsOf('admin_take_back_payroll_line');
  expect(more).toEqual([]);
  // The receipt this page showed goes along, so money that was recorded since is never taken back.
  expect(first).toEqual({
    p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_line_id: 'line-S-1-first', p_receipt_id: 'receipt-1', p_reason: 'Not in the bank yet',
  });
  expect(again).toEqual(first);
});

/** The line that receipt-1 had paid waits for a decision again. */
function takenBack(office: FakeOffice) {
  office.rows.payroll_report_lines![0] = line('S-1', 'first', { state: 'review', reason: 'its money was taken back: Wrong month' });
  office.rows.payroll_take_backs = [{ request_id: 'take-1', line_id: 'line-S-1-first', receipt_id: 'receipt-1', amount: 32_500, reason: 'Wrong month', taken_back_at: '2026-12-30T12:00:00Z' }];
}

test('what was taken back is free again on its transfer, which can still be corrected', async ({ page, till, office }) => {
  december(office);
  takenBack(office);
  await open(page, till, office, 'admin', '#payroll');
  await expect(page.getByRole('region', { name: 'Needs a decision' })).toContainText('its money was taken back: Wrong month');
  const transfer = page.getByRole('region', { name: 'Bank transfers' }).locator('tbody tr');
  await expect(transfer).toContainText(['BT-130 Dec 2026GHS 0.00GHS 1,000.00Correct']);
  await page.getByLabel('Bank\'s transaction number').fill('BT-1');
  await page.getByLabel('Whole transfer in GHS').focus();
  await expect(page.getByText('GHS 675.00 of the transfer is on no payroll list yet.')).toBeVisible();
  await expect(page.getByText('Payroll lists used')).toHaveCount(0);
});

test('a transfer can still be corrected once the report it paid is discarded', async ({ page, till, office }) => {
  december(office);
  takenBack(office);
  office.rows.payroll_reports![0] = report('first', { discarded_at: '2026-12-30T13:00:00Z', discard_reason: 'Wrong file' });
  await open(page, till, office, 'admin', '#payroll');
  await page.getByRole('button', { name: 'Correct: BT-1' }).click();
  await expect(page.getByRole('dialog')).toContainText('It is recorded with GHS 1,000.00.');
});

test('a manager sees the received lines, but can\'t take one back', async ({ page, till, office }) => {
  december(office);
  await open(page, till, office, 'manager', '#payroll');
  await expect(page.getByRole('region', { name: 'Received or set aside' })).toContainText('Received');
  await expect(page.getByRole('button', { name: /^Take back/ })).toHaveCount(0);
});
