import { openTill, test as base } from './fixture.ts';
import { openDb } from '../../src/db/db.ts';
import { registerDevice } from '../../src/domain/devices.ts';
import { createUser } from '../../src/domain/users.ts';
import { startTillUi } from '../../src/ui/server.ts';
import { count, expect, login, openForm, PIN, selectByText, test } from './fixture.ts';

/**
 * Launch run A: a shop set up and run from the till itself. All data is fake.
 */

test('17. an admin adds a cashier, a product and its stock in Manage; the cashier sells it', async ({ page, till }) => {
  openTill(till);
  const audited = () => count(till.db, "SELECT COUNT(*) AS n FROM audit_log WHERE action IN ('user.created', 'product.created', 'goods_received.created')");
  const before = audited(); // the fixture's own delivery is already there
  await login(page, till, 'Esi Admin', PIN.admin);
  await openForm(page, 'staff-form');
  await page.fill('#staff-name', 'Yaa Newcashier');
  await page.selectOption('#staff-role', 'cashier');
  await page.fill('#staff-pin', '6150');
  await page.click('#staff-form button[type=submit]');
  await expect(page.locator('#manage-message')).toHaveText('Yaa Newcashier added as cashier.');

  await openForm(page, 'product-form');
  await page.fill('#product-sku', 'MILK-1L');
  await page.fill('#product-name', 'Fresh Milk 1L');
  await page.fill('#product-price', '18.50');
  await page.fill('#product-cost', '14');
  await page.fill('#product-vat', '12.5');
  await page.click('#product-form button[type=submit]');
  await expect(page.locator('#manage-message')).toHaveText(/^Fresh Milk 1L added\. /);

  await openForm(page, 'stock-form');
  await selectByText(page, '#stock-product', 'MILK-1L');
  await page.fill('#stock-qty', '12');
  await page.fill('#stock-cost', '14.00');
  await page.fill('#stock-supplier', 'Fake Dairy Ltd');
  await page.fill('#stock-ref', 'DAIRY-001');
  await page.click('#stock-form button[type=submit]');
  await expect(page.locator('#manage-message')).toHaveText('Received. 12 now in stock.');
  await page.click('#manage-close');
  await page.click('#logout');

  await login(page, till, 'Yaa Newcashier', '6150');
  await expect(page.locator('#manage')).toBeHidden();
  await page.locator('#catalog .product', { hasText: 'Fresh Milk 1L' }).click();
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();
  expect(audited() - before).toBe(3);
});

test('18. a cashier counts the drawer by note and coin; a short drawer needs a manager; the Z-report shows it', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  page.once('dialog', (dialog) => void dialog.accept('50.00'));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
  await page.click('#close-shift');
  await expect(page.locator('#cashup-dialog')).toBeVisible();
  // 40.00 counted against 50.00 expected: GHS 10 short.
  await page.getByLabel('How many GHS 20 note').fill('2');
  await expect(page.locator('#cashup-total')).toHaveText('GHS 40.00');
  await page.click('#cashup-submit');
  await expect(page.locator('#cashup-approval')).toBeVisible();
  await expect(page.locator('#cashup-dialog')).not.toContainText('50.00');
  await selectByText(page, '#cashup-manager', 'Kofi Manager');
  await page.fill('#cashup-pin', PIN.manager);
  await page.fill('#cashup-reason', 'recounted, GHS 10 short');
  await page.click('#cashup-submit');
  await expect(page.locator('#zreport-dialog')).toBeVisible();
  await expect(page.locator('#zreport-rows')).toContainText('Expected cash');
  await expect(page.locator('#zreport-rows')).toContainText('-GHS 10.00');
  await page.click('#zreport-print');
  await expect(page.locator('#zreport-print-status')).toHaveText('Z-report printed.');
  expect(till.printer.text(0)).toContain('Z-REPORT');
  await page.click('#zreport-close');
  await expect(page.locator('#open-shift')).toBeVisible();
  await expect(page.locator('#last-z')).toBeVisible();
  const shift = till.db.prepare("SELECT status, variance, approved_by FROM shifts").get();
  expect(shift).toEqual({ status: 'closed', variance: -1_000, approved_by: till.manager.user_id });
  expect(till.db.prepare('SELECT denominations, note FROM cash_counts').get()).toEqual({
    denominations: '[[2000,2]]',
    note: 'recounted, GHS 10 short',
  });
});

base('19. a till PC on the shop network pairs with an admin PIN, then logs in', async ({ page }) => {
  const db = openDb(':memory:');
  registerDevice(db, { storeId: 'store-e2e', name: 'TILL-1', model: 'server' });
  const admin = createUser(db, { fullName: 'Esi Admin', role: 'admin', pin: PIN.admin });
  createUser(db, { fullName: 'Ama Cashier', role: 'cashier', pin: PIN.cashier });
  // As if this browser were another PC: nothing is trusted for being local.
  const handle = await startTillUi(db, { port: 0, loopbackAddresses: [] });
  try {
    await page.goto(`http://127.0.0.1:${handle.port}`);
    await expect(page.locator('#pair-view')).toBeVisible();
    await expect(page.locator('#login-view')).toBeHidden();
    await page.fill('#pair-name', 'TILL-2');
    await page.selectOption('#pair-admin', admin.user_id);
    await page.fill('#pair-pin', '0000');
    await page.click('#pair-form button[type=submit]');
    await expect(page.locator('#pair-error')).toContainText('admin PIN not accepted');
    await page.fill('#pair-pin', PIN.admin);
    await page.click('#pair-form button[type=submit]');
    await expect(page.locator('#login-view')).toBeVisible();

    await selectByText(page, '#login-user', 'Ama Cashier');
    await page.fill('#login-pin', PIN.cashier);
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#till-view')).toBeVisible();
    expect(db.prepare("SELECT name FROM devices WHERE name = 'TILL-2'").get()).toEqual({ name: 'TILL-2' });

    // A reload keeps the pairing (it lives in this browser), not the login.
    await page.reload();
    await expect(page.locator('#pair-view')).toBeHidden();
  } finally {
    handle.server.closeAllConnections();
    await handle.close();
  }
});
