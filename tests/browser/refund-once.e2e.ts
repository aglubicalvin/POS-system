import type { Page, Route } from '@playwright/test';
import { addToCart, count, domainSale, expect, login, PIN, selectByText, test, type Till } from './fixture.ts';

/**
 * A refund is given once: not again by a second press, nor by trying again when
 * the answer got lost, nor with a form left over from the last one. What to give
 * back is always said, and only once. All data is fake.
 */

const refunds = (till: Till) => count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'refund'");
const message = (page: Page) => page.locator('#sale-message');
const problem = (page: Page) => page.locator('#sale-error');
const pick = (page: Page, receipt: string) => page.locator('#sale-results .sale-pick', { hasText: receipt });
const GIVE_BACK = 'give back GHS 1.50 (Cash from the drawer)';
const CHANGED = 'a refund was recorded meanwhile, so nothing more was recorded now';
/** The request that loads one sale. */
const SALE = /\/api\/sales\/[0-9a-f-]{36}$/;
/** The request that gives a refund, not the one that only asks what it comes to. */
const givesRefund = (route: Route) => /\/refund$/.test(route.request().url()) && !route.request().postDataJSON().preview;

/** Something a test holds back until it calls `go()`. */
function gate() {
  let go = () => {};
  const open = new Promise<void>((resolve) => (go = resolve));
  return { open, go: () => go() };
}

/** Sell three sachets of water at GHS 1.50 and open that sale in Find sale. */
async function openSale(page: Page, till: Till): Promise<string> {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  page.once('dialog', (dialog) => void dialog.accept('20.00'));
  await page.click('#open-shift');
  await expect(page.locator('#close-shift')).toBeVisible();
  await addToCart(page, 'Sachet Water 500ml', 3);
  await page.click('#checkout');
  await expect(page.locator('#receipt-number')).toHaveText(/^Receipt \S+$/);
  const receipt = (await page.locator('#receipt-number').textContent())!.replace('Receipt ', '');
  await expect(page.locator('#receipt-print-status')).toHaveText('Receipt printed.');
  await page.click('#receipt-close');
  await page.click('#find-sale');
  await pick(page, receipt).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  return receipt;
}

/** Ask for `quantity` of them back, with the manager's PIN typed: ready to press Give refund. */
async function fillRefund(page: Page, quantity: number): Promise<void> {
  await page.locator('#sale-items .refund-qty').first().fill(String(quantity));
  await page.click('#sale-refund');
  await expect(page.locator('#refund-payouts .payout-amount')).toHaveValue((1.5 * quantity).toFixed(2));
  await selectByText(page, '#refund-manager', 'Kofi Manager');
  await page.fill('#refund-pin', PIN.manager);
  await page.fill('#refund-reason', 'leaking sachet');
}

const formIsGone = async (page: Page) => {
  await expect(page.locator('#refund-form')).toBeHidden();
  await expect(page.locator('#refund-pin')).toHaveValue('');
};

test('pressing Give refund twice quickly gives one refund', async ({ page, till }) => {
  await openSale(page, till);
  await fillRefund(page, 1);
  await page.locator('#refund-submit').dblclick();
  await expect(message(page)).toContainText(GIVE_BACK);
  await expect(page.locator('#sale-print-status')).toHaveText('Receipt printed.');
  await expect(page.locator('#sale-refunds li')).toHaveCount(1);
  expect(refunds(till)).toBe(1);

  // Another one on purpose is still possible: the sale has two left.
  await fillRefund(page, 1);
  await page.click('#refund-submit');
  await expect(page.locator('#sale-refunds li')).toHaveCount(2);
  expect(refunds(till)).toBe(2);
});

test('the refund form goes away with its refund: no button and no PIN is left for the next one', async ({ page, till }) => {
  const other = domainSale(till, till.cashier.user_id, new Date(Date.now() - 60_000).toISOString());
  const receipt = await openSale(page, till);
  await fillRefund(page, 1);
  await page.click('#refund-cancel');
  await formIsGone(page);

  await fillRefund(page, 1);
  await page.click('#refund-submit');
  await expect(message(page)).toContainText(GIVE_BACK);
  await formIsGone(page);

  // The form of this sale, filled in while the other one is loading: in vain first, then not.
  for (const comes of [false, true]) {
    await pick(page, receipt).click();
    await expect(page.locator('#sale-refund')).toBeVisible();
    const loading = gate();
    await page.route(`**/api/sales/${other}`, async (route) => {
      await loading.open;
      return comes ? route.continue() : route.abort('connectionreset');
    }, { times: 1 });
    await page.click(`#sale-results .sale-pick[data-sale="${other}"]`);
    await fillRefund(page, 1);
    loading.go();
    await formIsGone(page);
    if (comes) await expect(page.locator('#sale-detail-title')).not.toHaveText(`Receipt ${receipt}`);
    else await expect(page.locator('#sale-refund')).toBeHidden();
  }

  await pick(page, receipt).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  await fillRefund(page, 1);
  await page.click('#sale-close');
  await formIsGone(page);
  expect(refunds(till)).toBe(1);
});

