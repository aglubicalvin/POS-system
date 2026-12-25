import type { Locator, Page } from '@playwright/test';
import { addToCart, count, expect, login, PIN, selectByText, test } from './fixture.ts';

/**
 * The new look gives the cart a box of its own, with Sell always in view, and moves the
 * till's buttons into a banner and a menu. So whatever tells the cashier that something
 * went wrong has to be in view as well, and must not look like good news.
 */
const newLook = (page: Page) => page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
const DANGER = 'rgb(127, 29, 29)';

/** The Manage window, by its tab in the menu (which a phone shows folded at first). */
async function openManage(page: Page): Promise<void> {
  const menuButton = page.locator('.brand-bar .brand-menu-button');
  if ((await menuButton.getAttribute('aria-expanded')) === 'false') await menuButton.click();
  await page.locator('nav.till-menu').getByRole('button', { name: 'Products', exact: true }).click();
  await expect(page.locator('#manage-dialog')).toHaveJSProperty('open', true);
}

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

/** Go from `first` to `last` with the Tab key: no field on the way may lie under a message, a button or the banner that stays in view. */
async function tabThrough(page: Page, first: Locator, last: string, key: 'Tab' | 'Shift+Tab' = 'Tab'): Promise<void> {
  await first.focus();
  for (let steps = 0; steps < 60; steps += 1) {
    const here = page.locator(':focus');
    if (await here.evaluate((el: any, id) => el.id === id, last)) return;
    await expectReadable(here);
    await page.keyboard.press(key);
  }
  throw new Error(`never reached #${last}`);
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
    await tabThrough(page, page.locator('#cart-lines button').first(), 'checkout');
    await tabThrough(page, page.locator('#checkout'), 'product-search', 'Shift+Tab');

    // The longest reason the till gives itself: the server was busy three times.
    await page.route('**/api/checkout', (route) => route.fulfill({ status: 503, json: { error: 'busy', retryable: true } }));
    await page.locator('#checkout').click();
    await expect(why).toContainText('it will not be sold twice');
    await expectReadable(why);
    await tabThrough(page, page.locator('#cart-lines button').first(), 'checkout');
    expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(0);
  });
}

