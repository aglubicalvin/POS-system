import type { Page } from '@playwright/test';
import { addToCart, count, expect, login, openForm, PIN, selectByText, test } from './fixture.ts';

/**
 * Each tab of the new look's menu opens its own form and nothing else, and a till
 * server that does not answer is said in plain words, never with figures from before.
 * All data is fake.
 */

const newLook = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
    localStorage.setItem('till-menu:*', JSON.stringify({ more: { records: true, admin: true, stock: true } }));
  });
const tab = (page: Page, name: string) => page.locator('nav.till-menu').getByRole('button', { name, exact: true });
/** What the Manage window shows: the parts that can be seen, in order. */
const shown = (page: Page) =>
  page.locator('#manage-dialog > form, #manage-dialog > section').evaluateAll((parts: any[]) => parts.filter((part) => part.getClientRects().length > 0).map((part) => part.id));

const NO_ANSWER = 'The till server does not answer. Check that the server PC is on and connected.';
const TABS = [
  ['Products', 'product-form'],
  ['Goods received', 'stock-form'],
  ['Staff & PINs', 'staff-form'],
  ['Backups', 'backup-section'],
  ['Data import', 'import-section'],
] as const;

for (const [who, name, pin, tabs] of [
  ['an admin', 'Esi Admin', PIN.admin, TABS],
  ['a manager', 'Kofi Manager', PIN.manager, TABS.slice(0, 2)],
] as const) {
  test(`for ${who}, each tab opens its own form and no other`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize({ width: 1366, height: 1400 });
    await login(page, till, name, pin);
    // Twice, so that no form stays from the tab before.
    for (const [label, form] of [...tabs, ...tabs]) {
      await tab(page, label).click();
      expect(await shown(page), label).toEqual([form]);
      await expect(page.locator('#manage-dialog h3'), label).toBeHidden();
      await page.click('#manage-close');
    }
    await tab(page, 'Settings').click();
    await page.getByRole('button', { name: 'Cash-up limit' }).click();
    expect(await shown(page), 'Cash-up limit').toEqual(['cash-limit-form']);
  });
}

test('a new product says where its stock is added', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openForm(page, 'product-form');
  await page.fill('#product-sku', 'MILK-1L');
  await page.fill('#product-name', 'Fresh Milk 1L');
  await page.fill('#product-price', '18.50');
  await page.click('#product-form button[type=submit]');
  await expect(page.locator('#manage-message')).toHaveText('Fresh Milk 1L added. Add its stock under Goods received.');
  await openForm(page, 'stock-form');
  await expect(page.locator('#stock-product option', { hasText: 'MILK-1L' })).toHaveCount(1);
});

test('the old look still shows every form in one window', async ({ page, till }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'old'));
  await login(page, till, 'Esi Admin', PIN.admin);
  await page.click('#manage');
  expect(await shown(page)).toEqual(['staff-form', 'product-form', 'stock-form', 'cash-limit-form', 'import-section', 'backup-section']);
  await expect(page.locator('#manage-dialog h3')).toBeVisible();
  // Leave the browser on the new look again, as the fixture expects at the end.
  await page.goto(`${till.base}/?ui=new`);
});

const totals = (page: Page) => page.locator('#report-dialog p strong').allTextContents();

test('a report that fails keeps no figures from the one before', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  page.once('dialog', (dialog) => void dialog.accept('100.00'));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
  await addToCart(page, 'Key Soap Bar');
  await page.click('#checkout');
  await page.click('#receipt-close');

  await page.locator('#sales-report').dispatchEvent('click');
  await expect(page.locator('#report-rows tr')).toHaveCount(1);
  await expect(page.locator('#report-total')).toHaveText(/^GHS [1-9]/);

  await page.route('**/api/reports/sales?*', (route) => route.abort('connectionrefused'));
  await page.click('#report-run');
  await expect(page.locator('#report-error')).toHaveText(NO_ANSWER);
  await expect(page.locator('#report-rows tr')).toHaveCount(0);
  expect(await totals(page)).toEqual(['–', '–', '–', '–', '–', '–']);

  await page.unroute('**/api/reports/sales?*');
  await page.click('#report-run');
  await expect(page.locator('#report-total')).toHaveText(/^GHS [1-9]/);
  await expect(page.locator('#report-error')).toBeEmpty();
});

