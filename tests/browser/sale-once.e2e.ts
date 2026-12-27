import type { Page } from '@playwright/test';
import { addToCart, api, apiToken, count, expect, login, PIN, setPayment, test, type Till } from './fixture.ts';

/**
 * A sale whose answer gets lost is recorded once, and the next customer's sale is never taken for it.
 * The till asks the till server what became of it, before it sends any other sale.
 */
const SOAP = 'Key Soap Bar';
const NOT_KNOWN = "The till server does not answer, so it isn't known whether the last sale was saved. When it answers, press Sell again: the till looks first, so nothing is sold twice.";
const sales = (till: Till) => count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'");
const error = (page: Page) => page.locator('#checkout-error');
const asked = (page: Page) => page.locator('#open-sale');
const receipt = (page: Page) => page.locator('#receipt');

type Lost = 'saved' | 'saved, broken off' | 'never arrived';
/** The next sale gets no answer. */
async function loseAnswer(page: Page, how: Lost): Promise<void> {
  await page.route('**/api/checkout', async (route) => {
    if (how === 'never arrived') return route.abort('connectionreset');
    const answer = await route.fetch();
    if (how === 'saved') return route.abort('connectionreset');
    return route.fulfill({ status: 201, contentType: 'application/json', body: (await answer.text()).slice(0, 20) });
  }, { times: 1 });
}
/** The till server can't be asked either, until the function that comes back is called. */
async function silence(page: Page): Promise<() => Promise<void>> {
  await page.route('**/api/checkout/settle', (route) => route.abort('connectionrefused'));
  return () => page.unroute('**/api/checkout/settle');
}
async function soapWithoutAnswer(page: Page, how: Lost): Promise<() => Promise<void>> {
  const answers = await silence(page);
  await addToCart(page, SOAP);
  await loseAnswer(page, how);
  await page.click('#checkout');
  await expect(error(page)).toHaveText(NOT_KNOWN);
  return answers;
}
async function sellSoap(page: Page): Promise<void> {
  await addToCart(page, SOAP);
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  await page.click('#receipt-close');
}

for (const how of ['saved', 'saved, broken off'] as const) {
  test(`${how}: the till finds the sale by itself and shows its receipt`, async ({ page, till }) => {
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, SOAP);
    await loseAnswer(page, how);
    await page.click('#checkout');
    await expect(receipt(page)).toBeVisible();
    await page.click('#receipt-close');
    await expect(page.locator('#cart-empty')).toBeVisible();
    expect(sales(till)).toBe(1);
    await sellSoap(page); // the next customer buys the same
    expect(sales(till)).toBe(2);
  });
}

test('never arrived: the till says that it is not saved, and Sell again sells it once', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await loseAnswer(page, 'never arrived');
  await page.click('#checkout');
  await expect(error(page)).toHaveText('The sale was not saved. Press Sell again.');
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(1);
});

test('not known, nothing changed: Sell again shows the receipt of the saved sale', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.click('#checkout');
  await expect(error(page)).toHaveText(NOT_KNOWN);
  await answers();
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(1);
});

test('not known, then the payment is changed: the till asks, and the sale is recorded once', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.fill('.pay-tendered', '20');
  await answers();
  await page.click('#checkout');
  await expect(asked(page)).toContainText('The last sale was saved');
  await expect(asked(page)).toContainText('1 × Key Soap Bar');
  await expect(asked(page)).toContainText('Ama Cashier');
  await expect(asked(page)).toContainText('another payment: show its receipt, have it voided under Find sale, and sell it again.');
  // Esc is no answer: it is asked again.
  await page.keyboard.press('Escape');
  await page.click('#checkout');
  await page.click('#open-sale-same');
  await expect(receipt(page)).toBeVisible();
  await page.click('#receipt-close');
  await expect(page.locator('#cart-empty')).toBeVisible();
  expect(sales(till)).toBe(1);
});

for (const how of ['saved', 'never arrived'] as const) {
  test(`${how}, not known, and the next customer buys the same: that is another sale`, async ({ page, till }) => {
    await login(page, till, 'Ama Cashier', PIN.cashier);
    const answers = await soapWithoutAnswer(page, how);
    await page.click('[data-cart="del"]');
    await answers();
    await addToCart(page, SOAP);
    await page.click('#checkout');
    await expect(asked(page)).toContainText(how === 'saved' ? 'The last sale was saved' : 'The last sale was not saved');
    const before = sales(till);
    await page.click(how === 'saved' ? '#open-sale-keep' : '#open-sale-close');
    await expect(page.locator('#cart-lines li')).toHaveCount(1);
    await page.click('#checkout');
    await expect(receipt(page)).toBeVisible();
    expect(sales(till)).toBe(before + 1);
  });
}

