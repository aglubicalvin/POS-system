import type { Page } from '@playwright/test';
import { count, expect, login, onHand, openForm, PIN, selectByText, test, type Till } from './fixture.ts';

/**
 * A delivery is added to the stock once: not again by a second press, nor by
 * sending it again when the answer got lost. The till always says what it has
 * recorded. All data is fake; the fixture starts with 50 sachets of water.
 */

const RECEIVE = '**/api/stock/receive';
const PRODUCTS = '**/api/products';
const NO_ANSWER = 'No answer from the till server. Press Receive again on this till: the delivery is recorded only once.';
const already = (quantity: number, inStock: number) =>
  `Already recorded: ${quantity} × Sachet Water 500ml from Volta Drinks (INV-7), ${inStock} now in stock. Nothing was added now. If you meant another delivery, enter it again.`;
const message = (page: Page) => page.locator('#manage-message');
const problem = (page: Page) => page.locator('#manage-error');
/** Deliveries besides the fixture's own. */
const deliveries = (till: Till) => count(till.db, 'SELECT COUNT(*) AS n FROM goods_received') - 1;

async function openManage(page: Page, till: Till): Promise<void> {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openForm(page, 'stock-form');
}

async function fillDelivery(page: Page, quantity = 10): Promise<void> {
  await selectByText(page, '#stock-product', 'WATER-500');
  await page.fill('#stock-qty', String(quantity));
  await page.fill('#stock-cost', '0.90');
  await page.fill('#stock-supplier', 'Volta Drinks');
  await page.fill('#stock-ref', 'INV-7');
}

const receive = (page: Page) => page.click('#stock-form button[type=submit]');

/** The till records the next delivery, but its answer never comes, or comes in half. Later ones are normal. */
async function loseAnswer(page: Page, how: 'never arrives' | 'breaks off' = 'never arrives'): Promise<void> {
  await page.route(
    RECEIVE,
    async (route) => {
      const answer = await route.fetch();
      if (how === 'never arrives') return route.abort('connectionreset');
      return route.fulfill({ status: 201, contentType: 'application/json', body: (await answer.text()).slice(0, 20) });
    },
    { times: 1 },
  );
}

test('pressing Receive twice quickly adds the delivery once', async ({ page, till }) => {
  await openManage(page, till);
  await fillDelivery(page);
  await page.locator('#stock-form button[type=submit]').dblclick();
  await expect(message(page)).toHaveText('Received. 60 now in stock.');
  await expect(problem(page)).toBeEmpty();
  expect([deliveries(till), onHand(till, 'WATER-500')]).toEqual([1, 60]);

  // The same again on purpose is another delivery.
  await fillDelivery(page);
  await receive(page);
  await expect(message(page)).toHaveText('Received. 70 now in stock.');
  expect(deliveries(till)).toBe(2);
});

for (const how of ['never arrives', 'breaks off'] as const) {
  test(`a delivery whose answer ${how}: sent again, the till says that it is recorded`, async ({ page, till }) => {
    await openManage(page, till);
    await fillDelivery(page);
    await loseAnswer(page, how);
    await receive(page);
    await expect(problem(page)).toHaveText(NO_ANSWER);
    await expect(message(page)).toBeEmpty();
    await expect(page.locator('#stock-qty')).toHaveValue('10');

    await receive(page);
    await expect(message(page)).toHaveText(already(10, 60));
    await expect(problem(page)).toBeEmpty();
    // Nothing is left to press once more.
    await expect(page.locator('#stock-qty')).toHaveValue('');
    expect([deliveries(till), onHand(till, 'WATER-500')]).toEqual([1, 60]);
  });
}

test('a delivery that never reached the till is added when it is sent again', async ({ page, till }) => {
  await openManage(page, till);
  await fillDelivery(page);
  await page.route(RECEIVE, (route) => route.abort('connectionreset'), { times: 1 });
  await receive(page);
  await expect(problem(page)).toHaveText(NO_ANSWER);
  await receive(page);
  await expect(message(page)).toHaveText('Received. 60 now in stock.');
  expect(deliveries(till)).toBe(1);
});

