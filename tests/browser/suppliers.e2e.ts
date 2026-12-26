import type { Page } from '@playwright/test';
import { count, expect, login, PIN, test } from './fixture.ts';

/**
 * The Suppliers tab of the new look, for managers and admins. What the server refuses is
 * in `suppliers.test.ts`; this is what people see and press. All data is fake: the fixture
 * starts with one supplier, "Fake Wholesale Ltd", and its delivery.
 */
const menu = (page: Page) => page.locator('nav.till-menu');
const rows = (page: Page) => page.locator('.till-page tbody tr');
const SAVE = '**/api/suppliers';

async function openSuppliers(page: Page): Promise<void> {
  const folded = page.locator('.brand-menu-button[aria-expanded="false"]');
  if ((await folded.count()) > 0) await folded.click();
  await menu(page).getByRole('button', { name: 'Suppliers', exact: true }).click();
  await expect(page.locator('.till-page h1')).toHaveText('Suppliers');
  await expect(rows(page).first()).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
});

test('a manager adds a supplier, changes it, and finds it again', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openSuppliers(page);
  await expect(page.locator('.till-page')).not.toContainText('Not available');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('Fake Wholesale Ltd');

  await page.getByRole('button', { name: 'New supplier' }).click();
  await page.getByLabel('Name').fill('Volta Drinks');
  await page.getByLabel('Telephone').fill('030 000 0000');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Volta Drinks is saved.' })).toBeVisible();
  await expect(rows(page)).toHaveCount(2);

  await page.getByRole('button', { name: 'Change: Volta Drinks' }).click();
  await expect(page.getByLabel('Telephone')).toHaveValue('030 000 0000');
  await page.getByLabel('E-mail').fill('orders@volta.example');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(rows(page).filter({ hasText: 'Volta Drinks' })).toContainText('orders@volta.example');

  await page.getByLabel('Search').fill('volta');
  await expect(rows(page)).toHaveCount(1);
  await page.getByLabel('Search').fill('nobody');
  await expect(rows(page)).toHaveText('No supplier matches.');
});

test('a name that is taken is refused in plain words, and what was typed stays', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await openSuppliers(page);
  await page.getByRole('button', { name: 'New supplier' }).click();
  await page.getByLabel('Name').fill('fake wholesale ltd');
  await page.getByLabel('Telephone').fill('030 000 0000');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.locator('.till-page [role=alert]')).toHaveText('Fake Wholesale Ltd is in the list already');
  await expect(page.getByLabel('Telephone')).toHaveValue('030 000 0000');
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM suppliers')).toBe(1);
});

test('a supplier whose answer got lost is saved once', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openSuppliers(page);
  await page.getByRole('button', { name: 'New supplier' }).click();
  await page.getByLabel('Name').fill('Volta Drinks');
  await page.route(SAVE, async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.getByRole('button', { name: 'Save' }).click();
  await page.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByRole('status').filter({ hasText: 'Volta Drinks is saved.' })).toBeVisible();
  expect(count(till.db, "SELECT COUNT(*) AS n FROM suppliers WHERE name = 'Volta Drinks'")).toBe(1);
});

test('a cashier has no Suppliers tab, and the server refuses the list', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(menu(page).getByRole('button', { name: 'Sell', exact: true })).toBeVisible();
  await expect(menu(page).getByText('Suppliers')).toHaveCount(0);
  const status = await page.evaluate(async () => {
    const { localStorage, sessionStorage, fetch } = globalThis as any;
    const headers = { authorization: `Bearer ${sessionStorage.getItem('till-token')}`, 'x-till-device': localStorage.getItem('till-device') ?? '' };
    return (await fetch('/api/suppliers', { headers })).status;
  });
  expect(status).toBe(403);
});

test('on a phone the page fits, and only the table scrolls sideways', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openSuppliers(page);
  const overflow = () => page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth - (globalThis as any).innerWidth);
  expect(await overflow()).toBeLessThanOrEqual(0);
  await page.getByRole('button', { name: 'New supplier' }).click();
  await expect(page.getByLabel('Name')).toBeInViewport({ ratio: 1 });
  expect(await overflow()).toBeLessThanOrEqual(0);
});
