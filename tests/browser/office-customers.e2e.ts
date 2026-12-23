import { expect, heading, open, shop, test } from './office-fixture.ts';

/** Customers in the office: who may look, who may change them, and that nobody is added twice. Invented people. */

const KOFI = '33333333-3333-4333-8333-333333333333';
const kofi = { customer_id: KOFI, full_name: 'Kofi Boateng', staff_number: '00 123', company: 'Ghana Water', phone: '0240000000', email: null, is_active: true };

for (const [width, height] of [[1280, 800], [360, 800]] as const) {
  test(`finds a customer and their contracts (${width} px)`, async ({ page, till, office }) => {
    shop(office);
    office.rows.customers!.push(kofi);
    office.rows.hire_purchase_overview = [{ ...office.rows.hire_purchase_overview![0], customer_id: KOFI }];
    office.functions.office_private_details_masked = () => null;
    await page.setViewportSize({ width, height });
    await open(page, till, office, 'admin', '#customers');
    await expect(page.locator('tbody tr')).toHaveCount(3);
    await page.getByLabel('Search').fill('water 00 123');
    await page.getByRole('link', { name: 'Kofi Boateng' }).click();
    await expect(heading(page, 'Kofi Boateng')).toBeVisible();
    await expect(page.getByLabel('Staff number')).toHaveValue('00 123');
    await expect(page.getByRole('region', { name: 'Contracts' })).toContainText('GHS 3,900.00');
    expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // From here a new contract starts with this customer.
    await page.getByRole('link', { name: 'New contract' }).click();
    await expect(page.getByLabel('Customer')).toHaveValue('Kofi Boateng · 00 123 · Ghana Water · 0240000000');
  });
}

test('a new customer is added once, also when the answer got lost', async ({ page, till, office }) => {
  shop(office);
  office.rows.customers = [kofi];
  office.functions.office_private_details_masked = () => null;
  office.loseAnswerOf.push('customers');
  await open(page, till, office, 'admin', '#customer/new');
  const add = page.getByRole('button', { name: 'Add the customer' });
  await add.click();
  await expect(page.getByText('Enter the name.')).toBeVisible();
  await page.getByLabel('Name').fill('Esi Mensah');
  // The employer's report couldn't tell "123" from "00 123".
  await page.getByLabel('Staff number').fill('123');
  await add.click();
  await expect(page.getByText('Kofi Boateng has this staff number already.')).toBeVisible();
  expect(office.saved).toEqual([]);

  await page.getByLabel('Staff number').fill('S-7');
  await add.dblclick();
  await expect(page.getByText('It isn\'t known yet whether this was saved.')).toBeVisible();
  await page.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByText('Esi Mensah is saved.')).toBeVisible();
  await expect(heading(page, 'Esi Mensah')).toBeVisible();
  const [first, second, ...more] = office.saved;
  expect(more).toEqual([]);
  expect(second).toEqual(first);
  expect(first).toEqual({
    name: 'customers',
    row: { customer_id: expect.stringMatching(/^[0-9a-f-]{36}$/), full_name: 'Esi Mensah', staff_number: 'S-7', company: null, phone: null, email: null, is_active: true, updated_at: expect.any(String) },
  });
  expect(office.rows.customers).toHaveLength(2);
});

test('a manager looks, and only an admin changes', async ({ page, till, office }) => {
  shop(office);
  office.rows.customers = [kofi];
  office.functions.office_private_details_masked = () => null;
  await open(page, till, office, 'manager', '#customers');
  await expect(page.getByRole('link', { name: 'Add a customer' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Kofi Boateng' }).click();
  await expect(heading(page, 'Kofi Boateng')).toBeVisible();
  await expect(page.locator('.office-facts').first()).toContainText('Staff no.00 123');
  await expect(page.getByRole('button', { name: 'Save', exact: true })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'New contract' })).toHaveCount(0);
  await page.goto(`${till.base}/office#customer/new`);
  await expect(page.getByText('Only an admin can add a customer here.')).toBeVisible();
});
