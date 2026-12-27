import type { Page } from '@playwright/test';
import { addToCart, expect, login, openForm, PIN, selectByText, setPayment, test } from './fixture.ts';

/**
 * Review screenshots of the redesign, in the look the run uses:
 *   npx playwright test --config playwright.screenshots.config.ts tests/browser/redesign.shots.ts
 *   TILL_UI=old npx playwright test --config playwright.screenshots.config.ts tests/browser/redesign.shots.ts
 * Fake data only. Saved to artifacts/redesign-shots/{old,new}/ (untracked).
 */
const look = process.env.TILL_UI === 'old' ? 'old' : 'new';
const shot = (page: Page, name: string) => page.screenshot({ path: `artifacts/redesign-shots/${look}/${name}.png`, fullPage: true, animations: 'disabled' });

async function openShift(page: Page, float: string) {
  page.once('dialog', (dialog) => void dialog.accept(float));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
}

test('sale screen', async ({ page, till }) => {
  const { createProduct } = await import('../../src/domain/products.ts');
  createProduct(till.db, { deviceId: till.deviceId, sku: 'FAN-16', name: 'Standing fan 16 inch', unitPrice: 45_000 }); // none in stock

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator('#catalog .product')).toHaveCount(4);
  await shot(page, 'sale-01-empty');

  // Lines, a discount, cash given and change.
  await addToCart(page, 'Sachet Water 500ml', 3);
  await addToCart(page, 'Key Soap Bar');
  page.once('dialog', (dialog) => void dialog.accept('0.50'));
  await page.locator('#cart-lines li', { hasText: 'Sachet Water' }).locator('button[data-cart=discount]').click();
  await expect(page.locator('#cart-lines .notes')).toContainText('discount');
  await expect(page.locator('#cart-total')).toContainText('Total');
  await page.locator('#payment-lines .pay-tendered').first().fill('20.00');
  await expect(page.locator('#pay-remaining')).toContainText('Change');
  await shot(page, 'sale-02-cart-cash-change');

  // Split payment: cash and MoMo (unconfirmed until checked).
  await page.click('#add-payment');
  await setPayment(page, 0, 'cash', '5.00');
  await setPayment(page, 1, 'momo_mtn', '7.50', 'MTN-0001');
  await page.locator('#payment-lines .pay-tendered').first().fill('');
  await shot(page, 'sale-03-split-momo');

  // Errors: a sale the server refuses (more than in stock), then an unknown barcode.
  await page.locator('#payment-lines .pay-remove').click();
  while ((await page.locator('#cart-lines li').count()) > 0) await page.locator('#cart-lines button[data-cart=del]').first().click();
  await addToCart(page, 'TV 32 inch', 3);
  await setPayment(page, 0, 'cash', '7500.00');
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toContainText(/only 2 in stock/i);
  await page.fill('#product-search', '6001234567890');
  await page.press('#product-search', 'Enter');
  await expect(page.locator('#scan-message')).not.toBeEmpty();
  await shot(page, 'sale-04-errors');

  // A tablet-sized screen.
  await page.setViewportSize({ width: 1024, height: 768 });
  await shot(page, 'sale-05-1024');
});

test('login', async ({ page, till }) => {
  await page.goto(till.base);
  await expect(page.locator('#login-user option')).not.toHaveCount(0);
  await shot(page, 'login-01');
  await selectByText(page, '#login-user', 'Ama Cashier');
  await page.fill('#login-pin', '0000');
  await page.click('#login-form button[type=submit]');
  await expect(page.locator('#login-error')).not.toBeEmpty();
  await shot(page, 'login-02-error');
});

test('receipt, find sale and refund', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openShift(page, '20.00');
  await addToCart(page, 'Sachet Water 500ml', 3);
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  await expect(page.locator('#receipt-print-status')).not.toBeEmpty();
  await shot(page, 'receipt-01');
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await page.click('#receipt-close');

  await page.click('#find-sale');
  await page.fill('#sale-search', receipt.slice(-4));
  await page.click('#sale-search-form button[type=submit]');
  await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  await page.locator('#sale-items .refund-qty').first().fill('1');
  await page.click('#sale-refund');
  await selectByText(page, '#refund-manager', 'Kofi Manager');
  await page.fill('#refund-pin', '0000');
  await page.fill('#refund-reason', 'leaking sachet');
  await page.click('#refund-submit');
  await expect(page.locator('#sale-error')).not.toBeEmpty();
  await shot(page, 'sale-06-refund-form-error');
  await page.fill('#refund-pin', PIN.manager);
  await page.click('#refund-submit');
  await expect(page.locator('#sale-refunds li')).toHaveCount(1);
  await shot(page, 'sale-07-after-refund');
});