test('with the till server gone, each window says so in plain words', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await page.route('**/api/**', (route) => route.abort('connectionrefused'));

  await page.locator('#find-sale').dispatchEvent('click');
  await expect(page.locator('#sale-error')).toHaveText(NO_ANSWER);
  await page.click('#sale-close');
  await page.locator('#momo-pending').dispatchEvent('click');
  await expect(page.locator('#momo-error')).toHaveText(NO_ANSWER);
  await page.click('#momo-close');
  await page.locator('#sales-report').dispatchEvent('click');
  await expect(page.locator('#report-error')).toHaveText(NO_ANSWER);
  await page.click('#report-close');
  await openForm(page, 'backup-section');
  await expect(page.locator('#backup-status')).toHaveText(NO_ANSWER);
});

/** Holds the next request to this address until it is let go. */
async function hold(page: Page, address: string, answer?: object): Promise<() => void> {
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  await page.route(address, async (route) => {
    await held;
    return answer ? route.fulfill({ json: answer }) : route.continue();
  }, { times: 1 });
  return () => go();
}

test('a late answer to an earlier report is not shown for the later one', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  const old = { sales: 99_900, refunds: 0, net: 99_900, received: 99_900, unconfirmed: 0, outstanding: 0 };
  const go = await hold(page, '**/api/reports/sales?*', { sales: [], totals: old });
  await page.locator('#sales-report').dispatchEvent('click');
  await page.click('#report-run');
  await expect(page.locator('#report-total')).toHaveText('GHS 0.00');
  const late = page.waitForResponse((response) => response.url().includes('/api/reports/sales'));
  go();
  await (await late).finished();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  await expect(page.locator('#report-total')).toHaveText('GHS 0.00');
});

test('a sale whose answer got lost: the till says that it may be saved, and Sell again does not sell twice', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Key Soap Bar');
  await page.route('**/api/checkout', async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toHaveText(
    "The till server does not answer. It isn't known whether the sale was saved. Press Sell again without changing anything: it will not be sold twice.",
  );
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(1);
});

test("an answer that comes when another form is open says which form it is from", async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openForm(page, 'stock-form');
  await selectByText(page, '#stock-product', 'WATER-500');
  await page.fill('#stock-qty', '10');
  await page.fill('#stock-cost', '0.90');
  await page.fill('#stock-supplier', 'Volta Drinks');
  const go = await hold(page, '**/api/stock/receive');
  await page.click('#stock-form button[type=submit]');
  await page.click('#manage-close');
  await openForm(page, 'product-form');
  go();
  await expect(page.locator('#manage-message')).toHaveText('Receive stock: Received. 60 now in stock.');
});

test('a cash-up limit that cannot be read is said, and none from before stays in the field', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openForm(page, 'cash-limit-form');
  await expect(page.locator('#cash-limit')).toHaveValue('5.00');
  await page.route('**/api/settings', (route) => route.abort('connectionrefused'));
  await openForm(page, 'cash-limit-form');
  await expect(page.locator('#manage-error')).toHaveText(NO_ANSWER);
  await expect(page.locator('#cash-limit')).toHaveValue('');
});

test('after adding somebody, the managers can still be picked for an approval', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await openForm(page, 'staff-form');
  await page.fill('#staff-name', 'Yaa Newcashier');
  await page.fill('#staff-pin', '6150');
  await page.click('#staff-form button[type=submit]');
  await expect(page.locator('#manage-message')).toHaveText('Yaa Newcashier added as cashier.');
  await page.click('#manage-close');
  await page.locator('#sales-report').dispatchEvent('click');
  await expect(page.locator('#report-cashier option')).toHaveText(['All cashiers', 'Ama Cashier', 'Kofi Manager', 'Esi Admin', 'Yaa Newcashier'], { useInnerText: false });
});
