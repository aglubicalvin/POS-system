import { createUser } from '../../src/domain/users.ts';
import { startTillUi } from '../../src/ui/server.ts';
import { addToCart, count, expect, login, PIN, selectByText, test } from './fixture.ts';

test.use({ shiftOpen: true });

/**
 * The shop's other tills open the till server by its network address, over plain
 * http. Browsers hold back some functions there that do work on the server PC
 * itself (http://127.0.0.1), so these sales are made the way those tills make them.
 */
const NETWORK_HOST = 'till.test';
test.use({ launchOptions: { args: [`--host-resolver-rules=MAP ${NETWORK_HOST} 127.0.0.1`] } });

test('a till on another PC, opened over plain http, pairs and makes sales', async ({ page, till }) => {
  // Shop-wide staff, made the way the till setup makes them (not tied to one till).
  const admin = createUser(till.db, { fullName: 'Efua Owner', role: 'admin', pin: '4444' });
  createUser(till.db, { fullName: 'Yaw Cashier', role: 'cashier', pin: '5555' });
  // Nothing is trusted for being local, as for any PC on the shop network.
  const server = await startTillUi(till.db, { port: 0, loopbackAddresses: [] });
  try {
    await page.goto(`http://${NETWORK_HOST}:${server.port}`);
    expect(await page.evaluate('isSecureContext')).toBe(false);
    await page.fill('#pair-name', 'TILL-2');
    await page.selectOption('#pair-admin', admin.user_id);
    await page.fill('#pair-pin', '4444');
    await page.click('#pair-form button[type=submit]');
    await expect(page.locator('#login-view')).toBeVisible();
    await selectByText(page, '#login-user', 'Yaw Cashier');
    await page.fill('#login-pin', '5555');
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#till-view')).toBeVisible();
    // Each till has a shift of its own.
    page.once('dialog', (dialog) => void dialog.accept('0.00'));
    await page.click('#open-shift');
    await expect(page.locator('#close-shift')).toBeVisible();

    const sales = () =>
      count(till.db, "SELECT COUNT(*) AS n FROM sales s JOIN devices d ON d.device_id = s.device_id WHERE d.name = 'TILL-2' AND s.kind = 'sale'");
    await addToCart(page, 'Sachet Water', 2);
    await page.click('#checkout');
    await expect(page.locator('#receipt')).toBeVisible();
    await expect(page.locator('#receipt-totals')).toContainText('Total GHS 3.00');
    expect(sales()).toBe(1);

    // The next customer buys exactly the same: that is a second sale, not a repeat of the first.
    const first = await page.locator('#receipt-number').textContent();
    await page.click('#receipt-close');
    await addToCart(page, 'Sachet Water', 2);
    await page.click('#checkout');
    await expect(page.locator('#receipt-number')).not.toHaveText(first!);
    expect(sales()).toBe(2);
  } finally {
    server.server.closeAllConnections();
    await server.close();
  }
});

test('if the page cannot prepare a sale, the cashier sees a message and can press Sell again', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Sachet Water');
  await page.evaluate("crypto.randomUUID = crypto.getRandomValues = () => { throw new Error('no random numbers'); }");
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toContainText('no random numbers');
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(0);

  await page.evaluate('delete crypto.randomUUID; delete crypto.getRandomValues;');
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();
  await expect(page.locator('#checkout-error')).toBeEmpty();
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(1);
});
