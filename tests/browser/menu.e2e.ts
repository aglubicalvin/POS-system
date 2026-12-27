import type { Page } from '@playwright/test';
import { addToCart, expect, login, openTill, PIN, test } from './fixture.ts';

/**
 * The side menu in the new look: a banner on every till screen,
 * a menu that folds to an icon strip, foldable sections with "Show N more", tabs by
 * role, and every existing screen reachable from it. With the look off, none of it.
 */

/** New look on, as a till where "Show more" was opened (test 35 clears that itself). */
const newLook = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
    if (localStorage.getItem('till-menu:*') === null) {
      localStorage.setItem('till-menu:*', JSON.stringify({ more: { records: true, admin: true, stock: true } }));
    }
  });

const menu = (page: Page) => page.locator('nav.till-menu');
const tab = (page: Page, name: string) => menu(page).getByRole('button', { name, exact: true });
/** The line at the foot says when the till last synced: it looks like a tab, but isn't one. */
const labels = (page: Page) => menu(page).locator('.till-tab:not(.till-sync) .till-tab-label:visible').allTextContents();

test('34. the menu button folds the menu to an icon strip with the top section only, and opens it again', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize({ width: 1366, height: 768 });
  await login(page, till, 'Esi Admin', PIN.admin);
  const burger = page.locator('.brand-bar .brand-menu-button');
  await expect(burger).toHaveAttribute('aria-expanded', 'true');
  const open = (await menu(page).boundingBox())!;
  expect(open.width).toBeGreaterThan(250);
  await expect(menu(page).locator('.till-section-head', { hasText: 'Records' })).toBeVisible();

  await burger.click();
  await expect(burger).toHaveAttribute('aria-expanded', 'false');
  await expect.poll(async () => (await menu(page).boundingBox())!.width).toBeLessThan(90);
  await expect(menu(page).locator('.till-section-head')).toHaveCount(0);
  await expect(tab(page, 'Sell')).toBeVisible();
  await expect(tab(page, 'Hire purchase')).toBeVisible();

  await burger.click();
  await expect.poll(async () => (await menu(page).boundingBox())!.width).toBeGreaterThan(250);
});

test('35. sections fold with their chevron, "Show N more" reveals the rest, and both are remembered for the user', async ({ page, till }) => {
  // Start this user from no saved menu state.
  await page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
    localStorage.setItem('till-menu:*', '{}');
  });
  await login(page, till, 'Esi Admin', PIN.admin);
  const records = menu(page).getByRole('button', { name: 'Records' });
  await expect(records).toHaveAttribute('aria-expanded', 'true');
  await expect(tab(page, 'Sales history')).toBeVisible();
  await expect(tab(page, 'Reports')).toBeHidden();
  const more = menu(page).getByRole('button', { name: 'Show 2 more' }).first();
  await more.click();
  await expect(tab(page, 'Reports')).toBeVisible();
  await expect(menu(page).getByRole('button', { name: 'Show less' }).first()).toBeVisible();

  await menu(page).getByRole('button', { name: 'Stock' }).click();
  await expect(menu(page).getByRole('button', { name: 'Stock' })).toHaveAttribute('aria-expanded', 'false');
  await expect(tab(page, 'Products')).toBeHidden();

  await page.reload();
  await expect(menu(page).getByRole('button', { name: 'Stock' })).toHaveAttribute('aria-expanded', 'false');
  await expect(tab(page, 'Reports')).toBeVisible();
});

const ROLE_TABS = {
  cashier: ['Sell', 'Find sale & refunds', 'Customers', 'Sales history', 'Cash-up & Z-reports', 'Unconfirmed MoMo'],
  manager: [
    'Sell', 'Find sale & refunds', 'Customers', 'Hire purchase', 'Payroll deductions',
    'Products', 'Goods received', 'Suppliers',
    'Sales history', 'Cash-up & Z-reports', 'Unconfirmed MoMo', 'Reports', 'Activity log',
    'Settings', 'Discount limit',
  ],
  admin: [
    'Sell', 'Find sale & refunds', 'Customers', 'Hire purchase', 'Payroll deductions',
    'Products', 'Goods received', 'Suppliers',
    'Sales history', 'Cash-up & Z-reports', 'Unconfirmed MoMo', 'Reports', 'Activity log',
    'Staff & PINs', 'Tills & devices', 'Settings', 'Discount limit', 'Backups', 'Data import',
  ],
} as const;

