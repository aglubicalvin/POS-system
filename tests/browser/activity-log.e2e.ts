import type { Page } from '@playwright/test';
import { appendAudit } from '../../src/domain/audit.ts';
import { expect, login, PIN, test, type Till } from './fixture.ts';

/**
 * The Activity log tab of the new look, for managers and admins. What is shown of each
 * action, and what never is, is in `activity-log.test.ts`; this is what people see and
 * press. All data is fake.
 */
const tillPage = (page: Page) => page.locator('.till-page');
const label = (page: Page, text: string) => tillPage(page).getByLabel(text, { exact: true });
const choice = (page: Page, name: string) => tillPage(page).getByRole('combobox', { name, exact: true });
const rows = (page: Page) => tillPage(page).locator('tbody tr');
const button = (page: Page, name: string) => tillPage(page).getByRole('button', { name, exact: true });
const LOG = '**/api/activity*';

async function openLog(page: Page): Promise<void> {
  const folded = page.locator('.brand-menu-button[aria-expanded="false"]');
  if ((await folded.count()) > 0) await folded.click();
  // On a till where nobody opened the whole section yet, it is behind "Show 2 more".
  const more = page.locator('nav.till-menu [data-more="records"][aria-expanded="false"]');
  if ((await more.count()) > 0) await more.click();
  await page.locator('nav.till-menu').getByRole('button', { name: 'Activity log', exact: true }).click();
  await expect(tillPage(page).locator('h1')).toHaveText('Activity log');
}

/** Only these entries: the ones of setting up the test are gone. */
function start(till: Till, entries: Array<[action: string, actorId: string | null, details: Record<string, unknown>, at?: string]>): void {
  till.db.exec('DELETE FROM audit_log');
  for (const [action, actorId, details, at] of entries) appendAudit(till.db, { deviceId: till.deviceId, actorId, action, details, ...(at ? { occurredAt: at } : {}) });
}
const price = (till: Till) => ['product.updated', till.admin.user_id, { sku: 'SOAP-BAR', oldPrice: 800, newPrice: 950 }] as const;

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
});

test('a manager reads who did what, with the old and the new value, and that it is this till server only', async ({ page, till }) => {
  start(till, [[...price(till)], ['till.new_thing', null, { pin: 'SECRET' }]]);
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openLog(page);
  await expect(tillPage(page)).not.toContainText('Not available');
  await expect(tillPage(page)).toContainText("Only what happened on this shop's till server. What is done in the office pages is not in this list.");
  await expect(rows(page)).toHaveCount(2);
  await expect(rows(page).nth(1)).toContainText('Esi Admin');
  await expect(rows(page).nth(1)).toContainText('TILL-E2E');
  await expect(rows(page).nth(1)).toContainText('Product changed');
  await expect(rows(page).nth(1)).toContainText('Price: GHS 8.00 → GHS 9.50');
  // One it doesn't know: its name, and nothing else.
  await expect(rows(page).nth(0).locator('td').nth(1)).toHaveText('till.new_thing');
  await expect(rows(page).nth(0)).toContainText('The till itself');
  await expect(tillPage(page)).not.toContainText('SECRET');
});

test('a cashier has no Activity log tab', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator('nav.till-menu [data-page="history"]')).toHaveCount(1);
  await expect(page.locator('nav.till-menu [data-page="activity"]')).toHaveCount(0);
});

test('an admin narrows it down by person, type and day', async ({ page, till }) => {
  start(till, [[...price(till)], ['shift.opened', till.cashier.user_id, { openingFloat: 5_000 }], ['user.created', till.admin.user_id, { fullName: 'Yaw New', role: 'cashier' }, '2026-01-05T10:00:00.000Z']]);
  await login(page, till, 'Esi Admin', PIN.admin);
  await openLog(page);
  await expect(rows(page)).toHaveCount(2);
  await choice(page, 'Person').selectOption({ label: 'Ama Cashier' });
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('Float: GHS 50.00');
  await choice(page, 'Type').selectOption({ label: 'Suppliers' });
  await expect(rows(page)).toHaveText('Nothing matches.');
  await choice(page, 'Person').selectOption({ label: 'Everybody' });
  await choice(page, 'Type').selectOption({ label: 'Staff and tills' });
  await label(page, 'From').fill('2026-01-05');
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page)).toContainText('Role: Cashier');
});

test('older and newer entries; an empty day says so; without an answer nothing old stays', async ({ page, till }) => {
  start(till, Array.from({ length: 60 }, (_, i) => ['receipt.printed', till.cashier.user_id, { receiptNumber: `R-${i + 1}` }] as [string, string, Record<string, unknown>]));
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openLog(page);
  await expect(rows(page)).toHaveCount(50);
  await expect(tillPage(page)).toContainText('Entries 1 to 50 of 60');
  await button(page, 'Older').click();
  await expect(rows(page)).toHaveCount(10);
  await expect(rows(page).last()).toContainText('Receipt: R-1');
  await button(page, 'Newer').click();
  await expect(rows(page)).toHaveCount(50);

  await page.route(LOG, (route) => route.abort());
  await button(page, 'Search').click();
  await expect(tillPage(page).getByRole('alert')).toHaveText('The till server does not answer.');
  await expect(rows(page)).toHaveCount(0);
  await page.unroute(LOG);
  till.db.exec('DELETE FROM audit_log');
  await button(page, 'Try again').click();
  await expect(rows(page)).toHaveText('Nothing yet today.');
});

test('on a phone 360 px wide the page fits, and the first entry is in view', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  start(till, [[...price(till)]]);
  await login(page, till, 'Kofi Manager', PIN.manager);
  await openLog(page);
  await expect(rows(page)).toHaveCount(1);
  expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBe(360);
  await expect(rows(page).getByText('Esi Admin')).toBeInViewport({ ratio: 1 });
});

for (const pack of ['stan-prestige-plus', 'sample-co', 'default'] as const) {
  test.describe(`with the ${pack} pack`, () => {
    test.use({ tillBrand: pack });
    test('the entries can be read', async ({ page, till }) => {
      start(till, [[...price(till)]]);
      await login(page, till, 'Kofi Manager', PIN.manager);
      await openLog(page);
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
      for (const css of ['th', 'td .till-muted', 'td strong', 'form button', '.till-muted']) expect(await contrast(css), css).toBeGreaterThanOrEqual(4.5);
    });
  });
}
