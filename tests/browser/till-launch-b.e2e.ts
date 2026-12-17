import { addToCart, count, expect, login, onHand, PIN, selectByText, setPayment, test } from './fixture.ts';

/**
 * Launch run B at the till: receipts, refunds and voids. The till's printer
 * is a fake port-9100 printer on this machine. All data is fake.
 */

async function openShift(page: import('@playwright/test').Page, float = '0.00') {
  page.once('dialog', (dialog) => void dialog.accept(float));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
}

test('20. a cash sale shows the change, prints the receipt; with the printer off the sale stands and Retry prints it', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Sachet Water 500ml', 2);
  await setPayment(page, 0, 'cash', '3.00');
  await page.locator('#payment-lines .pay-tendered').first().fill('5.00');
  await expect(page.locator('#pay-remaining')).toContainText('Change: GHS 2.00');
  await page.click('#checkout');
  await expect(page.locator('#receipt-totals')).toContainText('Change GHS 2.00');
  await expect(page.locator('#receipt-print-status')).toHaveText('Receipt printed.');
  expect(till.printer.text(0)).toContain('SALE RECEIPT');
  await page.click('#receipt-close');

  const port = till.printer.port;
  await till.printer.stop();
  await addToCart(page, 'Sachet Water 500ml');
  await page.click('#checkout');
  await expect(page.locator('#receipt-print-status')).toContainText('Receipt NOT printed');
  await expect(page.locator('#receipt-print-status')).toContainText('The sale is saved.');
  expect(count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'")).toBe(2);
  await till.printer.start(port);
  await page.click('#receipt-print-retry');
  await expect(page.locator('#receipt-print-status')).toHaveText('Receipt printed.');
  expect(till.printer.jobs).toHaveLength(2);
  expect(till.printer.text(1)).not.toContain('COPY');
});

test('21. find a sale, reprint it as COPY, refund one item with a manager PIN, then void the rest', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openShift(page, '20.00');
  await addToCart(page, 'Sachet Water 500ml', 3);
  await page.click('#checkout');
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await page.click('#receipt-close');
  const stock = onHand(till, 'WATER-500');

  await page.click('#find-sale');
  await page.fill('#sale-search', receipt.slice(-4));
  await page.click('#sale-search-form button[type=submit]');
  await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  await page.click('#sale-reprint');
  await expect(page.locator('#sale-print-status')).toHaveText('Printed (marked COPY).');
  expect(till.printer.text(1)).toContain('*** COPY ***');

  await page.locator('#sale-items .refund-qty').first().fill('1');
  await page.click('#sale-refund');
  await expect(page.locator('#refund-method option')).toHaveCount(1);
  await selectByText(page, '#refund-manager', 'Kofi Manager');
  await page.fill('#refund-pin', '0000');
  await page.fill('#refund-reason', 'leaking sachet');
  await page.click('#refund-submit');
  await expect(page.locator('#sale-error')).toHaveText('Manager PIN not accepted.');
  await page.fill('#refund-pin', PIN.manager);
  await page.click('#refund-submit');
  await expect(page.locator('#sale-message')).toContainText('give back GHS 1.50 (Cash from the drawer)');
  await expect(page.locator('#sale-print-status')).toHaveText('Receipt printed.');
  expect(till.printer.text(2)).toContain('REFUND RECEIPT');
  expect(onHand(till, 'WATER-500')).toBe(stock + 1);

  await page.click('#sale-void');
  await selectByText(page, '#refund-manager', 'Kofi Manager');
  await page.fill('#refund-pin', PIN.manager);
  await page.fill('#refund-reason', 'customer changed their mind');
  await page.click('#refund-submit');
  await expect(page.locator('#sale-message')).toContainText('give back GHS 3.00');
  await expect(page.locator('#sale-void')).toBeHidden();
  expect(onHand(till, 'WATER-500')).toBe(stock + 3);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'refund'")).toBe(2);
});

test('22. voiding a cart that was never sold needs no PIN and is logged', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Key Soap Bar', 2);
  page.once('dialog', (dialog) => void dialog.accept());
  await page.click('#void-cart');
  await expect(page.locator('#cart-empty')).toBeVisible();
  expect(count(till.db, "SELECT COUNT(*) AS n FROM sales")).toBe(0);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM audit_log WHERE action = 'cart.voided'")).toBe(1);
});

test('23. an admin previews the example products file, imports it, then the opening stock; a second import is refused', async ({ page, till }) => {
  await login(page, till, 'Esi Admin', PIN.admin);
  await page.click('#manage');
  await page.setInputFiles('#import-file', 'docs/import/products-example.csv');
  await page.click('#import-preview');
  await expect(page.locator('#import-summary')).toHaveText('10 row(s) look good. Press Import to save them.');
  await expect(page.locator('#import-rows tr')).toHaveCount(10);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM products WHERE sku = 'TV-LED-32'")).toBe(0);
  await page.click('#import-run');
  await expect(page.locator('#import-summary')).toHaveText('Imported 10 row(s) from products-example.csv.');

  await page.selectOption('#import-kind', 'opening-stock');
  await page.setInputFiles('#import-file', 'docs/import/opening-stock-example.csv');
  await page.click('#import-preview');
  await page.click('#import-run');
  await expect(page.locator('#import-summary')).toHaveText('Imported 10 row(s) from opening-stock-example.csv.');
  await page.click('#import-preview');
  await expect(page.locator('#manage-error')).toContainText('this file was already imported');
  await expect(page.locator('#import-run')).toBeDisabled();
  await page.click('#manage-close');
  await expect(page.locator('#catalog .product', { hasText: 'Standing fan 16 inch' })).toContainText('5 in stock');
});
