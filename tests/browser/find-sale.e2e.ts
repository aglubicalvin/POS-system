import { addToCart, expect, login, openTill, PIN, test } from './fixture.ts';

/**
 * Browsers, proxies and logs keep the address of a request. Find sale looks for receipt numbers,
 * but somebody may type a customer's name or telephone there, so none of it goes in an address.
 */
test('what is typed in Find sale is never in the address of a request', async ({ page, till }) => {
  const addresses: string[] = [];
  page.on('request', (request) => addresses.push(decodeURIComponent(request.url().replaceAll('+', ' '))));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  openTill(till);
  await addToCart(page, 'Sachet Water 500ml');
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await page.click('#receipt-close');

  await page.click('#find-sale');
  const found = page.locator('#sale-results');
  await expect(found, 'the latest sales, before anything is typed').toContainText(receipt);
  const before = addresses.length;
  for (const [typed, answer] of [['Akosua Serwaa', 'No sale found.'], ['0244 000 111', 'No sale found.'], [receipt, receipt]] as const) {
    await page.fill('#sale-search', typed);
    await page.click('#sale-search-form button[type=submit]');
    await expect(found).toContainText(answer);
  }
  await found.locator('.sale-pick', { hasText: receipt }).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);

  expect(addresses.length, 'the searches were seen').toBeGreaterThan(before + 3);
  // The port and a sale's own ID are random, and may hold any digits by chance.
  const read = addresses.map((each) => each.replace(/^https?:\/\/[^/]+/, '').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, 'ID'));
  expect(read.filter((each) => ['Akosua', 'Serwaa', '0244', '000 111', receipt].some((typed) => each.includes(typed)))).toEqual([]);
});
