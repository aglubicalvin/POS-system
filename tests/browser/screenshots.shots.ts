import { addToCart, expect, login, openForm, PIN, selectByText, test } from './fixture.ts';

const shot = (name: string) => `docs/screenshots/${name}.png`;

async function openShift(page: import('@playwright/test').Page, float: string) {
  page.once('dialog', (dialog) => void dialog.accept(float));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
}

test('screenshots of launch run B', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openShift(page, '20.00');

  // Cart line layout and cash given / change.
  await addToCart(page, 'Sachet Water 500ml', 2);
  await addToCart(page, 'Key Soap Bar');
  await page.locator('#payment-lines .pay-tendered').first().fill('20.00');
  await expect(page.locator('#pay-remaining')).toContainText('Change');
  await page.screenshot({ path: shot('cart') });

  // Printer off: the sale stands, Retry is offered.
  const port = till.printer.port;
  await till.printer.stop();
  await page.click('#checkout');
  await expect(page.locator('#receipt-print-status')).toContainText('Receipt NOT printed');
  await page.screenshot({ path: shot('receipt-print-failed') });
  await till.printer.start(port);
  await page.click('#receipt-print-retry');
  await expect(page.locator('#receipt-print-status')).toHaveText('Receipt printed.');
  // The dialog opens before the number is filled in: wait for it.
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await page.click('#receipt-close');

  // Find the sale, choose one item to refund.
  await page.click('#find-sale');
  await page.fill('#sale-search', receipt.slice(-4));
  await page.click('#sale-search-form button[type=submit]');
  await page.locator('#sale-results .sale-pick', { hasText: receipt }).click();
  await page.locator('#sale-items .refund-qty').first().fill('1');
  await page.click('#sale-refund');
  await selectByText(page, '#refund-manager', 'Kofi Manager');
  await page.fill('#refund-reason', 'leaking sachet');
  await page.locator('#sale-dialog').screenshot({ path: shot('refund') });
  await page.fill('#refund-pin', PIN.manager);
  await page.click('#refund-submit');
  await expect(page.locator('#sale-print-status')).toHaveText('Receipt printed.');
  await page.click('#sale-close');

  // Cash-up by note and coin, short by more than the limit.
  await page.click('#close-shift');
  await page.getByLabel('How many GHS 10 note').fill('2');
  await page.getByLabel('How many GHS 1 (note or coin)').fill('1');
  await page.click('#cashup-submit');
  await expect(page.locator('#cashup-approval')).toBeVisible();
  await selectByText(page, '#cashup-manager', 'Kofi Manager');
  await page.fill('#cashup-reason', 'recounted twice');
  await page.locator('#cashup-dialog').screenshot({ path: shot('cash-up') });
  await page.fill('#cashup-pin', PIN.manager);
  await page.click('#cashup-submit');
  await expect(page.locator('#zreport-dialog')).toBeVisible();
  await page.click('#zreport-print');
  await expect(page.locator('#zreport-print-status')).toHaveText('Z-report printed.');
  await page.locator('#zreport-dialog').screenshot({ path: shot('z-report') });
  await page.click('#zreport-close');

  // Import preview with problems, then a clean one.
  await page.click('#logout');
  await login(page, till, 'Esi Admin', PIN.admin);
  await openForm(page, 'import-section');
  await page.setInputFiles('#import-file', {
    name: 'products.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from(
      'sku,barcode,name,price,vat,serial_tracked\nLAMP-1,,Table lamp,85.00,15,no\nFAN-1,6.92346E+12,Desk fan,12.505,15,no\nWATER-500,,Water again,1.50,0,no\nTV-1,,TV 24 inch,1500,15,maybe\n',
    ),
  });
  await page.click('#import-preview');
  await expect(page.locator('#import-summary')).toContainText('have problems');
  await page.locator('#import-section').screenshot({ path: shot('import-errors') });
  await page.setInputFiles('#import-file', 'docs/import/products-example.csv');
  await page.click('#import-preview');
  await expect(page.locator('#import-summary')).toContainText('look good');
  await page.locator('#import-section').screenshot({ path: shot('import-preview') });
});
