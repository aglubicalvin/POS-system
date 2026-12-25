import { addToCart, expect, login, PIN, test } from './fixture.ts';

/**
 * The same till screens for two brand packs, for side-by-side comparison:
 *   npx playwright test --config playwright.screenshots.config.ts tests/browser/brand-packs.shots.ts
 * Saved to artifacts/brand-packs/<pack>/ (images are not committed). Fake data only.
 */
for (const pack of ['stan-prestige-plus', 'sample-co']) {
  test.describe(pack, () => {
    test.use({ tillBrand: pack });

    test(`${pack} at 1366x768`, async ({ page, till }) => {
      await page.setViewportSize({ width: 1366, height: 768 });
      await page.addInitScript(() => {
        localStorage.setItem('till-ui', 'new');
        localStorage.removeItem('till-menu:*');
      });
      const shot = (name: string) => page.screenshot({ path: `artifacts/brand-packs/${pack}/${name}.png`, animations: 'disabled' });
      await page.goto(till.base);
      await expect(page.locator('#login-user option')).not.toHaveCount(0);
      await expect(page.locator('.brand-login .brand-logo, .brand-login .brand-logo-placeholder').first()).toBeVisible();
      await shot('1-login');
      await login(page, till, 'Esi Admin', PIN.admin);
      await page.mouse.move(1364, 766);
      await shot('2-menu-open');
      await addToCart(page, 'Sachet Water 500ml', 3);
      await addToCart(page, 'Key Soap Bar');
      await page.locator('#payment-lines .pay-tendered').first().fill('20.00');
      await expect(page.locator('#pay-remaining')).toContainText('Change');
      await page.mouse.move(1364, 766);
      await shot('3-sale');
      await page.click('.brand-menu-button');
      await page.waitForTimeout(400);
      await page.mouse.move(1364, 766);
      await shot('4-menu-folded');
    });
  });
}
