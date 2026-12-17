import { addToCart, count, expect, login, PIN, selectByText, setPayment, test } from './fixture.ts';

/**
 * Till polish: refunds split across the ways the customer paid, and the scan
 * box keeping focus. All data is fake.
 */

async function openShift(page: import('@playwright/test').Page, float = '0.00') {
  page.once('dialog', (dialog) => void dialog.accept(float));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
}

test('27. voiding a sale paid cash + card gives each part back its own way', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openShift(page, '20.00');
  await addToCart(page, 'Sachet Water 500ml', 2);
  await setPayment(page, 0, 'cash', '1.00');
  await page.click('#add-payment');
  await setPayment(page, 1, 'card', '2.00', 'AUTH-E2E-27');
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await page.click('#receipt-close');

  await page.click('#find-sale');
  await page.fill('#sale-search', receipt.slice(-4));
  await page.click('#sale-search-form button[type=submit]');
  await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
  await page.click('#sale-void');

  // One row per way the sale was paid, filled with what each can take.
  const rows = page.locator('#refund-payouts .refund-payout');
  await expect(rows).toHaveCount(2);
  await expect(rows.nth(0).locator('.payout-amount')).toHaveValue('1.00');
  await expect(rows.nth(1).locator('.payout-amount')).toHaveValue('2.00');
  await expect(rows.nth(0).locator('.payout-ref')).toHaveCount(0);
  await rows.nth(1).locator('.payout-ref').fill('RF-E2E-27');
  await selectByText(page, '#refund-manager', 'Kofi Manager');
  await page.fill('#refund-pin', PIN.manager);
  await page.fill('#refund-reason', 'wrong customer');
  await page.click('#refund-submit');
  await expect(page.locator('#sale-message')).toContainText('give back GHS 3.00 (GHS 1.00 Cash from the drawer, GHS 2.00 Back to the card)');
  expect(count(till.db, "SELECT COUNT(*) AS n FROM payments WHERE provider_ref = 'RF-E2E-27' AND amount = 200 AND status = 'confirmed'")).toBe(1);
});
