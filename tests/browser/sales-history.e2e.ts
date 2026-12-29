import type { Page } from '@playwright/test';
import { createPayment } from '../../src/domain/payments.ts';
import { voidSale } from '../../src/domain/sales.ts';
import { apiToken, domainSale, expect, login, openTill, PIN, test, type Till } from './fixture.ts';

/**
 * The Sales history tab of the new look. Who may see which sale, and the figures, are in
 * `sales-history.test.ts`; this is what people see and press. All data is fake.
 */
const tillPage = (page: Page) => page.locator('.till-page');
const label = (page: Page, text: string) => tillPage(page).getByLabel(text, { exact: true });
const choice = (page: Page, name: string) => tillPage(page).getByRole('combobox', { name, exact: true });
const rows = (page: Page) => tillPage(page).locator('tbody tr');
const button = (page: Page, name: string) => tillPage(page).getByRole('button', { name, exact: true });
const HISTORY = '**/api/sales/history*';
const today = () => new Date().toISOString().slice(0, 10);
const now = () => new Date().toISOString();

async function openHistory(page: Page): Promise<void> {
  const folded = page.locator('.brand-menu-button[aria-expanded="false"]');
  if ((await folded.count()) > 0) await folded.click();
  await page.locator('nav.till-menu').getByRole('button', { name: 'Sales history', exact: true }).click();
  await expect(tillPage(page).locator('h1')).toHaveText('Sales history');
}

/** A sale of water, GHS 1.50, with these payments. */
function sold(till: Till, by: string, payments: Array<['cash' | 'mobile_money' | 'card', number, 'confirmed' | 'pending' | 'failed']> = [['cash', 150, 'confirmed']], at = now()): string {
  const saleId = domainSale(till, by, at);
  for (const [method, amount, status] of payments) {
    const { payment_id: id } = createPayment(till.db, { saleId, method, amount, idempotencyKey: `${saleId}:${method}`, ...(method === 'mobile_money' ? { provider: 'manual:mtn', providerRef: `MP-${saleId}` } : {}) });
    till.db.prepare('UPDATE payments SET status = ? WHERE payment_id = ?').run(status, id);
  }
  return saleId;
}
const receiptOf = (till: Till, saleId: string) => (till.db.prepare('SELECT receipt_number AS r FROM sales WHERE sale_id = ?').get(saleId) as { r: string }).r;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
});

test('a cashier reads today\'s own sales, and unconfirmed MoMo is marked and not in what was received', async ({ page, till }) => {
  const own = sold(till, till.cashier.user_id, [['cash', 50, 'confirmed'], ['mobile_money', 100, 'pending']]);
  sold(till, till.manager.user_id);
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openHistory(page);
  await expect(tillPage(page)).not.toContainText('Not available');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(receiptOf(till, own));
  await expect(rows(page)).toContainText('1 × Sachet Water 500ml');
  await expect(rows(page).getByText('Unconfirmed', { exact: true })).toBeVisible();
  await expect(rows(page).locator('td').nth(3)).toHaveText('GHS 1.50'); // total
  await expect(rows(page).locator('td').nth(5)).toHaveText('GHS 0.50'); // received
  await expect(tillPage(page)).toContainText('Your own sales');
  await expect(choice(page, 'Cashier')).toHaveCount(0);
  await expect(label(page, 'From')).toHaveValue(today());
  await expect(label(page, 'To')).toHaveValue(today());
});

