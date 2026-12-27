import { readFileSync } from 'node:fs';
import { appendFileSync } from 'node:fs';
import { format } from 'node:util';
import { test as base, expect, type Page } from '@playwright/test';
import { openDb, type Db } from '../../src/db/db.ts';
import { checkout } from '../../src/domain/checkout.ts';
import { registerDevice } from '../../src/domain/devices.ts';
import { openShift } from '../../src/domain/shifts.ts';
import { createSupplier, receiveGoods } from '../../src/domain/inventory.ts';
import { createProduct, type ProductRow } from '../../src/domain/products.ts';
import { createUser, type UserRow } from '../../src/domain/users.ts';
import type { OfficeDatabase } from '../../src/ui/office-page.ts';
import { startTillUi, type TillUiHandle, type TillUiOptions } from '../../src/ui/server.ts';
import { PrintService } from '../../src/print/print-service.ts';
import { FakePrinter } from '../helpers/fake-printer.ts';

/**
 * One isolated till per test: a fresh in-memory SQLite store with fake data,
 * served on a free localhost port. Nothing here touches a real service.
 *
 * Users (all PINs are fake): cashier Ama (1111), manager Kofi (2222), admin Esi (3333).
 * Stock: WATER-500 ×50 at GHS 1.50, SOAP-BAR ×10 at GHS 8.00 (+12.5% VAT),
 * TV-32 ×2 at GHS 2,500.00.
 */
export interface Till {
  base: string;
  db: Db;
  deviceId: string;
  cashier: UserRow;
  manager: UserRow;
  admin: UserRow;
  products: Record<'WATER-500' | 'SOAP-BAR' | 'TV-32', ProductRow>;
  /** The till's receipt printer (a fake one on port 9100 of this machine). */
  printer: FakePrinter;
}

export const PIN = { cashier: '1111', manager: '2222', admin: '3333' } as const;

function seed(): Omit<Till, 'base' | 'printer'> {
  const db = openDb(':memory:');
  const { device } = registerDevice(db, { storeId: 'store-e2e', name: 'TILL-E2E', model: 'browser' });
  const deviceId = device.device_id;
  const cashier = createUser(db, { deviceId, fullName: 'Ama Cashier', role: 'cashier', pin: PIN.cashier });
  const manager = createUser(db, { deviceId, fullName: 'Kofi Manager', role: 'manager', pin: PIN.manager });
  const admin = createUser(db, { deviceId, fullName: 'Esi Admin', role: 'admin', pin: PIN.admin });
  const supplier = createSupplier(db, { deviceId, name: 'Fake Wholesale Ltd' });
  const make = (sku: string, name: string, unitPrice: number, taxRateBp: number) =>
    createProduct(db, { deviceId, sku, name, unitPrice, costPrice: Math.round(unitPrice * 0.6), taxRateBp, lowStockThreshold: 1 });
  const products = {
    'WATER-500': make('WATER-500', 'Sachet Water 500ml', 150, 0),
    'SOAP-BAR': make('SOAP-BAR', 'Key Soap Bar', 800, 1250),
    'TV-32': make('TV-32', 'TV 32 inch', 250_000, 0),
  };
  receiveGoods(db, {
    deviceId,
    supplierId: supplier.supplier_id,
    receivedBy: manager.user_id,
    reference: 'GRN-E2E-1',
    lines: [
      { productId: products['WATER-500'].product_id, quantity: 50, unitCost: 90 },
      { productId: products['SOAP-BAR'].product_id, quantity: 10, unitCost: 480 },
      { productId: products['TV-32'].product_id, quantity: 2, unitCost: 150_000 },
    ],
  });
  // As if nothing was queued yet: `sync_rows` says of each row what was, and such a row isn't sent again.
  db.exec('DELETE FROM outbox; DELETE FROM sync_rows');
  return { db, deviceId, cashier, manager, admin, products };
}

/**
 * The till server's log for one test, written to till-server.log in the test's
 * output folder (kept with the trace when a test fails): every request when it
 * starts and when it ends (status, time), whatever the server prints, and each
 * shutdown step. A request with no end line is one the till never answered.
 */
function serverLog(file: string) {
  const started = Date.now();
  const write = (line: string) => appendFileSync(file, `+${String(Date.now() - started).padStart(6)}ms ${line}\n`);
  const methods = ['log', 'info', 'warn', 'error'] as const;
  const originals = methods.map((m) => console[m]);
  methods.forEach((m, i) => {
    console[m] = (...args: unknown[]) => {
      write(`console.${m} ${format(...args)}`);
      originals[i]!.apply(console, args);
    };
  });
  return {
    write,
    restore: () => methods.forEach((m, i) => (console[m] = originals[i]!)),
  };
}

