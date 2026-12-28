import type { Page } from '@playwright/test';
import { addToCart, api, apiToken, count, expect, login, openForm, openTill, PIN, test } from './fixture.ts';

/**
 * The lists under Staff & PINs and Products, and what Sell says without a shift. What the
 * server refuses is in `staff.test.ts`, `product-off.test.ts` and `sale-shift.test.ts`. All data is fake.
 */
const line = (page: Page, list: '#staff-rows' | '#product-rows', name: string) => page.locator(`${list} li`, { hasText: name });
const press = (page: Page, name: string) => page.locator('#manage-dialog').getByRole('button', { name, exact: true }).click();
const question = (page: Page) => page.locator('dialog.office-dialog');
const said = (page: Page) => page.locator('#manage-message');
const tryLogin = (page: Page, userId: string, pin: string) =>
  page.evaluate(async (body) => (await (globalThis as any).fetch('/api/login', { method: 'POST', body: JSON.stringify(body) })).status, { userId, pin });

for (const look of ['new', 'old'] as const) {
  test(`${look} look: an admin turns a cashier off, and on again`, async ({ page, till }) => {
    await page.addInitScript((ui) => localStorage.setItem('till-ui', ui), look);
    await login(page, till, 'Esi Admin', PIN.admin);
    await openForm(page, 'staff-form');
    await expect(page.locator('#staff-rows li')).toHaveCount(3);
    await expect(line(page, '#staff-rows', 'Esi Admin')).toContainText('Admin, you');
    await expect(line(page, '#staff-rows', 'Esi Admin').getByRole('button')).toHaveText(['New PIN']);

    await press(page, 'Turn off: Ama Cashier');
    await question(page).getByRole('button', { name: 'Go back' }).click();
    expect(count(till.db, 'SELECT COUNT(*) AS n FROM users WHERE is_active = 0')).toBe(0);

    await press(page, 'Turn off: Ama Cashier');
    await question(page).getByRole('button', { name: 'Turn off' }).click();
    await expect(said(page)).toHaveText("Ama Cashier is turned off and can't log in any more.");
    await expect(said(page)).toBeInViewport();
    await expect(line(page, '#staff-rows', 'Ama Cashier')).toContainText("turned off, can't log in");
    await press(page, 'Turn on: Ama Cashier');
    await expect(said(page)).toHaveText('Ama Cashier can log in again, with the same PIN.');
    if (look === 'old') await page.goto(`${till.base}/?ui=new`);
  });
}

test('an admin gives a new PIN: the old one stops working', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await openForm(page, 'staff-form');
  await press(page, 'New PIN: Ama Cashier');
  await question(page).getByLabel('New PIN').fill('12');
  await question(page).getByRole('button', { name: 'Save the PIN' }).click();
  await expect(question(page).getByRole('alert')).toHaveText('A PIN has 4 to 8 digits.');
  await question(page).getByLabel('New PIN').fill('97531');
  await question(page).getByRole('button', { name: 'Save the PIN' }).click();
  await expect(said(page)).toHaveText('Ama Cashier has a new PIN.');
  expect(await tryLogin(page, till.cashier.user_id, PIN.cashier)).toBe(401);
  expect(await tryLogin(page, till.cashier.user_id, '97531')).toBe(200);
});

for (const [what, change, looks] of [
  ['turned off', { isActive: false }, 'press Sell'],
  ['given a new PIN', { pin: '97531' }, 'open a window'],
] as const) {
  test(`a cashier who is ${what} while selling comes to the login page with the next thing they do: ${looks}`, async ({ page, till }) => {
    openTill(till);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, 'Sachet Water 500ml');
    if (looks === 'open a window') await page.locator('#find-sale').dispatchEvent('click');
    const admin = await apiToken(till, till.admin.user_id, PIN.admin);
    expect((await api(till, admin, '/api/staff', { userId: till.cashier.user_id, ...change })).status).toBe(200);
    if (looks === 'press Sell') await page.click('#checkout');
    else {
      await page.fill('#sale-search', '0001');
      await page.click('#sale-search-form button[type=submit]');
    }
    await expect(page.locator('#login-view')).toBeVisible();
    await expect(page.locator('#login-error')).toHaveText('An admin has ended your login: you were turned off, or your PIN is a new one.');
    await expect(page.locator('dialog[open]')).toHaveCount(0);
    await expect(page.locator('#till-view')).toBeHidden();
    expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(0);
  });
}

test('a new member of staff is in the list at once', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await openForm(page, 'staff-form');
  await page.fill('#staff-name', 'Yaw New');
  await page.fill('#staff-pin', '4567');
  await page.click('#staff-form button[type=submit]');
  await expect(line(page, '#staff-rows', 'Yaw New')).toContainText('Cashier');
});

test('a manager stops selling a product, finds it again and sells it again', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openForm(page, 'product-form');
  await expect(page.locator('#staff-list')).toBeHidden();
  await expect(page.locator('#product-rows li')).toHaveCount(3);
  await press(page, 'Stop selling: Key Soap Bar');
  await expect(question(page)).toContainText('10 pieces stay in stock.');
  await question(page).getByRole('button', { name: 'Stop selling' }).click();
  await expect(said(page)).toHaveText('Key Soap Bar is not sold any more.');
  await expect(page.locator('#catalog .product')).toHaveCount(2);

  await page.fill('#product-list-search', 'soap');
  await expect(page.locator('#product-rows li')).toHaveCount(1);
  await expect(line(page, '#product-rows', 'Key Soap Bar')).toContainText('SOAP-BAR, GHS 8.00, 10 in stock, turned off');
  await press(page, 'Sell again: Key Soap Bar');
  await expect(said(page)).toHaveText('Key Soap Bar is on the Sell page again.');
  await expect(page.locator('#catalog .product')).toHaveCount(3);
  await page.fill('#product-list-search', 'nothing like it');
  await expect(page.locator('#product-rows li')).toHaveText('No product matches.');
});

test('VAT above 100% is refused in plain words', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openForm(page, 'product-form');
  await page.fill('#product-sku', 'X-1');
  await page.fill('#product-name', 'Too much tax');
  await page.fill('#product-price', '10');
  await page.fill('#product-vat', '150');
  await page.click('#product-form button[type=submit]');
  await expect(page.locator('#manage-error')).toHaveText('Enter VAT in percent, like 0 or 12.5, and at most 100');
  expect(count(till.db, "SELECT COUNT(*) AS n FROM products WHERE sku = 'X-1'")).toBe(0);
});

test('without a shift Sell says what to do, keeps the cart, and then sells it', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Sachet Water 500ml', 2);
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toHaveText('No shift is open on this till, so nothing was sold. Open the shift, then press Sell again.');
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(0);
  page.once('dialog', (dialog) => dialog.accept('50.00'));
  await page.click('#open-shift');
  await expect(page.locator('#shift-status')).toContainText('Shift open');
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales WHERE shift_id IS NOT NULL')).toBe(1);
});
