import type { Page } from '@playwright/test';
import { addToCart, brandPack, expect, login, PIN, test } from './fixture.ts';

test.use({ shiftOpen: true });

/**
 * White-label: the till shows whichever company's brand pack is active, with no
 * other company's details anywhere on screen. sample-co is a made-up company with
 * its own name, colour and logos; "nowhere" is a pack that does not exist.
 */
const newLook = (page: Page) =>
  page.addInitScript(() => {
    localStorage.setItem('till-ui', 'new');
    localStorage.setItem('till-menu:*', JSON.stringify({ more: { records: true, admin: true, stock: true } }));
  });

const STAN = brandPack('stan-prestige-plus');
const SAMPLE = brandPack('sample-co');

/** Every word, number and colour of the first company that must not leak into another company's till. */
const STAN_TEXT = [...STAN.businessName.split(' ').filter((w) => w.length >= 4 && w.toLowerCase() !== 'plus'), ...(STAN.phones ?? [])];

async function screenText(page: Page): Promise<string> {
  return page.evaluate(() => (globalThis as any).document.body.innerText as string);
}

test.describe('with the sample-co pack active', () => {
  test.use({ tillBrand: 'sample-co' });

  test('41. login, banner, menu and on-screen receipt show sample-co\'s name, logos and colour, and nothing of the first company', async ({ page, till }) => {
    await newLook(page);
    await page.goto(till.base);
    await expect(page.locator('.brand-login .brand-shop-name')).toHaveText(SAMPLE.businessName);
    const loginMark = page.locator('.brand-login img.brand-logo');
    await expect(loginMark).toBeVisible();
    expect(await loginMark.getAttribute('src')).toBe('/brand-pack/logo-mark.png');
    for (const word of STAN_TEXT) expect(await screenText(page), word).not.toContain(word);

    await login(page, till, 'Esi Admin', PIN.admin);
    const bar = page.locator('.brand-bar');
    const logo = bar.locator('img.brand-logo');
    await expect(logo).toBeVisible();
    expect(await logo.getAttribute('src')).toBe('/brand-pack/logo-full.png');
    await expect.poll(() => logo.evaluate((img: any) => img.complete && img.naturalWidth > 0)).toBe(true);
    // The pack's colour reaches the page only through the brand tokens.
    const brand = await page.evaluate(() => (globalThis as any).getComputedStyle((globalThis as any).document.documentElement).getPropertyValue('--brand').trim());
    expect(brand.toLowerCase()).toBe(SAMPLE.colours.primary!.toLowerCase());
    const sell = await page.locator('nav.till-menu .till-tab.is-current').evaluate((el: any) => (globalThis as any).getComputedStyle(el).backgroundColor);
    expect(sell).toBe(hexToRgb(SAMPLE.colours.primary!));
    // The menu's foot shows the pack's own contact details.
    await expect(page.locator('.till-menu-address')).toContainText(SAMPLE.address!);
    // Folded, the banner shows the square mark instead of the full logo.
    await page.click('.brand-menu-button');
    await expect(bar.locator('img.brand-logo')).toHaveAttribute('src', '/brand-pack/logo-mark.png');
    await page.click('.brand-menu-button');

    await addToCart(page, 'Sachet Water 500ml');
    await page.click('#checkout');
    await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
    await expect(page.locator('#receipt .brand-receipt img.brand-logo')).toBeVisible();
    await expect(page.locator('#receipt .brand-receipt')).toContainText(SAMPLE.businessName);
    for (const word of STAN_TEXT) expect(await screenText(page), word).not.toContain(word);
    // The tab shows the pack's mark as its icon.
    expect(await page.locator('link[rel="icon"]').getAttribute('href')).toBe('/brand-pack/logo-mark.png');
  });
});

test.describe('with a pack that does not exist', () => {
  test.use({ tillBrand: 'nowhere' });

  test('42. the till still starts, on the neutral pack, with the "Your logo" placeholder', async ({ page, till }) => {
    await newLook(page);
    await page.goto(till.base);
    await expect(page.locator('.brand-login .brand-shop-name')).toHaveText(brandPack('default').businessName);
    await expect(page.locator('.brand-login .brand-logo-placeholder')).toHaveText('Your logo');
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await expect(page.locator('.brand-bar .brand-logo-placeholder')).toHaveText('Your logo');
    for (const word of STAN_TEXT) expect(await screenText(page), word).not.toContain(word);
  });
});

test('43. a logo that fails to load turns into the "Your logo" placeholder', async ({ page, till }) => {
  await newLook(page);
  await page.route('**/brand-pack/logo-full.png', (route) => route.fulfill({ status: 404, body: '' }));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator('.brand-bar .brand-logo-placeholder')).toHaveText('Your logo');
  await expect(page.locator('.brand-bar img.brand-logo')).toHaveCount(0);
});

function hexToRgb(hex: string): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgb(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255})`;
}
