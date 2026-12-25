import type { Locator, Page } from '@playwright/test';
import { addToCart, count, expect, login, PIN, test } from './fixture.ts';

/**
 * The new look gives the cart a box of its own, with Sell always in view, and moves the
 * till's buttons into a banner and a menu. So whatever tells the cashier that something
 * went wrong has to be in view as well, and must not look like good news.
 */
const newLook = (page: Page) => page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
const DANGER = 'rgb(127, 29, 29)';

/** All of it is on the screen, with nothing lying over it. */
async function expectReadable(what: Locator): Promise<void> {
  await expect(what).toBeInViewport({ ratio: 0.99 });
  const covered = await what.evaluate((el: any) => {
    const { left, right, top, bottom } = el.getBoundingClientRect();
    const [middle, centre] = [(top + bottom) / 2, (left + right) / 2];
    const points = { above: [centre, top + 6], centre: [centre, middle], below: [centre, bottom - 6], left: [left + 6, middle], right: [right - 6, middle] };
    return Object.entries(points)
      .map(([where, [x, y]]) => [where, (globalThis as any).document.elementFromPoint(x, y)] as const)
      .filter(([, there]) => !el.contains(there))
      .map(([where, there]) => `${where}: ${there?.id || there?.className || there?.tagName}`);
  });
  expect(covered).toEqual([]);
}

for (const [screen, viewport] of [
  ['a till screen', { width: 1366, height: 768 }],
  ['a phone-sized screen', { width: 360, height: 800 }],
] as const) {
  test(`on ${screen}, a refused sale says why right above Sell, in view`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(viewport);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, 'Sachet Water 500ml');
    await addToCart(page, 'Key Soap Bar');
    await addToCart(page, 'TV 32 inch', 3);
    await page.locator('#checkout').click();
    const why = page.locator('#checkout-error');
    await expect(why).toContainText(/only 2 in stock/i);
    await expectReadable(why);
    await expectReadable(page.locator('#checkout'));
    const [reason, sell] = [(await why.boundingBox())!, (await page.locator('#checkout').boundingBox())!];
    expect(reason.y + reason.height, 'the reason ends above Sell').toBeLessThanOrEqual(sell.y);
    expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(0);
  });
}

for (const [screen, viewport] of [
  ['a phone-sized screen', { width: 360, height: 800 }],
  ['a small tablet with the menu open', { width: 800, height: 700 }],
] as const) {
  test(`on ${screen}, an unknown barcode says so in view, also from the cart further down`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(viewport);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, 'Sachet Water 500ml');
    await page.locator('#checkout').scrollIntoViewIfNeeded();
    await page.locator('#product-search').fill('999999');
    await page.locator('#product-search').press('Enter');
    await expect(page.locator('#scan-message')).toContainText('No product has barcode 999999');
    await expectReadable(page.locator('#scan-message'));
  });
}

for (const file of ['brand/brand-bar.js', 'brand/side-menu.js']) {
  test(`when ${file} can't load, the till keeps its own buttons`, async ({ page, till }) => {
    await newLook(page);
    await page.route(`**/${file}`, (route) => route.abort());
    await login(page, till, 'Kofi Manager', PIN.manager);
    await expect(page.locator('.brand-bar')).toHaveCount(0);
    for (const id of ['open-shift', 'find-sale', 'momo-pending', 'sales-report', 'manage', 'logout']) await expect(page.locator(`#${id}`), id).toBeVisible();
    await page.locator('#logout').click();
    await expect(page.locator('#login-view')).toBeVisible();
  });
}

test('a file with problems is not announced in green', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Esi Admin', PIN.admin);
  await page.locator('nav.till-menu').getByRole('button', { name: 'Products', exact: true }).click();
  const summary = page.locator('#import-summary');
  const preview = async (csv: string) => {
    await page.setInputFiles('#import-file', { name: 'products.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) });
    await page.locator('#import-preview').click();
  };
  const good = 'sku,barcode,name,price,vat,serial_tracked,cost,low_stock\nMILK-1L,,Fresh Milk 1L,18.00,0,no,14.00,5\n';
  await preview(`${good}BAD-1,,Milk powder,not a price,0,no,1.00,5\n`);
  await expect(summary).toContainText(/1 of 2 row\(s\) have problems/);
  await expect(summary).toHaveCSS('color', DANGER);
  await preview(good);
  await expect(summary).toHaveText('1 row(s) look good. Press Import to save them.');
  await expect(summary).not.toHaveCSS('color', DANGER);
});
