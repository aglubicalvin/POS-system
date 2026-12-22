import type { Page } from '@playwright/test';
import { addToCart, expect, login, PIN, setPayment, test } from './fixture.ts';

/**
 * The shop's brand in the new look: a banner with the logo slot and shop name on
 * every screen of the till, the cashier at its right, and a logo that never
 * stretches. With the new look off, none of it exists and no brand file is asked for.
 */

const newLook = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
  });

/** A 3:1 test logo, so a stretched image is easy to measure. */
const WIDE_LOGO = '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="100" viewBox="0 0 300 100"><rect width="300" height="100" fill="#c8102e"/></svg>';

test('30. the new look shows the brand banner on login and the till, with the placeholder logo when no logo file is set', async ({ page, till }) => {
  await newLook(page);
  await page.goto(till.base);
  const bar = page.locator('.brand-bar');
  await expect(bar).toHaveCount(1);
  await expect(page.locator('.brand-login .brand-logo-placeholder')).toHaveText('Your logo');
  await expect(page.locator('.brand-login .brand-shop-name')).toHaveText('Business Store');

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(bar).toBeVisible();
  await expect(bar.locator('.brand-logo-placeholder')).toHaveText('Your logo');
  await expect(bar.locator('.brand-shop-name')).toHaveText('Business Store');
  // The cashier's name sits at the banner's right, inside its height.
  const barBox = (await bar.boundingBox())!;
  const nameBox = (await page.locator('#cashier-name').boundingBox())!;
  expect(nameBox.x).toBeGreaterThan(barBox.x + barBox.width / 2);
  expect(nameBox.y).toBeGreaterThanOrEqual(barBox.y);
  expect(nameBox.y + nameBox.height).toBeLessThanOrEqual(barBox.y + barBox.height);
});

test('31. a logo file keeps its shape inside the banner and never overflows it', async ({ page, till }) => {
  await newLook(page);
  // brand.json ships with no logo (the placeholder); point it at a test file here.
  await page.route('**/brand/brand.json', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ shopName: 'Business Store', logo: 'brand/logo.svg' }) }),
  );
  await page.route('**/brand/logo.svg', (route) => route.fulfill({ status: 200, contentType: 'image/svg+xml', body: WIDE_LOGO }));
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
