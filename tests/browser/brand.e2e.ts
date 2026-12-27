import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { addToCart, brandPack, expect, login, PIN, setPayment, test } from './fixture.ts';

test.use({ shiftOpen: true });

/**
 * The shop's brand in the new look: a banner with the logo slot and shop name on
 * every screen of the till, the cashier at its right, and a logo that never
 * stretches. With the new look off, none of it exists and no brand file is asked for.
 */

const newLook = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
  });

/** A 3:1 test logo (300x100 PNG), so a stretched image is easy to measure. */
const WIDE_LOGO = readFileSync('tests/browser/fixtures/wide-logo.png');

test('30. the new look shows the active brand: its name on the login panel, its logo in the banner, the cashier at the right', async ({ page, till }) => {
  await newLook(page);
  await page.goto(till.base);
  const bar = page.locator('.brand-bar');
  await expect(bar).toHaveCount(1);
  await expect(page.locator('.brand-login .brand-shop-name')).toHaveText(brandPack().businessName);

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(bar).toBeVisible();
  // The pack's own logo, loaded (not the placeholder), at its own shape; a pack
  // with no logo (the neutral default) shows the "Your logo" placeholder instead.
  if (brandPack().logos?.full) {
    const logo = bar.locator('img.brand-logo');
    await expect(logo).toBeVisible();
    await expect.poll(() => logo.evaluate((img: any) => img.complete && img.naturalWidth > 0)).toBe(true);
  } else {
    await expect(bar.locator('.brand-logo-placeholder')).toHaveText('Your logo');
  }
  // The cashier shows as initials at the banner's right, and by name at the foot of the menu.
  const barBox = (await bar.boundingBox())!;
  const avatar = bar.locator('.brand-avatar');
  await expect(avatar).toHaveText('AC');
  const avatarBox = (await avatar.boundingBox())!;
  expect(avatarBox.x).toBeGreaterThan(barBox.x + barBox.width / 2);
  await expect(page.locator('.till-menu-who #cashier-name')).toHaveText('Ama Cashier');
});

test('31. a logo file keeps its shape inside the banner and never overflows it', async ({ page, till }) => {
  await newLook(page);
  // Point the page at a 3:1 test logo, whatever the active pack's logo is.
  await page.route('**/brand/brand.json', async (route) => {
    const body = JSON.parse((await (await route.fetch()).text()) || '{}');
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ...body, logoFull: '/brand-pack/wide-logo.png' }) });
  });
  await page.route('**/brand-pack/wide-logo.png', (route) => route.fulfill({ status: 200, contentType: 'image/png', body: WIDE_LOGO }));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const logo = page.locator('.brand-bar img.brand-logo');
  await expect(logo).toBeVisible();
  await expect(page.locator('.brand-bar .brand-logo-placeholder')).toHaveCount(0);
  const box = (await logo.boundingBox())!;
  expect(Math.abs(box.width / box.height - 3)).toBeLessThan(0.05);
  const barBox = (await page.locator('.brand-bar').boundingBox())!;
  expect(box.height).toBeLessThan(barBox.height);
});

test('32. with the new look off there is no banner and no brand file is asked for', async ({ page, till }) => {
  const brandRequests: string[] = [];
  page.on('request', (request) => {
    if (new URL(request.url()).pathname.startsWith('/brand/')) brandRequests.push(request.url());
  });
  await page.addInitScript(() => localStorage.setItem('till-ui', 'old'));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator('.brand-bar')).toHaveCount(0);
  await expect(page.locator('.brand-login')).toHaveCount(0);
  expect(brandRequests).toEqual([]);
  // Leave the browser on the new look again, as the TILL_UI=new run expects at the end.
  await page.goto(`${till.base}/?ui=new`);
});

for (const size of [
  { width: 1366, height: 768 },
  { width: 1920, height: 1080 },
]) {
  test(`33. at ${size.width}x${size.height} the Sell button stays on screen with a full cart and a payment`, async ({ page, till }) => {
    await newLook(page);
    await page.setViewportSize(size);
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, 'Sachet Water 500ml', 2);
    await addToCart(page, 'Key Soap Bar');
    await setPayment(page, 0, 'cash', '20.00');
    await expect(page.locator('#cart-total')).not.toBeEmpty();
    const sell = (await page.locator('#checkout').boundingBox())!;
    expect(sell.y + sell.height).toBeLessThanOrEqual(size.height);
  });
}