test('F5: the till says that the last sale was saved, and the next one is another sale', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await answers();
  await page.reload();
  await expect(asked(page)).toContainText('The last sale was saved');
  await page.click('#open-sale-same');
  await expect(receipt(page)).toBeVisible();
  await page.click('#receipt-close');
  expect(sales(till)).toBe(1);
  await page.reload();
  await expect(page.locator('#till-view')).toBeVisible();
  await sellSoap(page);
  expect(sales(till)).toBe(2);
});

test('F5 while a sale is on its way: a sale that never arrived is told, and is not saved later', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await page.route('**/api/checkout', () => undefined, { times: 1 }); // it hangs
  await page.click('#checkout');
  await expect(page.locator('#checkout')).toBeDisabled();
  await page.reload();
  await expect(asked(page)).toContainText('The last sale was not saved');
  await expect(asked(page)).toContainText('1 × Key Soap Bar');
  await page.click('#open-sale-close');
  await sellSoap(page);
  expect(sales(till)).toBe(1);
});

test('another cashier logs in: they are told, and their own sale of the same goods is recorded', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.click('#logout');
  await answers();
  await login(page, till, 'Kofi Manager', PIN.manager);
  await expect(asked(page)).toContainText('Ama Cashier');
  await page.click('#open-sale-keep');
  await sellSoap(page);
  const sellers = till.db.prepare("SELECT u.full_name AS name FROM sales s JOIN users u ON u.user_id = s.cashier_id WHERE s.kind = 'sale' ORDER BY s.created_at").all();
  expect(sellers.map((row: any) => row.name)).toEqual(['Ama Cashier', 'Kofi Manager']);
});

test('another cashier logs in while the till server is silent: they are told at their first sale', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.click('#logout');
  await login(page, till, 'Kofi Manager', PIN.manager);
  await addToCart(page, SOAP);
  await answers();
  await page.click('#checkout');
  await expect(asked(page)).toContainText('Ama Cashier');
  await page.click('#open-sale-keep');
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(2);
});

test('voiding a cart whose sale was saved after all shows the receipt instead', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  page.on('dialog', (dialog) => void dialog.accept());
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.click('#void-cart');
  await expect(error(page)).toHaveText(NOT_KNOWN.replace('press Sell again', 'press Void cart again'));
  await expect(page.locator('#cart-lines li')).toHaveCount(1);
  await answers();
  await page.click('#void-cart');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(1);
  expect(count(till.db, "SELECT COUNT(*) AS n FROM audit_log WHERE action LIKE '%void%'")).toBe(0);
});

test('while a sale is on its way its cart cannot be changed, and a refused one can be again', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  await page.route('**/api/checkout', async (route) => {
    await held;
    await route.fulfill({ status: 409, json: { error: 'not enough stock' } });
  }, { times: 1 });
  const locked = () => page.evaluate(() => [...(globalThis as any).document.querySelectorAll('[inert]')].map((element: any) => element.id));
  await page.click('#checkout');
  await expect.poll(locked).toEqual(expect.arrayContaining(['product-search-form', 'catalog', 'cart-lines', 'payment-lines', 'add-payment', 'void-cart', 'logout']));
  go();
  await expect(error(page)).toHaveText('not enough stock');
  expect(await locked()).toEqual([]);
  await sellSoap(page);
  expect(sales(till)).toBe(1);
});

test('on a small phone the question fits, with both answers in view', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await answers();
  await page.reload();
  for (const button of ['#open-sale-same', '#open-sale-keep']) {
    await expect(page.locator(button)).toBeInViewport({ ratio: 1 });
  }
  expect(await asked(page).evaluate((dialog: any) => dialog.scrollWidth <= dialog.clientWidth)).toBe(true);
});

for (const then of ['the next customer buys the same', 'the payment is changed', 'the next customer takes what is in the cart still'] as const) {
  test(`two windows: the other one has settled the sale, and in this one ${then}`, async ({ page, till }) => {
    await login(page, till, 'Ama Cashier', PIN.cashier);
    const answers = await soapWithoutAnswer(page, 'saved');
    await answers();
    const other = await page.context().newPage();
    await login(other, till, 'Ama Cashier', PIN.cashier);
    await other.click('#open-sale-keep');
    await other.close();

    if (then === 'the payment is changed') await page.fill('.pay-tendered', '20');
    if (then === 'the next customer buys the same') {
      await page.click('[data-cart="del"]');
      await addToCart(page, SOAP);
    }
    await page.click('#checkout');
    await expect(asked(page)).toContainText('The last sale was saved');
    expect(sales(till)).toBe(1);
    await page.click('#open-sale-keep');
    await page.click('#checkout');
    await expect(receipt(page)).toBeVisible();
    expect(sales(till)).toBe(2);
  });
}