/**
 * The brand pack the till runs with (src/ui/static/brands/<id>/). TILL_BRAND picks
 * it for a whole run; a test file can set its own with test.use({ tillBrand }).
 */
export const ACTIVE_BRAND = process.env.TILL_BRAND || 'stan-prestige-plus';

/** The active pack's brand.json, so tests expect whatever company is active. */
export function brandPack(id: string = ACTIVE_BRAND): { businessName: string; shortName: string; tagline?: string; address?: string; phones?: string[]; colours: Record<string, string>; logos?: { full?: string; mark?: string } } {
  return JSON.parse(readFileSync(`src/ui/static/brands/${id}/brand.json`, 'utf8'));
}

/** Connects a test's till to the office: the sync on this till's own database. */
export type ConnectShop = (db: Db, deviceId: string) => NonNullable<TillUiOptions['shop']>;

export const test = base.extend<{ till: Till; shiftOpen: boolean; tillBrand: string; officeDatabase: OfficeDatabase | undefined; connectShop: ConnectShop | undefined }>({
  tillBrand: [ACTIVE_BRAND, { option: true }],
  /** Whether the till's shift is open from the start (see openTill). */
  shiftOpen: [false, { option: true }],
  /** The database behind /office. The office tests put a stand-in here. */
  officeDatabase: [undefined, { option: true }],
  /** Unset: a till that isn't connected to the office. */
  connectShop: [undefined, { option: true }],
  /**
   * Test-only: TILL_UI=old runs the suite with the old till look, as a browser in
   * which somebody chose it. Otherwise no look is chosen, so the suite runs in what
   * every browser gets by itself: the new one. A choice already made in the browser
   * (e.g. `?ui=new`) is respected.
   */
  page: async ({ page }, use) => {
    const newUi = process.env.TILL_UI !== 'old';
    if (!newUi) {
      await page.addInitScript(() => {
        if (localStorage.getItem('till-ui') === null) localStorage.setItem('till-ui', 'old');
      });
    } else {
      await page.addInitScript(() => {
        // The suite clicks buttons that live in the side menu's longer sections, so it
        // runs as a till where "Show more" was opened (the till remembers that choice).
        if (localStorage.getItem('till-menu:*') === null) {
          localStorage.setItem('till-menu:*', JSON.stringify({ more: { records: true, admin: true, stock: true } }));
        }
      });
    }
    await use(page);
    // A run in the new look must really have shown it.
    if (newUi && page.url().startsWith('http')) {
      expect(await page.evaluate(() => (globalThis as any).document.documentElement.dataset.ui as string | undefined)).toBe('new');
    }
  },
  till: async ({ tillBrand, officeDatabase, connectShop, shiftOpen }, use, testInfo) => {
    const log = serverLog(testInfo.outputPath('till-server.log'));
    const seeded = seed();
    if (shiftOpen) openTill(seeded);
    const printer = await new FakePrinter().start();
    const printing = new PrintService(seeded.db, {
      shopName: 'Fake Shop',
      printers: { 'TILL-E2E': { type: 'network', host: '127.0.0.1', port: printer.port } },
    });
    const shop = connectShop?.(seeded.db, seeded.deviceId);
    await shop?.sync.syncNow();
    const handle: TillUiHandle = await startTillUi(seeded.db, { port: 0, deviceId: seeded.deviceId, printing, brand: tillBrand, office: officeDatabase, ...(shop ? { shop } : {}) });
    let next = 0;
    handle.server.on('request', (req, res) => {
      const id = (next += 1);
      const at = Date.now();
      log.write(`#${id} -> ${req.method} ${req.url}`);
      res.once('finish', () => log.write(`#${id} <- ${res.statusCode} ${req.method} ${req.url} (${Date.now() - at}ms)`));
      res.once('close', () => { if (!res.writableFinished) log.write(`#${id} xx closed before an answer: ${req.method} ${req.url}`); });
    });
    log.write(`till on port ${handle.port}, printer on port ${printer.port}`);
    try {
      await use({ ...seeded, printer, base: `http://127.0.0.1:${handle.port}` });
    } finally {
      log.write('shutdown: closing connections');
      // The browser may still hold keep-alive connections; drop them so close() returns.
      handle.server.closeAllConnections();
      await handle.close();
      log.write('shutdown: server closed');
      await printer.stop();
      log.write(`shutdown: printer stopped (${printer.jobs.length} jobs)`);
      log.restore();
    }
  },
});

