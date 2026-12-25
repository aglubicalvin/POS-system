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

test('49. on a phone-width screen the scan box keeps a usable width and no banner button is cut off', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page, till, 'Esi Admin', PIN.admin);
  // The fullest banner: a shift was closed before, so "Last Z-report" is offered too.
  await page.evaluate(() => {
    const doc = (globalThis as any).document;
    doc.getElementById('last-z').hidden = false;
  });

  const search = page.locator('#product-search');
  const box = (await search.boundingBox())!;
  expect(box.width).toBeGreaterThan(200);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(360);

  // Everything else in the banner is on the screen, and nothing sits on the scan box.
  const parts = await page
    .locator('.brand-bar button:visible, .brand-bar .brand-avatar:visible, .brand-bar .brand-logo:visible, .brand-bar .brand-logo-placeholder:visible')
    .all();
  expect(parts.length).toBeGreaterThanOrEqual(4);
  for (const part of parts) {
    const other = (await part.boundingBox())!;
    expect(other.x, await part.innerText()).toBeGreaterThanOrEqual(0);
    expect(other.x + other.width, await part.innerText()).toBeLessThanOrEqual(360);
    expect(other.y + other.height <= box.y || other.y >= box.y + box.height, await part.innerText()).toBe(true);
  }

  // The page starts below the banner, and a typed name finds the product.
  const banner = (await page.locator('.brand-bar').boundingBox())!;
  expect((await page.locator('#catalog').boundingBox())!.y).toBeGreaterThanOrEqual(banner.y + banner.height);
  await search.fill('Key Soap');
  await expect(page.locator('#catalog .product:visible')).toHaveCount(1);

  // Pages without a scan box don't keep an empty row for it.
  await tab(page, 'Customers').click();
  expect((await page.locator('.brand-bar').boundingBox())!.height).toBeLessThan(80);
});

/* ------------------------------------------ narrow screens: over the page */

/** New look, on a till whose user last left the menu open. */
const leftOpen = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
    // What the user does in the test is saved under their own key, which counts before this one.
    localStorage.setItem('till-menu:*', JSON.stringify({ folded: false, more: { records: true, admin: true, stock: true } }));
  });

const PHONE = { width: 360, height: 800 };
const menuButton = (page: Page) => page.locator('.brand-bar .brand-menu-button');
const menuWidth = async (page: Page) => (await menu(page).boundingBox())!.width;
/** How far the page can be scrolled sideways, in pixels. */
const sideways = (page: Page) =>
  page.evaluate(() => {
    const { document: doc, innerWidth } = globalThis as any;
    return (doc.documentElement.scrollWidth - innerWidth) as number;
  });

async function openMenu(page: Page): Promise<void> {
  await menuButton(page).click();
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');
  await expect.poll(() => menuWidth(page)).toBeGreaterThan(250);
}

async function expectFolded(page: Page, why?: string): Promise<void> {
  await expect(menuButton(page), why).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(() => menuWidth(page), why).toBeLessThan(90);
}

test('50. on a phone the open menu lies over the page: the page keeps its place and never scrolls sideways', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize(PHONE);
  await login(page, till, 'Esi Admin', PIN.admin);
  for (const name of ['Sell', 'Customers', 'Hire purchase', 'Payroll deductions']) {
    await tab(page, name).click();
    const content = page.locator(name === 'Sell' ? '#till-view main' : '.till-page');
    if (name !== 'Sell') await expect(content).toContainText("isn't connected to the office");
    expect(await sideways(page), `${name}, menu folded`).toBeLessThanOrEqual(0);
    const before = await content.boundingBox();

    await openMenu(page);
    expect(await sideways(page), `${name}, menu open`).toBeLessThanOrEqual(0);
    expect(await content.boundingBox(), `${name}: the page stays where it was`).toEqual(before);
    const onTop = await page.evaluate(() => Boolean((globalThis as any).document.elementFromPoint(200, 400)?.closest('.till-menu')));
    expect(onTop, `${name}: the menu is on top`).toBe(true);

    await menuButton(page).click();
    await expectFolded(page, name);
  }
});