test('a manager sees everybody\'s, and chooses a cashier, a way of paying, a day and a receipt', async ({ page, till }) => {
  const cash = sold(till, till.cashier.user_id);
  const card = sold(till, till.manager.user_id, [['card', 150, 'confirmed']]);
  const old = sold(till, till.cashier.user_id, undefined, '2026-01-05T10:00:00.000Z');
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openHistory(page);
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).first()).toContainText(receiptOf(till, card)); // newest first
  // On a till screen nothing is hidden at the side.
  await page.setViewportSize({ width: 1366, height: 768 });
  expect(await tillPage(page).getByRole('region', { name: 'Sales', exact: true }).evaluate((node: any) => node.scrollWidth - node.clientWidth)).toBe(0);

  await choice(page, 'Cashier').selectOption({ label: 'Ama Cashier' });
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(receiptOf(till, cash));
  await choice(page, 'Cashier').selectOption({ label: 'All cashiers' });
  await choice(page, 'Paid by').selectOption({ label: 'Card' });
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText(receiptOf(till, card));
  await choice(page, 'Paid by').selectOption({ label: 'Mobile money' });
  await expect(rows(page)).toHaveText('No sales match.');
  await choice(page, 'Paid by').selectOption({ label: 'All ways' });

  await label(page, 'From').fill('2026-01-05');
  await expect(rows(page)).toHaveCount(3);
  await label(page, 'Receipt number').fill(receiptOf(till, old));
  await label(page, 'Receipt number').press('Enter');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('5 Jan 2026');
});