for (const [role, name, pin] of [
  ['cashier', 'Ama Cashier', PIN.cashier],
  ['manager', 'Kofi Manager', PIN.manager],
  ['admin', 'Esi Admin', PIN.admin],
] as const) {
  test(`36. a ${role} sees exactly the ${role}'s tabs, in order`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize({ width: 1366, height: 1400 });
    await login(page, till, name, pin);
    await expect(tab(page, 'Sell')).toHaveAttribute('aria-current', 'page');
    expect(await labels(page)).toEqual([...ROLE_TABS[role]]);
    await expect(menu(page).locator('.till-menu-who')).toContainText(name);
    await expect(menu(page).locator('.till-sync')).toHaveText('Not connected to the office');
  });
}

test('37. every existing screen opens from the menu, and tabs with no backend say so plainly', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize({ width: 1366, height: 1400 });
  await login(page, till, 'Esi Admin', PIN.admin);

  const opens = async (tabName: string, dialog: string, close: string) => {
    await tab(page, tabName).click();
    await expect(page.locator(dialog)).toBeVisible();
    await page.click(close);
    await expect(page.locator(dialog)).toBeHidden();
  };
  await opens('Find sale & refunds', '#sale-dialog', '#sale-close');
  await opens('Unconfirmed MoMo', '#momo-dialog', '#momo-close');
  await opens('Reports', '#report-dialog', '#report-close');
  for (const [tabName, form] of [
    ['Products', '#product-form'],
    ['Goods received', '#stock-form'],
    ['Staff & PINs', '#staff-form'],
    ['Backups', '#backup-section'],
    ['Data import', '#import-section'],
  ] as const) {
    await tab(page, tabName).click();
    await expect(page.locator('#manage-dialog')).toBeVisible();
    await expect(page.locator(form)).toBeInViewport();
    await page.click('#manage-close');
  }

  await tab(page, 'Settings').click();
  await expect(page.locator('.till-page h1')).toHaveText('Settings');
  await page.locator('.till-page').getByRole('button', { name: 'Cash-up limit' }).click();
  await expect(page.locator('#cash-limit-form')).toBeInViewport();
  await page.click('#manage-close');

  await tab(page, 'Cash-up & Z-reports').click();
  await expect(page.locator('.till-page h1')).toHaveText('Cash-up & Z-reports');
  await expect(tab(page, 'Cash-up & Z-reports')).toHaveAttribute('aria-current', 'page');
  await expect(page.locator('#till-view main')).toBeHidden();

  // Their data comes from the office, and this till isn't connected to one.
  for (const name of ['Customers', 'Hire purchase', 'Payroll deductions']) {
    await tab(page, name).click();
    await expect(page.locator('.till-page h1')).toHaveText(name);
    await expect(page.locator('.till-page')).toContainText("This till isn't connected to the office yet.");
    await expect(page.locator('.till-page button, .till-page input, .till-page select')).toHaveCount(0);
  }
  await expect(menu(page)).toContainText('Not connected to the office');

  for (const [tabName, title] of [
    ['Activity log', 'Activity log'],
    ['Tills & devices', 'Tills & devices'],
    ['Sales history', 'Sales history'],
  ] as const) {
    await tab(page, tabName).click();
    await expect(page.locator('.till-page h1')).toHaveText(title);
    await expect(page.locator('.till-page')).toContainText('Not available in the till yet');
    // No working-looking buttons on a page with no backend.
    await expect(page.locator('.till-page button, .till-page input, .till-page select')).toHaveCount(0);
  }

  await tab(page, 'Sell').click();
  await expect(page.locator('#till-view main')).toBeVisible();
  await expect(page.locator('#product-search')).toBeVisible();
});

test('38. keyboard only: fold the menu, unfold it, and open a tab with Enter', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await page.locator('.brand-bar .brand-menu-button').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('.brand-bar .brand-menu-button')).toHaveAttribute('aria-expanded', 'false');
  await page.keyboard.press('Space');
  await expect(page.locator('.brand-bar .brand-menu-button')).toHaveAttribute('aria-expanded', 'true');
  // Tab forward until the Customers tab has focus, then open it.
  for (let i = 0; i < 30; i += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => (globalThis as any).document.activeElement?.textContent?.trim());
    if (focused === 'Customers') break;
  }
  await page.keyboard.press('Enter');
  await expect(page.locator('.till-page h1')).toHaveText('Customers');
  await expect(tab(page, 'Customers')).toHaveAttribute('aria-current', 'page');
  // Every menu tab is at least 44px tall.
  for (const box of await menu(page).locator('.till-tab:visible').evaluateAll((els) => els.map((e) => e.getBoundingClientRect().height))) {
    expect(box).toBeGreaterThanOrEqual(44);
  }
});

