import type { Page } from '@playwright/test';
import { count, expect, login, PIN, test } from './fixture.ts';

/**
 * The Suppliers tab of the new look, for managers and admins. What the server refuses is
 * in `suppliers.test.ts`; this is what people see and press. All data is fake: the fixture
 * starts with one supplier, "Fake Wholesale Ltd", and its delivery.
 */
const menu = (page: Page) => page.locator('nav.till-menu');
const tillPage = (page: Page) => page.locator('.till-page');
const label = (page: Page, text: string) => tillPage(page).getByLabel(text, { exact: true });
const rows = (page: Page) => tillPage(page).locator('tbody tr');
const SAVE = '**/api/suppliers';

async function openSuppliers(page: Page): Promise<void> {
  const folded = page.locator('.brand-menu-button[aria-expanded="false"]');
  if ((await folded.count()) > 0) await folded.click();
  await menu(page).getByRole('button', { name: 'Suppliers', exact: true }).click();
  await expect(tillPage(page).locator('h1')).toHaveText('Suppliers');
  await expect(rows(page).first()).toBeVisible();
}

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
});

test('a manager adds a supplier, changes it, and finds it again', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openSuppliers(page);
  await expect(tillPage(page)).not.toContainText('Not available');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('Fake Wholesale Ltd');

  await tillPage(page).getByRole('button', { name: 'New supplier' }).click();
  await label(page, 'Name').fill('Volta Drinks');
  await label(page, 'Telephone').fill('030 000 0000');
  await tillPage(page).getByRole('button', { name: 'Save' }).click();
  await expect(tillPage(page).getByRole('status').filter({ hasText: 'Volta Drinks is saved.' })).toBeVisible();
  await expect(rows(page)).toHaveCount(2);

  await tillPage(page).getByRole('button', { name: 'Change: Volta Drinks' }).click();
  await expect(label(page, 'Telephone')).toHaveValue('030 000 0000');
  await label(page, 'E-mail').fill('orders@volta.example');
  await tillPage(page).getByRole('button', { name: 'Save' }).click();
  await expect(rows(page).filter({ hasText: 'Volta Drinks' })).toContainText('orders@volta.example');

  await label(page, 'Search').fill('volta');
  await expect(rows(page)).toHaveCount(1);
  await label(page, 'Search').fill('nobody');
  await expect(rows(page)).toHaveText('No supplier matches.');
});

test('a name that is taken is refused in plain words, and what was typed stays', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await openSuppliers(page);
  await tillPage(page).getByRole('button', { name: 'New supplier' }).click();
  await label(page, 'Name').fill('fake wholesale ltd');
  await label(page, 'Telephone').fill('030 000 0000');
  await tillPage(page).getByRole('button', { name: 'Save' }).click();
  await expect(tillPage(page).getByRole('alert')).toHaveText('Fake Wholesale Ltd is in the list already');
  await expect(label(page, 'Telephone')).toHaveValue('030 000 0000');
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM suppliers')).toBe(1);
});

test('a form opened before somebody else changed the supplier says so, and saves nothing', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openSuppliers(page);
  await tillPage(page).getByRole('button', { name: 'Change: Fake Wholesale Ltd' }).click();
  till.db.prepare("UPDATE suppliers SET phone = '030 999 9999', updated_at = '2099-01-01T00:00:00.000Z'").run();
  await label(page, 'Telephone').fill('1');
  await tillPage(page).getByRole('button', { name: 'Save' }).click();
  await expect(tillPage(page).getByRole('alert')).toHaveText('Somebody else has changed Fake Wholesale Ltd meanwhile. Nothing was saved now: open it from the list again.');
  await tillPage(page).getByRole('button', { name: 'All suppliers' }).click();
  await expect(rows(page)).toContainText('030 999 9999');
});

test('a supplier whose answer got lost is saved once', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openSuppliers(page);
  await tillPage(page).getByRole('button', { name: 'New supplier' }).click();
  await label(page, 'Name').fill('Volta Drinks');
  await page.route(SAVE, async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  }, { times: 1 });
  await tillPage(page).getByRole('button', { name: 'Save' }).click();
  await tillPage(page).getByRole('button', { name: 'Ask again' }).click();
  await expect(tillPage(page).getByRole('status').filter({ hasText: 'Volta Drinks is saved.' })).toBeVisible();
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
  await tillPage(page).getByRole('button', { name: 'New supplier' }).click();
  await expect(label(page, 'Name')).toBeInViewport({ ratio: 1 });
  expect(await overflow()).toBeLessThanOrEqual(0);
});