for (const [screen, viewport] of [
  ['a till screen', { width: 1366, height: 768 }],
  ['a phone-sized screen', { width: 360, height: 800 }],
] as const) {
  test(`on ${screen}, the Manage window answers each form in view`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(viewport);
    await login(page, till, 'Esi Admin', PIN.admin);
    await openManage(page);
    const [done, wrong] = [page.locator('#manage-message'), page.locator('#manage-error')];

    await page.fill('#staff-name', 'Yaa New');
    await page.fill('#staff-pin', '6150');
    await page.locator('#staff-form button[type=submit]').click();
    await expect(done).toHaveText('Yaa New added as cashier.');
    await expectReadable(done);

    await page.fill('#product-sku', 'MILK-1L');
    await page.fill('#product-name', 'Fresh Milk 1L');
    await page.fill('#product-price', 'eighteen');
    await page.locator('#product-form button[type=submit]').click();
    await expect(wrong).toHaveText('Enter prices like 12 or 12.50');
    await expectReadable(wrong);
    await expect(done, 'the answer to the form before').toBeEmpty();

    // Unseen, this one invites typing the same delivery in again, and the stock counts twice.
    await selectByText(page, '#stock-product', 'WATER-500');
    await page.fill('#stock-qty', '5');
    await page.fill('#stock-cost', '0.90');
    await page.fill('#stock-supplier', 'Fake Wholesale Ltd');
    await page.fill('#stock-ref', 'GRN-2');
    await page.locator('#stock-form button[type=submit]').click();
    await expect(done).toHaveText('Received. 55 now in stock.');
    await expectReadable(done);

    await page.fill('#cash-limit', '5.00');
    await page.locator('#cash-limit-form button[type=submit]').click();
    await expect(done).toHaveText('Cash-up limit is now GHS 5.00.');
    await expectReadable(done);

    await page.click('#import-preview');
    await expect(wrong).toHaveText('Choose a CSV file first.');
    await expectReadable(wrong);
    await expect(done, 'the answer to the form before').toBeEmpty();
  });

  test(`on ${screen}, a refund says in view why it is refused, and then how much to give back`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(viewport);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    page.once('dialog', (dialog) => void dialog.accept('100.00'));
    await page.click('#open-shift');
    await expect(page.locator('#close-shift')).toBeVisible();
    for (const product of ['Sachet Water 500ml', 'Key Soap Bar', 'TV 32 inch']) await addToCart(page, product);
    await page.click('#checkout');
    await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
    const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
    await page.click('#receipt-close');

    await page.click('#find-sale');
    await page.fill('#sale-search', receipt.slice(-4));
    await page.click('#sale-search-form button[type=submit]');
    await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
    await page.locator('#sale-items .refund-qty').first().fill('1');
    await page.click('#sale-refund');
    await expect(page.locator('#refund-payouts .refund-payout')).toHaveCount(1);
    await selectByText(page, '#refund-manager', 'Kofi Manager');
    await page.fill('#refund-pin', '0000');
    await page.fill('#refund-reason', 'leaking sachet');
    await page.click('#refund-submit');
    await expect(page.locator('#sale-error')).toHaveText('Manager PIN not accepted.');
    await expectReadable(page.locator('#sale-error'));
    await page.fill('#refund-pin', PIN.manager);
    await page.click('#refund-submit');
    await expect(page.locator('#sale-message')).toContainText('give back GHS');
    // The sale's details load again, now with the refund, and make the window longer.
    await expect(page.locator('#sale-refunds li')).toHaveCount(1);
    await expect(page.locator('#sale-print-status')).toHaveText('Receipt printed.');
    await expectReadable(page.locator('#sale-message'));
  });

  test(`on ${screen}, a refused count can be counted again by keyboard, with no field under the message`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(viewport);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    page.once('dialog', (dialog) => void dialog.accept('50.00'));
    await page.click('#open-shift');
    await page.click('#close-shift');
    await page.getByLabel('How many GHS 20 note').fill('2');
    await page.click('#cashup-submit');
    await expect(page.locator('#cashup-error')).toContainText('The count does not match');
    await expectReadable(page.locator('#cashup-error'));
    await tabThrough(page, page.locator('#cashup-rows .cashup-count').first(), 'cashup-submit');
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

for (const [showing, pixels] of [
  ['just all of Sell', 64],
  ['a strip of Sell', 40],
] as const) {
  test(`on a small phone with ${showing} in view, a refused sale shows the reason above it`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize({ width: 360, height: 640 });
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, 'TV 32 inch', 3);
    const sell = page.locator('#checkout');
    // Scroll down until that much of Sell shows, and tap it there: click() would scroll further by itself.
    const top = await sell.evaluate((el: any, wanted) => {
      const view = el.ownerDocument.defaultView;
      const top = () => el.getBoundingClientRect().top;
      let y = 0;
      do view.scrollTo(0, y++);
      while (y < 400 && view.innerHeight - top() < wanted);
      return top();
    }, pixels);
    expect(Math.round(640 - top), 'pixels of Sell in view').toBe(pixels);
    await page.mouse.click(180, top + 12);
    const why = page.locator('#checkout-error');
    await expect(why).toContainText(/only 2 in stock/i);
    await expectReadable(why);
    await expectReadable(sell);
  });
}

test('the amount to give back goes when another sale is opened or searched for', async ({ page, till }) => {
  await newLook(page);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  page.once('dialog', (dialog) => void dialog.accept('100.00'));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
  const receipts: string[] = [];
  for (const product of ['Sachet Water 500ml', 'Key Soap Bar']) {
    await addToCart(page, product, 2);
    await page.click('#checkout');
    await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
    receipts.push((await page.locator('#receipt-number').textContent())!.replace('Receipt ', ''));
    await page.click('#receipt-close');
  }

  await page.click('#find-sale');
  const open = async (receipt: string) => {
    await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
    await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  };
  for (const leave of ['opening another sale', 'searching']) {
    await open(receipts[0]!);
    await page.locator('#sale-items .refund-qty').first().fill('1');
    await page.click('#sale-refund');
    await expect(page.locator('#refund-payouts .refund-payout')).toHaveCount(1);
    await selectByText(page, '#refund-manager', 'Kofi Manager');
    await page.fill('#refund-pin', PIN.manager);
    await page.fill('#refund-reason', 'leaking sachet');
    await page.click('#refund-submit');
    await expect(page.locator('#sale-message')).toContainText('give back GHS');
    if (leave === 'searching') await page.click('#sale-search-form button[type=submit]');
    else await open(receipts[1]!);
    await expect(page.locator('#sale-message'), `after ${leave}`).toBeEmpty();
  }
});

test('on a phone-sized screen, "Pick it from the list" does not cover the list', async ({ page, till }) => {
  await newLook(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await page.locator('#product-search').fill('water');
  await page.locator('#product-search').press('Enter');
  await expect(page.locator('#scan-message')).toContainText('Pick it from the list');
  await expectReadable(page.locator('#scan-message'));
  await expectReadable(page.locator('#catalog .product', { hasText: 'Sachet Water 500ml' }));
});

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
  await openManage(page);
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