for (const how of ['never arrives', 'breaks off'] as const) {
  test(`a refund whose answer ${how}: the till says at once what to give back`, async ({ page, till }) => {
    await openSale(page, till);
    await fillRefund(page, 1);
    await page.route('**/api/sales/*/refund', async (route) => {
      const answer = await route.fetch();
      if (how === 'never arrives') return route.abort('connectionreset');
      return route.fulfill({ status: 201, contentType: 'application/json', body: (await answer.text()).slice(0, 20) });
    });
    await page.click('#refund-submit');
    await expect(message(page)).toContainText(GIVE_BACK);
    await expect(problem(page)).toBeEmpty();
    await expect(page.locator('#sale-refunds li')).toHaveCount(1);
    await expect(page.locator('#sale-print-status')).toHaveText('Receipt printed.');
    await formIsGone(page);
    expect(refunds(till)).toBe(1);
    expect(till.printer.jobs).toHaveLength(2);
  });
}

test('a refund recorded while the till is out of reach is told when the sale is opened again, once', async ({ page, till }) => {
  const receipt = await openSale(page, till);
  await fillRefund(page, 1);
  let outOfReach = false;
  await page.route('**/api/sales/**', async (route) => {
    if (!outOfReach && !givesRefund(route)) return route.continue();
    if (!outOfReach) await route.fetch();
    outOfReach = true;
    return route.abort('connectionreset');
  });
  await page.click('#refund-submit');
  await expect(problem(page)).toContainText(`No answer from the till about the refund for ${receipt}. Open that sale again`);
  await expect(message(page)).toBeEmpty();
  // What is on the screen may be out of date: nothing more can be refunded from it.
  await expect(page.locator('#sale-refund')).toBeHidden();
  await expect(page.locator('#sale-void')).toBeHidden();
  expect(refunds(till)).toBe(1);

  // Even after the page itself was loaded again. A sale that comes when its window
  // was closed already tells nobody: that doesn't count.
  await page.unroute('**/api/sales/**');
  await page.reload();
  const loading = gate();
  const arrived = gate();
  await page.route(SALE, async (route) => {
    const response = await route.fetch();
    await loading.open;
    await route.fulfill({ response });
    arrived.go();
  });
  await page.click('#find-sale');
  await pick(page, receipt).click();
  await page.click('#sale-close');
  loading.go();
  await arrived.open;
  await page.waitForTimeout(300);
  await page.click('#find-sale');
  await pick(page, receipt).click();
  await expect(message(page)).toContainText(GIVE_BACK);
  await expect(page.locator('#sale-print-status')).toHaveText('Receipt printed.');
  expect(till.printer.jobs).toHaveLength(2);
  await page.click('#sale-close');
  await page.click('#find-sale');
  await pick(page, receipt).click();
  await expect(page.locator('#sale-refund')).toBeVisible();
  await expect(page.locator('#sale-refunds li')).toHaveText([/: GHS 1\.50, Cash from the drawer \(leaking sachet\)$/]);
  await expect(message(page)).toBeEmpty();
  expect(till.printer.jobs).toHaveLength(2);
});

test('a refund that never reached the till is not recorded, and one that arrives late is not added to it', async ({ page, till }) => {
  const receipt = await openSale(page, till);
  await fillRefund(page, 1);
  const sent: Array<{ url: string; authorization: string; body: string }> = [];
  await page.route('**/api/sales/*/refund', async (route) => {
    if (sent.length > 0 || !givesRefund(route)) return route.continue();
    const request = route.request();
    sent.push({ url: request.url(), authorization: request.headers().authorization!, body: request.postData()! });
    return route.abort('connectionreset');
  });
  await page.click('#refund-submit');
  await expect(problem(page)).toContainText(`No answer from the till about the refund for ${receipt}. It is not recorded so far`);
  expect(refunds(till)).toBe(0);

  // It was only slow: it arrives while the cashier fills the refund in again.
  await fillRefund(page, 1);
  const { url, authorization, body } = sent[0]!;
  expect((await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization }, body })).status).toBe(201);
  await page.click('#refund-submit');
  await expect(problem(page)).toContainText(CHANGED);
  await expect(message(page)).toContainText(GIVE_BACK);
  await expect(page.locator('#sale-refunds li')).toHaveCount(1);
  expect(refunds(till)).toBe(1);
});

