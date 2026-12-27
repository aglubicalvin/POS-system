import { addToCart, count, expect, login, onHand, openForm, openTill, PIN, selectByText, setPayment, test } from './fixture.ts';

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
  openTill(till);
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
  // The dialog opens before the number is filled in: wait for it.
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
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
  await expect(page.locator('#refund-payouts .refund-payout')).toHaveCount(1);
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
  await openForm(page, 'import-section');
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

test('24. a cart line keeps the product name readable and its buttons inside the cart, even for a long name', async ({ page, till }) => {
  const { createProduct } = await import('../../src/domain/products.ts');
  const { recordMovement } = await import('../../src/domain/stock.ts');
  const long = createProduct(till.db, { deviceId: till.deviceId, sku: 'LONG-1', name: 'Rechargeable LED lantern with USB charging cable, 3 modes', unitPrice: 12_500 });
  recordMovement(till.db, { deviceId: till.deviceId, productId: long.product_id, quantityDelta: 3, reasonCode: 'goods_received', userId: till.manager.user_id });
  await page.setViewportSize({ width: 1024, height: 768 });
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Rechargeable LED lantern', 2);
  await addToCart(page, 'Sachet Water 500ml');
  const layout = await page.evaluate(() =>
    [...(globalThis as any).document.querySelectorAll('#cart-lines li')].map((li) => {
      const box = li.getBoundingClientRect();
      const name = li.querySelector('.name')!;
      return {
        overflows: li.scrollWidth > li.clientWidth + 1,
        buttonsInside: [...li.querySelectorAll('button')].every((b) => {
          const r = b.getBoundingClientRect();
          return r.left >= box.left - 1 && r.right <= box.right + 1;
        }),
        nameWidth: name.getBoundingClientRect().width,
        lineWidth: box.width,
        nameClipped: name.scrollWidth > name.clientWidth + 1,
      };
    }),
  );
  for (const line of layout) {
    expect(line.overflows).toBe(false);
    expect(line.buttonsInside).toBe(true);
    expect(line.nameClipped).toBe(false);
    // The name gets the full width of the line, not a sliver beside the buttons.
    expect(line.nameWidth).toBeGreaterThan(line.lineWidth * 0.8);
  }
});

test('25. a busy server: the till retries the sale itself with the same key, then says "busy" and Sell again sells once', async ({ page, till }) => {
  openTill(till);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const keys: string[] = [];
  let busyLeft = 2;
  await page.route('**/api/checkout', async (route) => {
    keys.push(JSON.parse(route.request().postData() ?? '{}').checkoutKey);
    if (busyLeft > 0) {
      busyLeft -= 1;
      return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ code: 'busy', retryable: true, error: 'the till is busy: try again in a moment' }) });
    }
    return route.continue();
  });

  // Two busy answers, then the third try sells: no message, one sale.
  await addToCart(page, 'Sachet Water 500ml');
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'")).toBe(1);
  await page.click('#receipt-close');

  // Busy on every try: after 3 tries the till says so; Sell again keeps the key and sells once.
  keys.length = 0;
  busyLeft = 3;
  await addToCart(page, 'Key Soap Bar');
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toHaveText('The till server is busy and the sale did not go through yet. Press Sell again: it will not be sold twice.');
  expect(keys).toHaveLength(3);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'")).toBe(1);
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  expect(keys).toHaveLength(4);
  expect(new Set(keys).size).toBe(1);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'")).toBe(2);
});

test('26. a barcode scanner (fast keys + Enter) adds the product, +1 if already in the cart; an unknown barcode is explained', async ({ page, till }) => {
  const water = till.db.prepare("SELECT product_id FROM products WHERE sku = 'WATER-500'").get() as { product_id: string };
  till.db.prepare('INSERT INTO product_details (product_id, barcode, serial_tracked) VALUES (?, ?, 0)').run(water.product_id, '6001234500017');
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const scan = async (code: string) => {
    await page.focus('#product-search');
    await page.keyboard.type(code, { delay: 5 });
    await page.keyboard.press('Enter');
  };
  const line = page.locator('#cart-lines li', { hasText: 'Sachet Water 500ml' });

  await scan('6001234500017');
  await expect(line.locator('.qty')).toHaveText('1');
  await expect(page.locator('#product-search')).toHaveValue('');
  await scan('6001234500017');
  await expect(line.locator('.qty')).toHaveText('2');

  await scan('1234567890128');
  await expect(page.locator('#scan-message')).toHaveText('No product has barcode 1234567890128. Check the number, or ask a manager to add the product.');
  await expect(page.locator('#cart-lines li')).toHaveCount(1);

  // A typed SKU and Enter works the same; typing filters the products shown.
  await scan('SOAP-BAR');
  await expect(page.locator('#cart-lines li', { hasText: 'Key Soap Bar' }).locator('.qty')).toHaveText('1');
  await expect(page.locator('#scan-message')).toHaveText('');
  await page.fill('#product-search', 'soap');
  await expect(page.locator('#catalog .product:visible')).toHaveCount(1);
  await page.fill('#product-search', '');
  await expect(page.locator('#catalog .product:visible')).toHaveCount(3);
});