test('51. on a phone the menu starts folded, whatever was saved, and opening it there is not remembered', async ({ page, till }) => {
  await leftOpen(page);
  await page.setViewportSize(PHONE);
  await login(page, till, 'Esi Admin', PIN.admin);
  await expectFolded(page, 'after logging in');
  await openMenu(page);
  await menu(page).getByRole('button', { name: 'Records' }).click();
  await page.reload();
  await expectFolded(page, 'after a reload');

  // On a wide screen the same user's own choice still stands, both ways.
  await page.setViewportSize({ width: 1366, height: 768 });
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');
  await expect(menu(page).getByRole('button', { name: 'Records' })).toHaveAttribute('aria-expanded', 'false');
  await menuButton(page).click();
  await expectFolded(page, 'folded on a wide screen');
  await page.setViewportSize(PHONE);
  await openMenu(page);
  await page.setViewportSize({ width: 1366, height: 768 });
  await expectFolded(page, 'back on the wide screen');
});

test('52. on a phone the open menu closes on a tab and on Escape, and the page behind it takes no focus', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize(PHONE);
  await login(page, till, 'Esi Admin', PIN.admin);

  // A page tab.
  await openMenu(page);
  await tab(page, 'Customers').click();
  await expectFolded(page, 'after the Customers tab');
  await expect(page.locator('.till-page h1')).toHaveText('Customers');

  // One of the till's own buttons: its dialog opens, and closing it returns to the menu button.
  await openMenu(page);
  await tab(page, 'Products').click();
  await expectFolded(page, 'after the Products tab');
  await expect(page.locator('#manage-dialog')).toHaveJSProperty('open', true);
  await page.locator('#manage-close').click();
  await expect(menuButton(page)).toBeFocused();

  // A tab that opens Manage at one of its forms.
  await openMenu(page);
  await tab(page, 'Goods received').click();
  await expectFolded(page, 'after the Goods received tab');
  await expect(page.locator('#manage-dialog')).toHaveJSProperty('open', true);
  await page.locator('#manage-close').click();

  // Section headings and "Show less" are not tabs: the menu stays open.
  await openMenu(page);
  await menu(page).getByRole('button', { name: 'Stock' }).click();
  await menu(page).locator('button[data-more="records"]').click();
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');

  // Tab and Shift+Tab stay off the page that the menu covers.
  await tab(page, 'Sell').focus();
  await page.keyboard.press('Shift+Tab');
  expect(await page.evaluate(() => Boolean((globalThis as any).document.activeElement.closest('#till-view')))).toBe(false);

  await menu(page).getByRole('button', { name: 'Records' }).focus();
  await page.keyboard.press('Escape');
  await expectFolded(page, 'after Escape');
  await expect(menuButton(page)).toBeFocused();
});

test.describe('with a finger', () => {
  test.use({ hasTouch: true });

  test('53. on a phone a tap outside the open menu closes it, and does nothing to the page below', async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(PHONE);
    await login(page, till, 'Esi Admin', PIN.admin);
    const product = (await page.locator('#catalog .product', { hasText: 'Key Soap' }).boundingBox())!;
    const spot = { x: 330, y: product.y + product.height / 2 };
    expect(spot.x, 'the spot is on the product').toBeLessThan(product.x + product.width);

    await openMenu(page);
    await page.touchscreen.tap(spot.x, spot.y);
    await expectFolded(page, 'after a tap on the page');
    await expect(page.locator('#cart-lines')).not.toContainText('Key Soap');

    // The same tap without the menu does sell the product.
    await page.touchscreen.tap(spot.x, spot.y);
    await expect(page.locator('#cart-lines')).toContainText('Key Soap');

    // The banner above the menu is outside it too: the scan box can be used at once.
    await openMenu(page);
    await page.locator('#product-search').tap();
    await expectFolded(page, 'after a tap on the scan box');
    await expect(page.locator('#product-search')).toBeFocused();
  });
});

test('54. from 768 pixels up the open menu still stands beside the page, and every page fits', async ({ page, till }) => {
  await leftOpen(page);
  await page.setViewportSize({ width: 768, height: 1024 });
  await login(page, till, 'Esi Admin', PIN.admin);
  await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');
  for (const name of ['Sell', 'Customers', 'Hire purchase', 'Payroll deductions']) {
    await tab(page, name).click();
    await expect(menuButton(page)).toHaveAttribute('aria-expanded', 'true');
    const content = (await page.locator(name === 'Sell' ? '#till-view main' : '.till-page').boundingBox())!;
    expect(content.x, `${name} starts beside the menu`).toBeGreaterThanOrEqual(270);
    expect(await sideways(page), name).toBeLessThanOrEqual(0);
  }

  await page.setViewportSize({ width: 767, height: 1024 });
  await expectFolded(page, 'one pixel narrower');
});
