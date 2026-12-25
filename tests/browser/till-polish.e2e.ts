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

test('28. the scan box has focus after login, after the receipt closes, after a cart void and after a click-add, never while a dialog is open', async ({ page, till }) => {
  const water = till.db.prepare("SELECT product_id FROM products WHERE sku = 'WATER-500'").get() as { product_id: string };
  till.db.prepare('INSERT INTO product_details (product_id, barcode, serial_tracked) VALUES (?, ?, 0)').run(water.product_id, '6001234500017');
  const search = page.locator('#product-search');
  const line = page.locator('#cart-lines li', { hasText: 'Sachet Water 500ml' });
  // A scanner types fast and presses Enter, with no click first.
  const scan = async () => {
    await page.keyboard.type('6001234500017', { delay: 5 });
    await page.keyboard.press('Enter');
  };

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(search).toBeFocused();
  // Opening the shift (a button click) hands the focus back to the box too.
  await openShift(page, '20.00');
  await expect(search).toBeFocused();
  await scan();
  await expect(line.locator('.qty')).toHaveText('1');

  // After a click-add the next scan still lands in the box.
  await addToCart(page, 'Sachet Water 500ml');
  await expect(search).toBeFocused();
  await scan();
  await expect(line.locator('.qty')).toHaveText('3');

  // After the receipt closes.
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  await page.click('#receipt-close');
  await expect(search).toBeFocused();
  await scan();
  await expect(line.locator('.qty')).toHaveText('1');

  // After a cart void.
  page.once('dialog', (dialog) => void dialog.accept());
  await page.click('#void-cart');
  await expect(line).toHaveCount(0);
  await expect(search).toBeFocused();

  // Never while a dialog is open: with the cash-up open, an add (which would
  // normally refocus) leaves focus where the cashier is typing.
  await page.click('#close-shift');
  await expect(page.locator('#cashup-dialog')).toBeVisible();
  const field = page.locator('#cashup-dialog input:visible').first();
  await field.focus();
  await page.locator('#catalog .product').first().dispatchEvent('click');
  await expect(field).toBeFocused();
  await expect(search).not.toBeFocused();
});

test('a name picked while the staff list is still loading stays picked', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  let letGo = () => {};
  const held = new Promise<void>((done) => { letGo = done; });
  await page.route('**/api/users', async (route) => { await held; await route.fallback(); });
  await page.click('#logout');
  await selectByText(page, '#login-user', 'Kofi Manager');
  await page.fill('#login-pin', PIN.manager);
  // The list from before is still there. Marking it shows when the new one has come.
  await page.locator('#login-user option').first().evaluate((option) => { option.setAttribute('data-before', ''); });
  letGo();
  await expect(page.locator('#login-user option[data-before]')).toHaveCount(0);
  await page.click('#login-form button[type=submit]');
  await expect(page.locator('#cashier-name')).toHaveText('Kofi Manager');
});
