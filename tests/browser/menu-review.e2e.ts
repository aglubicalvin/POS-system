import type { Page } from '@playwright/test';
import { expect, login, PIN, test } from './fixture.ts';

/**
 * Review fixes for the side menu: a folded or closed section must not break the
 * tabs that open Manage, keyboard focus must survive the menu redrawing itself,
 * a stalled brand file must not keep the banner from mounting, and the banner
 * hides whenever the till itself is hidden.
 */

const newLook = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
    localStorage.setItem('till-menu:*', JSON.stringify({ more: { records: true, admin: true, stock: true } }));
  });

const menu = (page: Page) => page.locator('nav.till-menu');
const tab = (page: Page, name: string) => menu(page).getByRole('button', { name, exact: true });

test('44. with Stock closed, Settings > Cash-up limit still opens Manage', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Esi Admin', PIN.admin);
  await menu(page).getByRole('button', { name: 'Stock' }).click();
  await expect(tab(page, 'Products')).toHaveCount(0);
  await tab(page, 'Settings').click();
  await page.getByRole('button', { name: 'Cash-up limit' }).click();
  await expect(page.locator('#manage-dialog')).toHaveJSProperty('open', true);
});

test('45. keyboard focus stays on the section heading and on "Show more" after the menu redraws', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Esi Admin', PIN.admin);
  const records = menu(page).getByRole('button', { name: 'Records' });
  await records.focus();
  await page.keyboard.press('Enter');
  await expect(records).toHaveAttribute('aria-expanded', 'false');
  await expect(records).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(records).toHaveAttribute('aria-expanded', 'true');
  await expect(records).toBeFocused();

  const less = menu(page).locator('button[data-more="records"]');
  await less.focus();
  await page.keyboard.press('Enter');
  await expect(less).toHaveAttribute('aria-expanded', 'false');
  await expect(less).toBeFocused();
});

test('46. a brand file that never answers still lets the banner and its shift buttons mount', async ({ page, till }) => {
  await newLook(page);
  await page.route('**/brand/brand.json', () => {
    // Never answer.
  });
  await login(page, till, 'Esi Admin', PIN.admin);
  await expect(page.locator('.brand-bar')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('.brand-bar #open-shift')).toBeVisible();
});

test('47. the banner hides whenever the till screen is hidden (pairing, login)', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Esi Admin', PIN.admin);
  await expect(page.locator('.brand-bar')).toBeVisible();
  await page.evaluate(() => {
    const doc = (globalThis as unknown as { document: { getElementById(id: string): { hidden: boolean } } }).document;
    doc.getElementById('till-view').hidden = true;
    doc.getElementById('login-view').hidden = true;
  });
  await expect(page.locator('.brand-bar')).toBeHidden();
  await expect(menu(page)).toBeHidden();
});

test('48. on a narrow screen the sale screen is one column: products, then the cart below', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize({ width: 600, height: 900 });
  await login(page, till, 'Esi Admin', PIN.admin);
  const catalog = (await page.locator('#catalog').boundingBox())!;
  const cart = (await page.locator('#cart').boundingBox())!;
  expect(catalog.width).toBeGreaterThan(300);
  expect(cart.y).toBeGreaterThanOrEqual(catalog.y + catalog.height - 1);
});