test('a second window is not told to give back what the first one gave', async ({ page, till }) => {
  const receipt = await openSale(page, till);
  const second = await page.context().newPage();
  await login(second, till, 'Ama Cashier', PIN.cashier);
  await second.click('#find-sale');
  await pick(second, receipt).click();
  await expect(second.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);

  await fillRefund(page, 1);
  await page.click('#refund-submit');
  await expect(message(page)).toContainText(GIVE_BACK);

  await fillRefund(second, 2);
  await second.click('#refund-submit');
  await expect(problem(second)).toContainText(CHANGED);
  await expect(message(second)).toBeEmpty();
  await expect(second.locator('#sale-refunds li')).toHaveCount(1);
  expect(refunds(till)).toBe(1);

  await fillRefund(second, 2);
  await second.click('#refund-submit');
  await expect(message(second)).toContainText('give back GHS 3.00 (Cash from the drawer)');
  expect(refunds(till)).toBe(2);
});

for (const slow of ['the answer', 'the sale, after a lost answer'] as const) {
  test(`the refund window waits for ${slow}, and cannot be closed or used meanwhile`, async ({ page, till }) => {
    await openSale(page, till);
    await fillRefund(page, 1);
    const held = gate();
    await page.route('**/api/sales/*/refund', async (route) => {
      const response = await route.fetch();
      if (slow !== 'the answer') return route.abort('connectionreset');
      await held.open;
      return route.fulfill({ response });
    });
    await page.route(SALE, async (route) => {
      await held.open;
      return route.continue();
    });
    await page.click('#refund-submit');
    await expect(message(page)).toHaveText(slow === 'the answer' ? 'Recording the refund...' : 'Looking the sale up...');
    await page.keyboard.press('Escape');
    await page.keyboard.press('Escape');
    for (const button of ['#sale-close', '#sale-refund']) await expect(page.locator(button).click({ timeout: 700 })).rejects.toThrow();
    await expect(page.locator('#sale-dialog')).toBeVisible();
    held.go();
    await expect(message(page)).toContainText(GIVE_BACK);
    await expect(page.locator('#sale-refunds li')).toHaveCount(1);
    await page.click('#sale-close');
    await expect(page.locator('#sale-dialog')).toBeHidden();
    expect(refunds(till)).toBe(1);
  });
}

test('a till that hangs is given up on: 20 seconds for the refund, 10 for the sale', async ({ page, till }) => {
  await page.clock.install();
  const receipt = await openSale(page, till);
  await fillRefund(page, 1);
  await page.route('**/api/sales/*/refund', () => {});
  await page.route(SALE, () => {});
  await page.click('#refund-submit');
  await expect(message(page)).toHaveText('Recording the refund...');
  await page.clock.fastForward(20_000);
  await expect(message(page)).toHaveText('Looking the sale up...');
  await page.clock.fastForward(10_000);
  await expect(problem(page)).toContainText(`No answer from the till about the refund for ${receipt}. Open that sale again`);
  await expect(message(page)).toBeEmpty();
  await page.click('#sale-close');
  await expect(page.locator('#sale-dialog')).toBeHidden();
});

test('a sale that loads slowly never replaces the one opened after it', async ({ page, till }) => {
  const slow = domainSale(till, till.cashier.user_id, new Date(Date.now() - 60_000).toISOString());
  const receipt = await openSale(page, till);
  const answer = gate();
  const arrived = gate();
  await page.route(`**/api/sales/${slow}`, async (route) => {
    const response = await route.fetch();
    await answer.open;
    await route.fulfill({ response });
    arrived.go();
  });
  await page.click(`#sale-results .sale-pick[data-sale="${slow}"]`);
  await pick(page, receipt).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  answer.go();
  await arrived.open;
  // Long enough for the page to have drawn it.
  await page.waitForTimeout(300);
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
});