test('two windows with a lost sale each: answering for one does not take back what is known about the other', async ({ page, till }) => {
  test.slow();
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await answers();
  const other = await page.context().newPage();
  await login(other, till, 'Ama Cashier', PIN.cashier);
  await other.click('#open-sale-keep'); // the soap is settled there
  const later = await silence(other);
  await addToCart(other, 'Sachet Water');
  await loseAnswer(other, 'saved');
  await other.click('#checkout');
  await expect(error(other)).toHaveText(NOT_KNOWN);
  await later();

  // The soap in this window is the next customer's by now.
  await page.click('#checkout');
  await expect(asked(page)).toContainText('Sachet Water');
  await page.click('#open-sale-keep');
  await page.click('#checkout');
  await expect(asked(page)).toContainText(SOAP);
  await page.click('#open-sale-keep');
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(3);
});

test("a scanner's Enter does not answer the question", async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.click('[data-cart="del"]');
  await addToCart(page, 'Sachet Water');
  await answers();
  await page.click('#checkout');
  await expect(asked(page)).toBeVisible();
  await page.keyboard.type('6001234500017');
  await page.keyboard.press('Enter');
  await expect(asked(page)).toBeVisible();
  await expect(page.locator('#cart-lines li')).toHaveCount(1);
});

test('the question says how the sale was paid, and what to do in each case', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await silence(page);
  await addToCart(page, SOAP);
  await setPayment(page, 0, 'momo_mtn', await page.locator('.pay-amount').inputValue(), 'MP123456');
  await loseAnswer(page, 'saved');
  await page.click('#checkout');
  await expect(error(page)).toHaveText(NOT_KNOWN);
  await answers();
  await page.click('[data-cart="inc"]');
  await page.click('#checkout');
  // Nobody has checked yet that this money arrived.
  await expect(asked(page)).toContainText(/MTN MoMo GHS \d+\.\d\d, unconfirmed/);
  await expect(asked(page).locator('li')).toHaveText([
    'Same customer, with the same goods, prices and payment: show its receipt. That empties the cart.',
    'Next customer: keep the cart, and press Sell.',
    'Same customer, with more goods: keep the cart, and take out what is on this receipt.',
    "Same customer, with fewer goods, another price or another payment: call a manager before you sell. A sale with unconfirmed MoMo can't be voided.",
  ]);
});

test('a lost sale that a manager has voided meanwhile is not taken for the sale in the cart', async ({ page, till }) => {
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  expect((await api(till, token, '/api/shift', { openingFloat: 10_000 })).status).toBe(200);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  const answers = await soapWithoutAnswer(page, 'saved');
  const sale = till.db.prepare("SELECT sale_id AS id, total FROM sales WHERE kind = 'sale'").get() as { id: string; total: number };
  const voided = await api(till, token, `/api/sales/${sale.id}/void`, {
    refundId: crypto.randomUUID(),
    refundsSeen: 0,
    payouts: [{ refundMethod: 'cash', amount: sale.total }],
    approval: { approverId: till.manager.user_id, pin: PIN.manager, reason: 'rung up again' },
  });
  expect(voided.status).toBe(201);
  await answers();
  await page.click('#checkout'); // nothing in the cart was touched
  await expect(asked(page)).toContainText('has been given back since');
  await expect(page.locator('#open-sale-same')).toBeHidden();
  await page.click('#open-sale-keep');
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(2);
});

test('a slow answer after the login does not ask again about a sale that is dealt with', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await soapWithoutAnswer(page, 'saved');
  await page.unroute('**/api/checkout/settle');
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  await page.route('**/api/checkout/settle', async (route) => {
    await held;
    await route.continue();
  }, { times: 1 });
  const slow = page.waitForRequest('**/api/checkout/settle');
  await page.reload();
  await slow;
  await addToCart(page, SOAP);
  await page.click('#checkout');
  await page.click('#open-sale-keep');
  const late = page.waitForResponse('**/api/checkout/settle');
  go();
  await (await late).finished();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 200)));
  await expect(asked(page)).toBeHidden();
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(2);
});