/**
 * Blue = hue 190-260 with a chroma (max - min channel) of at least 0.08. Chroma,
 * not HSL saturation: near white, HSL saturation is inflated, so the shop's own
 * light grey #F6F7F9 would read as 18% "saturated". Slate #475569 (chroma 0.13)
 * and every real blue are still caught; the greys #4A4F57 and #F6F7F9 are not.
 */
function isBlue(rgb: string): boolean {
  const m = rgb.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?/);
  if (!m || (m[4] !== undefined && Number(m[4]) === 0)) return false;
  const [r, g, b] = [Number(m[1]) / 255, Number(m[2]) / 255, Number(m[3]) / 255];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const chroma = max - min;
  if (chroma < 0.08) return false;
  let h = max === r ? ((g - b) / chroma) % 6 : max === g ? (b - r) / chroma + 2 : (r - g) / chroma + 4;
  h = (h * 60 + 360) % 360;
  return h >= 190 && h <= 260;
}

test('39. no blue colour is left on any new-look screen (the logo image aside)', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize({ width: 1366, height: 1400 });
  const blues: string[] = [];
  const sweep = async (where: string) => {
    const found = await page.evaluate(() => {
      const out: string[] = [];
      const doc = (globalThis as any).document;
      for (const el of doc.querySelectorAll('body *:not(img):not(script):not(style)')) {
        const cs = (globalThis as any).getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden') continue;
        for (const prop of ['color', 'background-color', 'border-top-color', 'border-bottom-color', 'border-left-color', 'border-right-color', 'outline-color']) {
          out.push(`${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''} ${prop} ${cs.getPropertyValue(prop)}`);
        }
      }
      return out;
    });
    for (const line of found) if (isBlue(line.slice(line.lastIndexOf(' rgb')))) blues.push(`${where}: ${line}`);
  };
  await page.goto(till.base);
  await expect(page.locator('#login-user option')).not.toHaveCount(0);
  await sweep('login');
  await login(page, till, 'Esi Admin', PIN.admin);
  await page.locator('#product-search').focus();
  await sweep('sale');

  // Z-report: open a shift with no float, close it with nothing in the drawer.
  page.once('dialog', (dialog) => void dialog.accept('0.00'));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
  await tab(page, 'Cash-up & Z-reports').click();
  await sweep('cash-up page');
  await tab(page, 'Sell').click();
  await page.click('#close-shift');
  await expect(page.locator('#cashup-dialog')).toBeVisible();
  await sweep('cash-up');
  await page.click('#cashup-submit');
  await expect(page.locator('#zreport-dialog')).toBeVisible();
  await expect(page.locator('#zreport-rows')).toContainText('Expected cash');
  await sweep('z-report');
  await page.click('#zreport-close');

  // Receipt: a cash sale with change, in the next shift.
  openTill(till);
  await addToCart(page, 'Sachet Water 500ml', 2);
  await page.locator('#payment-lines .pay-tendered').first().fill('5.00');
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await sweep('receipt');
  await page.click('#receipt-close');

  // Find sale: search, then open the sale with its refund rows.
  await tab(page, 'Find sale & refunds').click();
  await page.fill('#sale-search', receipt.slice(-4));
  await page.click('#sale-search-form button[type=submit]');
  await sweep('find sale results');
  await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  await sweep('find sale detail');
  await page.click('#sale-close');

  await tab(page, 'Unconfirmed MoMo').click();
  await expect(page.locator('#momo-dialog')).toBeVisible();
  await sweep('momo');
  await page.click('#momo-close');

  await tab(page, 'Reports').click();
  await page.click('#report-run');
  // The report fills in after the request answers: sweep the rows, not an empty table.
  await expect(page.locator('#report-rows tr')).not.toHaveCount(0);
  await sweep('reports');
  await page.click('#report-close');

  await tab(page, 'Hire purchase').click();
  await expect(page.locator('.till-page .till-notice')).toBeVisible();
  await sweep('hire purchase');
  await tab(page, 'Products').click();
  await sweep('manage');
  expect(blues).toEqual([]);
});

test('40. with the new look off there is no side menu, and the menu and motion files are not asked for', async ({ page, till }) => {
  const requests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith('/brand/') || path.startsWith('/vendor/')) requests.push(path);
  });
  await page.addInitScript(() => localStorage.setItem('till-ui', 'old'));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator('nav.till-menu')).toHaveCount(0);
  await expect(page.locator('#find-sale')).toBeVisible();
  expect(requests).toEqual([]);
  await page.goto(`${till.base}/?ui=new`);
});
