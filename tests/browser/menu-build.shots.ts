import { addToCart, expect, login, PIN, test } from './fixture.ts';

/**
 * Screenshots of the side menu and shop brand (new look on), at the till's two
 * screen sizes:
 *   npx playwright test --config playwright.screenshots.config.ts tests/browser/menu-build.shots.ts
 * Saved to artifacts/menu-build/ (images are not committed). Fake data only.
 * The logo is whatever brand/brand.json names, as the till shows it.
 */

for (const size of [
  { w: 1366, h: 768 },
  { w: 1920, h: 1080 },
]) {
  test(`menu build at ${size.w}x${size.h}`, async ({ page, till }) => {
    await page.setViewportSize({ width: size.w, height: size.h });
    await page.addInitScript(() => {
      localStorage.setItem('till-ui', 'new');
      localStorage.removeItem('till-menu:*');
    });
    const shot = (name: string) => page.screenshot({ path: `artifacts/menu-build/${size.w}x${size.h}-${name}.png`, animations: 'disabled' });
    const tab = (name: string) => page.locator('nav.till-menu').getByRole('button', { name, exact: true });

    await page.goto(till.base);
    await expect(page.locator('#login-user option')).not.toHaveCount(0);
    await shot('01-login');

    await login(page, till, 'Esi Admin', PIN.admin);
    await page.mouse.move(size.w - 2, size.h - 2);
    await shot('02-menu-open');
    await page.click('.brand-menu-button');
    await page.waitForTimeout(400);
    await shot('03-menu-folded');
    await page.click('.brand-menu-button');
    await page.waitForTimeout(400);

    await addToCart(page, 'Sachet Water 500ml', 3);
    await addToCart(page, 'Key Soap Bar');
    await page.locator('#payment-lines .pay-tendered').first().fill('20.00');
    await expect(page.locator('#pay-remaining')).toContainText('Change');
    await page.mouse.move(size.w - 2, size.h - 2);
    await shot('04-sale-cart');

    await page.locator('nav.till-menu').getByRole('button', { name: 'Show 2 more' }).first().click();
    await tab('Hire purchase').click();
    await shot('05-hire-purchase');
    await tab('Cash-up & Z-reports').click();
    await shot('06-cash-up');
    await tab('Settings').click();
    await shot('07-settings');
    await tab('Sell').click();

    await tab('Find sale & refunds').click();
    await shot('08-find-sale');
    await page.click('#sale-close');
    await tab('Reports').click();
    await page.click('#report-run');
    await shot('09-reports');
    await page.click('#report-close');
    await tab('Products').click();
    await shot('10-manage-products');
    await page.click('#manage-close');

    await page.click('#logout');
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await page.mouse.move(size.w - 2, size.h - 2);
    await shot('11-cashier-menu');
  });
}