test('Sell that is still asking when the question is answered does not go on by itself', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await soapWithoutAnswer(page, 'saved');
  await page.unroute('**/api/checkout/settle');
  const go: (() => void)[] = [];
  await page.route('**/api/checkout/settle', async (route) => {
    await new Promise<void>((resolve) => go.push(resolve));
    await route.continue();
  });
  await page.reload();
  await expect.poll(() => go.length).toBe(1); // the till's own, after the login
  await addToCart(page, SOAP);
  await addToCart(page, 'Sachet Water');
  await page.click('#checkout');
  await expect.poll(() => go.length).toBe(2); // Sell's
  go[0]!();
  await page.click('#open-sale-keep');
  const second = page.waitForResponse('**/api/checkout/settle');
  go[1]!();
  await (await second).finished();
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  // The cashier can still take out the soap that is sold already.
  expect(sales(till)).toBe(1);
  await expect(page.locator('#cart-lines li')).toHaveCount(2);
  await expect(page.locator('#checkout')).toBeEnabled();
});

test('damaged notes in the browser do not stop the till', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  for (const notes of ['[{}]', '{}', '[null, 5]', 'not JSON']) {
    await page.evaluate((text) => (globalThis as any).localStorage.setItem('till-open-sales', text), notes);
    await sellSoap(page);
  }
  expect(sales(till)).toBe(4);
});

test('a void without an answer does not lock the till', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  page.on('dialog', (dialog) => void dialog.accept());
  await addToCart(page, SOAP);
  await page.route('**/api/cart/void', () => undefined, { times: 1 }); // it hangs
  await page.click('#void-cart');
  await expect(error(page)).toHaveText('The till does not answer.', { timeout: 12_000 });
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  expect(sales(till)).toBe(1);
});

test('a browser that cannot keep notes still sells, and still asks about a lost answer', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await page.evaluate(() => {
    (globalThis as any).Storage.prototype.setItem = () => {
      throw new Error('the storage is full');
    };
  });
  await sellSoap(page);
  const answers = await soapWithoutAnswer(page, 'saved');
  await page.fill('.pay-tendered', '20');
  await answers();
  await page.click('#checkout');
  await expect(asked(page)).toContainText('The last sale was saved');
  expect(sales(till)).toBe(2);
});

test('a till server that cannot save the sale says why', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await page.route('**/api/checkout', (route) => route.fulfill({ status: 500, json: { error: 'the disk is full' } }), { times: 1 });
  await page.click('#checkout');
  await expect(error(page)).toHaveText('The sale was not saved: the disk is full. Press Sell again.');
});

/** These count sales only, whatever the till says. */
const answered = (page: Page) => page.locator('#receipt[open], #open-sale[open]');

test('counted: a lost answer and a changed payment never make two sales', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await silence(page);
  await loseAnswer(page, 'saved');
  await page.click('#checkout');
  await expect(error(page)).not.toBeEmpty();
  await page.unroute('**/api/checkout/settle');
  await page.fill('.pay-tendered', '20');
  await page.click('#checkout');
  await expect(answered(page)).toBeVisible();
  expect(sales(till)).toBe(1);
});

for (const next of ['a new login', 'emptying the cart'] as const) test(`counted: after a lost answer and ${next}, the next customer's same sale is recorded`, async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await silence(page);
  await loseAnswer(page, 'saved');
  await page.click('#checkout');
  await expect(error(page)).not.toBeEmpty();
  if (next === 'emptying the cart') await page.click('[data-cart="del"]');
  else {
    await page.click('#logout');
    await page.selectOption('#login-user', { label: 'Ama Cashier (cashier)' });
    await page.fill('#login-pin', PIN.cashier);
    await page.click('#login-form button[type=submit]');
    await expect(page.locator('#till-view')).toBeVisible();
  }
  await page.unroute('**/api/checkout/settle');
  // The till may ask after the login or at Sell. This cart is for the next customer.
  await expect(async () => {
    if (await asked(page).isVisible()) await page.click('#open-sale-keep', { timeout: 1000 });
    if (await page.locator('#cart-empty').isVisible()) await page.locator('#catalog .product', { hasText: SOAP }).click({ timeout: 1000 });
    if (!(await receipt(page).isVisible())) await page.click('#checkout', { timeout: 1000 });
    await expect(receipt(page)).toBeVisible({ timeout: 1500 });
  }).toPass({ timeout: 15_000 });
  expect(sales(till)).toBe(2);
});
