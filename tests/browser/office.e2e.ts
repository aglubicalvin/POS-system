import type { Page } from '@playwright/test';
import { FakeOffice } from '../helpers/fake-office.ts';
import { expect, test as base, type Till } from './fixture.ts';

/**
 * The office pages in a real browser, with a stand-in for the shop's database that
 * refuses every call the migrations don't know. All names and numbers are invented.
 */
const test = base.extend<{ office: FakeOffice }>({
  office: async ({}, use) => {
    const office = new FakeOffice();
    await office.start();
    try {
      await use(office);
    } finally {
      await office.stop();
    }
    expect(office.unknown, 'calls the real database does not know').toEqual([]);
  },
  officeDatabase: async ({ office }, use) => use(office.database),
});

const KOFI = '11111111-1111-4111-8111-111111111111';
const ESI = '22222222-2222-4222-8222-222222222222';

/** Two contracts as `office_hp_list` gives them: Kofi's TV on track, Esi's fridge two months late. */
function shop(office: FakeOffice) {
  const contract = (id: string, more: object) => ({
    contract_id: id, customer_id: `customer-${id.slice(0, 2)}`, staff_number: 'S-100', full_name: 'Kofi Boateng', company: 'Ghana Water',
    product_id: 'tv', product_name: 'TV 32 inch', quantity: 1, retail_price: 300_000, duration_months: 12, installment_amount: 32_500,
    deposit: 0, total_amount: 390_000, remaining_balance: 390_000, status: 'active', start_date: '2026-12-23', end_date: '2027-12-23',
    display_status: 'active', phone: '0240000000', brand: 'Nasco', monthly_rate_bp: 250, tax_amount: 0, interest_amount: 90_000,
    next_due_date: '2027-01-23', next_due_amount: 32_500, late_state: 'ok', district_station: 'Tema Station', has_witness: false, form_signed_on: null,
    ...more,
  });
  const contracts = [
    contract(KOFI, {}),
    contract(ESI, {
      full_name: 'Esi Mensah', staff_number: 'S-200', product_name: 'Fridge', status: 'defaulted', display_status: 'defaulted', late_state: 'defaulted',
      remaining_balance: 100_000, next_due_date: '2026-10-20', next_due_amount: 25_000, form_signed_on: '2026-08-01', has_witness: true,
    }),
  ];
  office.functions.office_hp_list = () => contracts;
  office.rows.hire_purchase_overview = contracts;
  office.rows.hire_purchase_payments = [1, 2].map((no) => ({
    hp_payment_id: `aaaaaaaa-0000-4000-8000-00000000000${no}`, contract_id: KOFI, installment_no: no, due_date: `2027-0${no}-23`,
    amount: 32_500, paid_amount: 0, waived_amount: 0, waived_reason: null, status: 'pending',
  }));
  office.rows.hire_purchase_receipts = [];
  office.rows.customers = [
    { customer_id: 'customer-kofi', full_name: 'Kofi Boateng', staff_number: 'S-100', company: 'Ghana Water', phone: '0240000000', is_active: true },
    { customer_id: 'customer-yaa', full_name: 'Yaa Owusu', staff_number: null, company: null, phone: null, is_active: true },
  ];
  office.rows.products = [{ product_id: 'tv', sku: 'TV-32', name: 'TV 32 inch', unit_price: 300_000, is_active: true }];
  office.rows.hp_settings = [{ monthly_rate_bp: 250, updated_at: '2026-12-20T09:00:00Z' }];
  office.functions.admin_quote_hire_purchase = ({ p_months, p_deposit }) => ({
    unit_price: 300_000, tax_rate_bp: 0, monthly_rate_bp: 250, price: 300_000, tax: 0, interest: 90_000, total: 390_000, deposit: p_deposit,
    financed: 390_000 - p_deposit,
    schedule: Array.from({ length: p_months }, (_, i) => ({ installment_no: i + 1, due_date: `2027-${String(i + 1).padStart(2, '0')}-23`, amount: (390_000 - p_deposit) / p_months })),
  });
  office.functions.admin_create_hire_purchase_contract = () => KOFI;
}