test('after a lost answer, F5 and a new login, the next delivery first tells what is recorded', async ({ page, till }) => {
  await openManage(page, till);
  await fillDelivery(page);
  await loseAnswer(page);
  await receive(page);
  await expect(problem(page)).toHaveText(NO_ANSWER);
  await page.reload();
  await page.click('#logout');
  await openManage(page, till);

  await fillDelivery(page, 12);
  await receive(page);
  await expect(message(page)).toHaveText(already(10, 60));
  expect([deliveries(till), onHand(till, 'WATER-500')]).toEqual([1, 60]);

  await fillDelivery(page, 12);
  await receive(page);
  await expect(message(page)).toHaveText('Received. 72 now in stock.');
  expect(deliveries(till)).toBe(2);
});

test('two windows of one till with a lost answer each: both deliveries stay recorded once', async ({ page, till }) => {
  await openManage(page, till);
  await fillDelivery(page);
  await loseAnswer(page);
  await receive(page);
  await expect(problem(page)).toHaveText(NO_ANSWER);

  // The second window is told about the first one's delivery, then loses the answer to its own.
  const second = await page.context().newPage();
  await openManage(second, till);
  await fillDelivery(second, 5);
  await receive(second);
  await expect(message(second)).toHaveText(already(10, 60));
  await fillDelivery(second, 5);
  await loseAnswer(second);
  await receive(second);
  await expect(problem(second)).toHaveText(NO_ANSWER);

  await receive(page);
  await expect(message(page)).toHaveText(already(10, 65));
  await second.reload();
  await openForm(second, 'stock-form');
  await fillDelivery(second, 5);
  await receive(second);
  await expect(message(second)).toHaveText(already(5, 65));
  expect([deliveries(till), onHand(till, 'WATER-500')]).toEqual([2, 65]);
});

for (const list of ['cannot be loaded', 'never comes'] as const) {
  test(`a recorded delivery is confirmed even if the product list ${list} after it`, async ({ page, till }) => {
    await openManage(page, till);
    await fillDelivery(page);
    await page.route(PRODUCTS, (route) => (list === 'never comes' ? undefined : route.abort('connectionreset')));
    await receive(page);
    await expect(message(page)).toHaveText('Received. 60 now in stock.');
    await expect(problem(page)).toBeEmpty();
    await expect(page.locator('#stock-form button[type=submit]')).toBeEnabled();
    expect(deliveries(till)).toBe(1);
  });
}

test('a product list that comes late does not change the product chosen for the next delivery', async ({ page, till }) => {
  await openManage(page, till);
  await fillDelivery(page);
  let go = () => {};
  const held = new Promise<void>((resolve) => (go = resolve));
  await page.route(PRODUCTS, async (route) => {
    await held;
    return route.continue();
  });
  await receive(page);
  await expect(message(page)).toHaveText('Received. 60 now in stock.');
  await selectByText(page, '#stock-product', 'SOAP-BAR');
  go();
  await expect(page.locator('#stock-product option', { hasText: 'WATER-500, 60 in stock' })).toBeAttached();
  await expect(page.locator('#stock-product')).toHaveValue(till.products['SOAP-BAR'].product_id);
});

test('a till that hangs is given up on, and the delivery can be sent again', async ({ page, till }) => {
  await page.clock.install();
  // A browser from before 2022 has no AbortSignal.timeout: deliveries must work there too.
  await page.addInitScript(() => Reflect.deleteProperty(AbortSignal, 'timeout'));
  await openManage(page, till);
  await fillDelivery(page);
  const sent = page.waitForRequest(RECEIVE);
  await page.route(RECEIVE, () => {}, { times: 1 });
  await receive(page);
  await sent;
  await expect(page.locator('#stock-form button[type=submit]')).toBeDisabled();
  await page.clock.fastForward(20_000);
  await expect(problem(page)).toHaveText(NO_ANSWER);
  await receive(page);
  await expect(message(page)).toHaveText('Received. 60 now in stock.');
  expect(deliveries(till)).toBe(1);
});