export { expect };

/** Ama opens the till's shift, with an empty drawer: without one nothing is sold. `shiftOpen` does it for a whole file. */
export function openTill(till: Pick<Till, 'db' | 'deviceId' | 'cashier'>): void {
  openShift(till.db, { deviceId: till.deviceId, userId: till.cashier.user_id, openingFloat: 0 });
}

/** Record a sale directly through the domain, e.g. one dated in the past. */
export function domainSale(till: Till, cashierId: string, at: string): string {
  return checkout(till.db, {
    deviceId: till.deviceId,
    cashierId,
    at,
    lines: [{ productId: till.products['WATER-500'].product_id, quantity: 1 }],
  }).sale.sale_id;
}

export async function login(page: Page, till: Till, name: string, pin: string): Promise<void> {
  await page.goto(till.base);
  await selectByText(page, '#login-user', name);
  await page.fill('#login-pin', pin);
  await page.click('#login-form button[type=submit]');
  await expect(page.locator('#till-view')).toBeVisible();
}

/**
 * Open Manage at one of its forms: by the form's own tab in the new look, and with the
 * one Manage button in the old look, which shows them all. A tab under "Show more" counts.
 */
export async function openForm(page: Page, form: 'staff-form' | 'product-form' | 'stock-form' | 'cash-limit-form' | 'import-section' | 'backup-section'): Promise<void> {
  await expect(page.locator('#till-view')).toBeVisible();
  if (await page.locator('#manage-dialog').evaluate((dialog: any) => dialog.open)) await page.click('#manage-close');
  // A folded menu, as on a phone, has no tabs for the forms.
  const folded = page.locator('.brand-menu-button[aria-expanded="false"]');
  if ((await folded.count()) > 0) await folded.click();
  if (form === 'cash-limit-form' && (await page.locator('nav.till-menu').count()) > 0) await page.locator('nav.till-menu [data-page="settings"]').dispatchEvent('click');
  const own = page.locator(`:is(nav.till-menu, .till-page) [data-manage="${form}"]`);
  const button = (await own.count()) > 0 ? own : page.locator('#manage');
  await button.dispatchEvent('click');
  await expect(page.locator(`#${form}`)).toBeVisible();
}

/** Select the option of `selector` whose text contains `text` (waits for it to load). */
export async function selectByText(page: Page, selector: string, text: string): Promise<void> {
  const option = page.locator(`${selector} option`, { hasText: text });
  await expect(option).toHaveCount(1);
  await page.locator(selector).selectOption((await option.getAttribute('value'))!);
}

export async function apiToken(till: Till, userId: string, pin: string): Promise<string> {
  const response = await fetch(`${till.base}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ userId, pin }),
  });
  const body = (await response.json()) as { token: string };
  return body.token;
}

export async function api(
  till: Till,
  token: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; body: any }> {
  const response = await fetch(`${till.base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

export function count(db: Db, sql: string, ...params: string[]): number {
  return (db.prepare(sql).get(...params) as { n: number }).n;
}

export function onHand(till: Till, sku: keyof Till['products']): number {
  const row = till.db
    .prepare('SELECT quantity FROM stock_on_hand WHERE product_id = ?')
    .get(till.products[sku].product_id) as { quantity: number } | undefined;
  return row?.quantity ?? 0;
}

/** Add a product to the cart by clicking its catalog card. */
export async function addToCart(page: Page, name: string, times = 1): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    // A single payment follows the total: what a test types next has to come after this answer.
    const quoted = page.waitForResponse('**/api/quote');
    await page.locator('#catalog .product', { hasText: name }).click();
    await (await quoted).finished();
  }
}

/** Fill payment line `index` (0-based): method value, amount in GHS text, reference. */
export async function setPayment(page: Page, index: number, method: string, amount: string, reference = ''): Promise<void> {
  const row = page.locator('#payment-lines .payment-line').nth(index);
  await row.locator('select.pay-method').selectOption(method);
  await row.locator('input.pay-amount').fill(amount);
  if (reference) await row.locator('input.pay-ref').fill(reference);
}

export async function approveWith(page: Page, managerName: string, pin: string, reason: string): Promise<void> {
  const dialog = page.locator('#approval-dialog');
  await expect(dialog).toBeVisible();
  await selectByText(page, '#approval-user', managerName);
  await dialog.locator('#approval-pin').fill(pin);
  await dialog.locator('#approval-reason').fill(reason);
  await dialog.locator('#approval-submit').click();
}