test('a row opens Find sale with that sale, and a refund shows in the list afterwards', async ({ page, till }) => {
  const saleId = sold(till, till.cashier.user_id);
  sold(till, till.cashier.user_id);
  const voided = sold(till, till.cashier.user_id);
  openTill(till);
  voidSale(till.db, { deviceId: till.deviceId, saleId: voided, userId: till.manager.user_id, reason: 'rung up twice' });
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openHistory(page);
  await expect(rows(page).filter({ hasText: receiptOf(till, voided) }).getByText('Voided', { exact: true })).toBeVisible();
  const receipt = receiptOf(till, saleId);
  await button(page, receipt).click();
  await expect(page.locator('#sale-detail-title')).toHaveText(`Receipt ${receipt}`);
  await expect(page.locator('#sale-dialog')).toBeVisible();

  // Meanwhile it is refunded.
  const token = await apiToken(till, till.manager.user_id, PIN.manager);
  const call = (path: string, body: unknown) => fetch(`${till.base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  await call('/api/shift', { openingFloat: 5_000 });
  const done = await call(`/api/sales/${saleId}/void`, { refundMethod: 'cash', approval: { approverId: till.manager.user_id, pin: PIN.manager, reason: 'brought back' } });
  expect(done.status).toBe(201);
  await page.click('#sale-close');
  await expect(rows(page).filter({ hasText: receipt })).toContainText('Refunded: GHS 1.50 given back');
  await expect(button(page, receipt)).toBeFocused();
});

test('the list is up to date after a refund during which somebody pressed Escape', async ({ page, till }) => {
  const receipt = receiptOf(till, sold(till, till.cashier.user_id));
  const token = await apiToken(till, till.manager.user_id, PIN.manager);
  await fetch(`${till.base}/api/shift`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ openingFloat: 5_000 }) });
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openHistory(page);
  await button(page, receipt).click();
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  // It takes a while until the till server records it.
  await page.route('**/api/sales/*/void', async (route) => {
    if (route.request().postDataJSON().preview) return route.continue();
    await held;
    await route.continue();
  });
  await page.click('#sale-void');
  await page.fill('#refund-reason', 'brought back');
  await page.fill('#refund-pin', PIN.manager);
  await page.click('#refund-submit');
  await expect(page.locator('#sale-dialog')).toContainText('Recording the refund...');
  await page.keyboard.press('Escape');
  await expect(page.locator('#sale-dialog')).toBeVisible();
  release();
  await expect(page.locator('#sale-refunds li')).toHaveCount(1);
  await page.click('#sale-close');
  await expect(rows(page)).toContainText('Refunded: GHS 1.50 given back');
});

test('older and newer sales, 50 at a time', async ({ page, till }) => {
  till.db.prepare('UPDATE stock_on_hand SET quantity = 500').run();
  const made = Array.from({ length: 60 }, () => sold(till, till.cashier.user_id, []));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await openHistory(page);
  await expect(rows(page)).toHaveCount(50);
  await expect(tillPage(page)).toContainText('Sales 1 to 50 of 60');
  await expect(button(page, 'Newer')).toBeDisabled();
  await button(page, 'Older').click();
  await expect(rows(page)).toHaveCount(10);
  await expect(rows(page).last()).toContainText(receiptOf(till, made[0]!));
  await expect(tillPage(page)).toContainText('Sales 51 to 60 of 60');
  await expect(button(page, 'Older')).toBeDisabled();
  await button(page, 'Newer').click();
  await expect(rows(page)).toHaveCount(50);
});

test('an empty day says so; without an answer, or with a refusal, no old sale stays on the screen', async ({ page, till }) => {
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openHistory(page);
  await expect(rows(page)).toHaveText('No sales yet today.');
  sold(till, till.cashier.user_id);
  await button(page, 'Search').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('Ama Cashier');

  await page.route(HISTORY, (route) => route.abort());
  await button(page, 'Search').click();
  await expect(tillPage(page).getByRole('alert')).toHaveText('The till server does not answer.');
  await expect(rows(page)).toHaveCount(0);
  await page.unroute(HISTORY);
  await button(page, 'Try again').click();
  await expect(rows(page)).toHaveCount(1);

  await label(page, 'From').fill('2099-01-01');
  await expect(tillPage(page).getByRole('alert')).toHaveText('The first day is after the last day.');
  await expect(rows(page)).toHaveCount(0);
});

test('an answer that comes late never replaces the one asked for last', async ({ page, till }) => {
  sold(till, till.cashier.user_id);
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openHistory(page);
  await expect(rows(page)).toHaveCount(1);
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  const isCash = (request: { postData(): string | null }) => request.postData()?.includes('"method":"cash"') === true;
  await page.route(HISTORY, async (route) => {
    if (!isCash(route.request())) return route.continue();
    const response = await route.fetch();
    await held;
    await route.fulfill({ response });
  });
  await choice(page, 'Paid by').selectOption({ label: 'Cash' });
  await expect(tillPage(page)).toContainText('Loading…');
  await expect(rows(page)).toHaveCount(0);
  await choice(page, 'Paid by').selectOption({ label: 'Card' });
  await expect(rows(page)).toHaveText('No sales match.');
  const late = page.waitForResponse((response) => response.url().endsWith('/api/sales/history') && isCash(response.request()));
  release();
  await late;
  await page.waitForTimeout(200);
  await expect(rows(page)).toHaveText('No sales match.');
});

test('on a phone 360 px wide the page fits, and a sale opens from the list', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const saleId = sold(till, till.cashier.user_id, [['cash', 50, 'confirmed'], ['mobile_money', 100, 'pending']]);
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openHistory(page);
  await expect(rows(page)).toHaveCount(1);
  expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBe(360);
  await expect(button(page, receiptOf(till, saleId))).toBeInViewport({ ratio: 1 });
  await button(page, receiptOf(till, saleId)).click();
  await expect(page.locator('#sale-detail')).toBeVisible();
});

for (const pack of ['stan-prestige-plus', 'sample-co', 'default'] as const) {
  test.describe(`with the ${pack} pack`, () => {
    test.use({ tillBrand: pack });
    test('the list, its marks and its buttons can be read', async ({ page, till }) => {
      sold(till, till.cashier.user_id, [['mobile_money', 150, 'pending']]);
      await login(page, till, 'Kofi Manager', PIN.manager);
      await openHistory(page);
      await expect(rows(page)).toHaveCount(1);
      /** WCAG contrast of a text with what is behind it. */
      const contrast = (css: string) => tillPage(page).locator(css).first().evaluate((node: any) => {
        const view = globalThis as any;
        const rgb = (text: string) => text.match(/[\d.]+/g)!.map(Number);
        const light = ([r, g, b]: number[]) => [r!, g!, b!].map((c) => c / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i]!, 0);
        let behind = node;
        while (behind && (rgb(view.getComputedStyle(behind).backgroundColor)[3] ?? 1) === 0) behind = behind.parentElement;
        const [a, b] = [light(rgb(view.getComputedStyle(node).color)), light(behind ? rgb(view.getComputedStyle(behind).backgroundColor) : [255, 255, 255])];
        return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      });
      for (const css of ['th', 'td button', 'td .office-badge', 'form button']) expect(await contrast(css), css).toBeGreaterThanOrEqual(4.5);
    });
  });
}