test('manager approval', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = ['1.20', 'damaged packaging'];
  page.on('dialog', (dialog) => void dialog.accept(answers.shift() ?? ''));
  await addToCart(page, 'Sachet Water');
  await page.locator('#cart-lines li').first().locator('button[data-cart=price]').click();
  await expect(page.locator('#cart-total')).toContainText('GHS 1.20');
  await setPayment(page, 0, 'cash', '1.20');
  await page.click('#checkout');
  await expect(page.locator('#approval-dialog')).toBeVisible();
  await selectByText(page, '#approval-user', 'Kofi Manager');
  await shot(page, 'approval-01');
});

test('unconfirmed MoMo and sales report', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await addToCart(page, 'Sachet Water');
  const total = ((await page.locator('#cart-total').textContent()) ?? '').match(/GHS ([\d.,]+)/)![1]!;
  await setPayment(page, 0, 'momo_mtn', total, 'MTN-0001');
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  await page.click('#receipt-close');

  await page.click('#momo-pending');
  await expect(page.locator('#momo-rows tr')).toHaveCount(1);
  await shot(page, 'momo-01');
  await page.locator('#momo-rows button.momo-confirm').click();
  await expect(page.locator('#momo-approval-form')).toBeVisible();
  await shot(page, 'momo-02-approval');
  await page.click('#momo-approval-cancel');
  await page.click('#momo-close');

  await page.click('#sales-report');
  await page.click('#report-run');
  await expect(page.locator('#report-rows tr')).not.toHaveCount(0);
  await shot(page, 'report-01');
});

test('cash-up and Z-report', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openShift(page, '50.00');
  await page.click('#close-shift');
  await expect(page.locator('#cashup-dialog')).toBeVisible();
  await page.getByLabel('How many GHS 20 note').fill('2');
  await expect(page.locator('#cashup-total')).toHaveText('GHS 40.00');
  await shot(page, 'cashup-01');
  await page.click('#cashup-submit');
  await expect(page.locator('#cashup-approval')).toBeVisible();
  await shot(page, 'cashup-02-approval');
  await selectByText(page, '#cashup-manager', 'Kofi Manager');
  await page.fill('#cashup-pin', PIN.manager);
  await page.fill('#cashup-reason', 'recounted, GHS 10 short');
  await page.click('#cashup-submit');
  await expect(page.locator('#zreport-rows')).toContainText('Expected cash');
  await shot(page, 'zreport-01');
});

test('manage the shop', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await page.click('#manage');
  await expect(page.locator('#manage-dialog')).toBeVisible();
  await shot(page, 'manage-01');
  await openForm(page, 'import-section');
  await page.setInputFiles('#import-file', 'docs/import/products-example.csv');
  await page.click('#import-preview');
  await expect(page.locator('#import-rows tr')).toHaveCount(10);
  await shot(page, 'manage-02-import-preview');
});

test('refund split by payment method', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openShift(page, '20.00');
  await addToCart(page, 'Sachet Water 500ml', 2);
  await setPayment(page, 0, 'cash', '1.00');
  await page.click('#add-payment');
  await setPayment(page, 1, 'card', '2.00', 'AUTH-SHOT-1');
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await page.click('#receipt-close');
  await page.click('#find-sale');
  await page.fill('#sale-search', receipt.slice(-4));
  await page.click('#sale-search-form button[type=submit]');
  await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
  await page.click('#sale-void');
  const rows = page.locator('#refund-payouts .refund-payout');
  await expect(rows).toHaveCount(2);
  await rows.nth(1).locator('.payout-ref').fill('RF-SHOT-1');
  await expect(page.locator('#refund-payout-total')).toHaveText('Refund GHS 3.00.');
  await shot(page, 'sale-08-refund-split');
  await rows.nth(0).locator('.payout-amount').fill('0.50');
  await expect(page.locator('#refund-payout-total')).toContainText('add up to');
  await shot(page, 'sale-09-refund-split-mismatch');
});