async function open(page: Page, till: Till, office: FakeOffice, role: 'admin' | 'manager' | 'cashier' = 'admin', hash = ''): Promise<void> {
  const { email, password } = office.person('Ama', role);
  await page.goto(`${till.base}/office${hash}`);
  await page.getByLabel('E-mail').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
}

const heading = (page: Page, name: string | RegExp) => page.getByRole('heading', { level: 1, name });

for (const [width, height] of [[1280, 800], [360, 800]] as const) {
  test(`an admin sees the contracts in the paper form's columns, the late one first (${width} px)`, async ({ page, till, office }) => {
    shop(office);
    await page.setViewportSize({ width, height });
    await open(page, till, office);
    await expect(heading(page, 'Hire purchase')).toBeVisible();
    await expect(page.locator('thead th')).toHaveText([
      'Name of staff', 'Staff no.', 'District / station', 'Telephone', 'Item', 'Brand', 'Qty', 'Unit price', 'Interest', 'Total amount', 'Duration',
      'Status', 'Still owed', 'Next due', 'Form signed',
    ]);
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await expect(page.locator('tbody tr').first()).toContainText('Defaulted: two months late');
    await expect(page.locator('tbody tr').nth(1)).toContainText('Tema Station');
    await expect(page.getByText('2 contracts, GHS 4,900.00 still owed. 0 with a warning, 1 defaulted.')).toBeVisible();
    await page.getByLabel('Search').fill('fridge s-200');
    await expect(page.locator('tbody tr')).toHaveCount(1);
    // The status is brought up to date once, and the list is asked for once: opening it is logged.
    expect(office.calls.map(({ name }) => name)).toEqual(['hp_refresh_status', 'office_hp_list']);
    // The page itself never scrolls sideways; a wide table does.
    expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('a cashier stays out, and a manager can look but not make or set anything', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'cashier');
  await expect(page.locator('#login-error')).toHaveText('The office pages are for managers and admins.');
  await expect(page.locator('#office-view')).toBeHidden();

  await open(page, till, office, 'manager');
  await expect(heading(page, 'Hire purchase')).toBeVisible();
  await expect(page.getByRole('link', { name: 'New contract' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0);
  await page.goto(`${till.base}/office#new`);
  await expect(page.getByText('Only an admin can open this page.')).toBeVisible();
  await page.goto(`${till.base}/office#contract/${KOFI}`);
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  await expect(page.getByRole('button', { name: /Record|Waive/ })).toHaveCount(0);
  expect(office.callsOf('hp_refresh_status')).toEqual([]);
});

test('a new contract: figures first, saved once however often it is pressed', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'admin', '#new');
  await page.getByLabel('Customer').fill('Yaa Owusu · no staff number');
  await expect(page.getByText('payroll deductions can\'t be matched')).toBeVisible();
  await page.getByLabel('Customer').fill('Kofi Boateng · S-100 · Ghana Water · 0240000000');
  await expect(page.getByText('payroll deductions can\'t be matched')).toBeHidden();
  await page.getByLabel('Item').fill('TV 32 inch · TV-32 · GHS 3,000.00');
  await page.getByLabel('Months').fill('12');
  await expect(page.getByText('12 × GHS 325.00. First due 23 Jan 2027, last 23 Dec 2027.')).toBeVisible();
  await expect(page.locator('.office-figures')).toContainText('Interest (2.5% a month × 12 months)');
  await expect(page.locator('.office-figures')).toContainText('GHS 3,900.00');

  await page.getByRole('button', { name: 'Make the contract' }).click();
  const sure = page.getByRole('dialog').getByRole('button', { name: 'Make the contract' });
  await sure.dblclick();
  await expect(page.getByText('The contract for Kofi Boateng is saved.')).toBeVisible();
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  const [saved, ...more] = office.callsOf('admin_create_hire_purchase_contract');
  expect(more).toEqual([]);
  expect(saved).toMatchObject({
    p_customer_id: 'customer-kofi', p_product_id: 'tv', p_quantity: 1, p_months: 12, p_deposit: 0, p_deposit_method: null, p_expected_total: 390_000,
  });
  expect(saved!.p_request_id).toMatch(/^[0-9a-f-]{36}$/);
});

test('a price that changed meanwhile saves nothing and shows the new figures', async ({ page, till, office }) => {
  shop(office);
  office.functions.admin_create_hire_purchase_contract = () => {
    throw new Error('the price or the rate has changed, so look at the new figures first');
  };
  await open(page, till, office, 'admin', '#new');
  await page.getByLabel('Customer').fill('Kofi Boateng · S-100 · Ghana Water · 0240000000');
  await page.getByLabel('Item').fill('TV 32 inch · TV-32 · GHS 3,000.00');
  await page.getByLabel('Months').fill('12');
  await expect(page.locator('.office-figures')).toContainText('GHS 3,900.00');
  const quotes = office.callsOf('admin_quote_hire_purchase').length;
  await page.getByRole('button', { name: 'Make the contract' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Make the contract' }).click();
  await expect(page.getByText('The price or the rate has changed, so look at the new figures first.')).toBeVisible();
  await expect.poll(() => office.callsOf('admin_quote_hire_purchase').length).toBe(quotes + 1);
});

test('mobile money counts only once it was seen, and a lost answer never records it twice', async ({ page, till, office }) => {
  shop(office);
  office.loseAnswerOf.push('admin_record_hp_payment');
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  await page.getByLabel('Amount in GHS').fill('325');
  await page.getByLabel('Paid by').selectOption({ label: 'Mobile money' });
  const record = page.getByRole('button', { name: 'Record the payment' });
  await record.first().click();
  await expect(page.getByText('Enter the transaction number.')).toBeVisible();
  await page.getByLabel('Transaction number').fill('MM-1');
  await record.first().click();
  await expect(page.getByText('Look in the account first')).toBeVisible();
  expect(office.callsOf('admin_record_hp_payment')).toEqual([]);

  await page.getByLabel('I have seen this money in the account').check();
  await record.first().click();
  await expect(page.getByRole('dialog')).toContainText('Record GHS 325.00 from Kofi Boateng?');
  await page.getByRole('dialog').getByRole('button', { name: 'Record the payment' }).click();
  await expect(page.getByText('It isn\'t known yet whether this was saved.')).toBeVisible();
  await expect(page.getByLabel('Amount in GHS')).toBeDisabled();
  await page.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByText('GHS 325.00 from Kofi Boateng is recorded.')).toBeVisible();
  const [first, second, ...more] = office.callsOf('admin_record_hp_payment');
  expect(more).toEqual([]);
  expect(first).toMatchObject({ p_contract_id: KOFI, p_amount: 32_500, p_method: 'mobile_money', p_reference: 'MM-1' });
  expect(second).toEqual(first);
});

test('waiving an instalment needs a reason', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  await page.getByRole('button', { name: 'Waive instalment 2' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Waive it' }).click();
  await expect(dialog.getByText('Say why the instalment is waived.')).toBeVisible();
  await dialog.getByLabel('Why').fill('Item was returned');
  await dialog.getByRole('button', { name: 'Waive it' }).click();
  await expect(page.getByText('Instalment 2 is waived.')).toBeVisible();
  expect(office.callsOf('admin_waive_hp_installment')).toEqual([
    { p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_installment_id: 'aaaaaaaa-0000-4000-8000-000000000002', p_reason: 'Item was returned' },
  ]);
});

test('private details show only when asked for, and leave the page again', async ({ page, till, office }) => {
  shop(office);
  office.functions.office_read_private_details = () => ({
    ghana_card: 'GHA-123456789-0', district_station: 'Tema Station',
    witnesses: [{ witness_id: 'w-1', contract_id: KOFI, full_name: 'Abena Witness', phone: '0209999999', ghana_card: 'GHA-987654321-0', address: 'GT-1', form_signed_on: null }],
  });
  const html = () => page.evaluate(() => {
    const { document } = globalThis as any;
    return document.body.innerHTML + [...document.querySelectorAll('input')].map((box: any) => box.value).join();
  });
  await open(page, till, office, 'manager', `#contract/${KOFI}`);
  await expect(heading(page, /Kofi/)).toBeVisible();
  expect(office.callsOf('office_read_private_details')).toEqual([]);
  await page.getByRole('button', { name: 'Show private details' }).click();
  await expect(page.getByLabel('Ghana card no.').first()).toHaveValue('GHA-123456789-0');
  await page.getByLabel('Signed form checked').fill('2026-12-22');
  await page.getByRole('button', { name: 'Save the witness' }).click();
  await expect.poll(() => office.callsOf('office_save_witness')).toEqual([expect.objectContaining({ p_witness_id: 'w-1', p_contract_id: KOFI, p_form_signed_on: '2026-12-22' })]);
  await page.getByRole('button', { name: 'Hide' }).click();
  expect(await html()).not.toMatch(/GHA-|Abena|0209999999/);
});

test('fifteen minutes without use signs out and takes everything off the page', async ({ page, till, office }) => {
  shop(office);
  await page.clock.install();
  await open(page, till, office);
  await expect(heading(page, 'Hire purchase')).toBeVisible();
  await page.clock.fastForward('14:00');
  await page.mouse.click(700, 500);
  await page.clock.fastForward('14:00');
  await expect(heading(page, 'Hire purchase')).toBeVisible();
  await page.clock.fastForward('02:00');
  await expect(page.locator('#login-error')).toHaveText('You were signed out after 15 minutes without use.');
  expect(await page.evaluate(() => (globalThis as any).document.body.textContent)).not.toContain('Kofi');
  expect(await page.evaluate(() => (globalThis as any).sessionStorage.length)).toBe(0);
});

test('an admin sets the rate, and sees a new shop key once', async ({ page, till, office }) => {
  shop(office);
  const keys: object[] = [];
  office.functions.admin_shop_keys = () => keys;
  office.functions.admin_create_shop_key = ({ p_shop_name }) => {
    keys.push({ key_id: 'k-1', shop_name: p_shop_name, created_at: '2026-12-23T08:00:00Z', created_by: 'Ama', last_used_at: null, cancelled_at: null, cancelled_by: null });
    return 'shop_only-for-tests';
  };
  await open(page, till, office, 'admin', '#settings');
  await page.getByLabel('Percent a month').fill('3.25');
  await page.getByRole('button', { name: 'Save the rate' }).click();
  await expect(page.getByRole('dialog')).toContainText('GHS 325.00 in interest');
  await page.getByRole('dialog').getByRole('button', { name: 'Use this rate' }).click();
  await expect(page.getByText('New contracts now pay 3.25% a month.')).toBeVisible();
  expect(office.callsOf('admin_set_hp_rate')).toEqual([{ p_monthly_rate_bp: 325 }]);

  await page.getByLabel('Name of the shop').fill('Main shop');
  await page.getByRole('button', { name: 'Make a key' }).click();
  await expect(page.getByRole('dialog')).toContainText('shop_only-for-tests');
  await page.getByRole('button', { name: 'I have it' }).click();
  await expect(page.locator('tbody tr')).toContainText('Main shop');
  expect(await page.content()).not.toContain('shop_only-for-tests');
});

base('a till without a database says how to connect it', async ({ page, till }) => {
  await page.goto(`${till.base}/office`);
  await expect(page.locator('#login-error')).toContainText('npm run till:connect');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled();
});
