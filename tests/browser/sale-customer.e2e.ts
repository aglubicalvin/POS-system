import type { Page } from '@playwright/test';
import { newUuid } from '../../src/domain/ids.ts';
import { Sealer } from '../../src/domain/sealed-payload.ts';
import { ShopSync } from '../../src/sync/shop-sync.ts';
import { FakeSupabase, SHOP_KEY } from '../helpers/fake-supabase.ts';
import { addToCart, count, expect, login, PIN, setPayment, test as base, type Till } from './fixture.ts';

/**
 * The customer on the Sell page and in the sales history. What the server keeps and refuses is
 * in `sale-customer.test.ts`; this is what people see and press. All data is fake.
 */
const test = base.extend<{ supabase: FakeSupabase }>({
  supabase: async ({}, use) => {
    const supabase = new FakeSupabase();
    supabase.copy.customers = [{ customer_id: newUuid(), staff_number: '00123', full_name: 'Esi Addo', company: 'GES', phone: '*******456', is_active: true }];
    await supabase.start();
    await use(supabase);
    await supabase.stop();
  },
  connectShop: async ({ supabase }, use) => {
    await use((db, deviceId) => {
      const sealer = new Sealer(SHOP_KEY);
      return { sync: new ShopSync(db, supabase.client(), { deviceId, sealer }), sealer };
    });
  },
});
test.use({ shiftOpen: true });

const SOAP = 'Key Soap Bar';
const box = (page: Page) => page.locator('#sale-customer');
const name = (page: Page) => box(page).getByLabel('Customer (optional)', { exact: true });
const phone = (page: Page) => box(page).getByLabel('Telephone (optional)', { exact: true });
const receipt = (page: Page) => page.locator('#receipt');
const customers = (till: Till) => count(till.db, 'SELECT COUNT(*) AS n FROM shop_customers');
const sales = (till: Till) => count(till.db, "SELECT COUNT(*) AS n FROM sales WHERE kind = 'sale'");

/** `number`: whose the receipt must be; null: nobody's. */
async function sell(page: Page, number?: string | null): Promise<void> {
  await page.click('#checkout');
  await expect(receipt(page)).toBeVisible();
  if (number) await expect(page.locator('#receipt-customer')).toHaveText(`Customer ${number}`);
  if (number === null) await expect(page.locator('#receipt-customer')).toBeHidden();
  await page.click('#receipt-close');
}

test('Ama buys soap and pays cash: she gets a number, and the next customer starts empty', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await name(page).fill('Ama');
  await phone(page).fill('0244000111');
  await expect(box(page)).toContainText('New customer');
  await sell(page, 'C-0002');
  await expect(name(page)).toHaveValue('');
  await expect(phone(page)).toHaveCount(0);

  await addToCart(page, SOAP); // somebody who gives no name
  await sell(page, null);
  expect([sales(till), customers(till)]).toEqual([2, 2]);
});

test('somebody who comes back is chosen from the list and keeps the number', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  for (const number of ['0244000111', '0209999222']) {
    await addToCart(page, SOAP);
    await name(page).fill('Ama');
    await phone(page).fill(number);
    await sell(page);
  }
  await addToCart(page, SOAP);
  await name(page).fill('ama');
  await expect(box(page).getByRole('button')).toHaveText([/Ama.*C-0002.*111/, /Ama.*C-0003.*222/]);
  await box(page).getByRole('button', { name: /C-0003/ }).click();
  await expect(box(page)).toContainText('Ama, C-0003');
  await expect(name(page)).toHaveCount(0);
  await box(page).getByRole('button', { name: 'Take the customer off' }).click();
  await expect(name(page)).toBeFocused();
  await name(page).fill('0244000111');
  await box(page).getByRole('button', { name: /C-0002/ }).click();
  await sell(page, 'C-0002');
  expect(customers(till)).toBe(3);
});

test('a telephone or a number alone makes no customer: the till asks for the name', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  for (const text of ['0244 999 888', 'C-0099', 'C 0099']) {
    await name(page).fill(text);
    await expect(phone(page)).toHaveCount(0);
    await page.click('#checkout');
    await expect(page.locator('#checkout-error')).toHaveText("Choose the customer from the list, type their name, or empty the Customer box.");
  }
  expect([sales(till), customers(till)]).toEqual([0, 1]);
  await name(page).fill('');
  await sell(page, null);
});

test('a lost answer makes one sale and one customer; another customer in the box is asked about', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await name(page).fill('Ama');
  await page.route('**/api/checkout/settle', (route) => route.abort('connectionrefused'));
  await page.route('**/api/checkout', async (route) => {
    await route.fetch();
    await route.abort('connectionreset');
  }, { times: 1 });
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toContainText("isn't known whether the last sale was saved");
  await page.unroute('**/api/checkout/settle');
  await name(page).fill('Casey'); // the next customer, with the same goods
  await page.click('#checkout');
  await expect(page.locator('#open-sale')).toBeVisible();
  await page.click('#open-sale-keep');
  await expect(name(page)).toHaveValue('Casey');
  await sell(page, 'C-0003');
  expect([sales(till), customers(till)]).toEqual([2, 3]);
});

test('voiding the cart and a new login both empty the box', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await name(page).fill('Ama');
  page.once('dialog', (dialog) => dialog.accept());
  await page.click('#void-cart');
  await expect(name(page)).toHaveValue('');
  await name(page).fill('Casey');
  await page.click('#logout');
  await login(page, till, 'Kofi Manager', PIN.manager);
  await expect(name(page)).toHaveValue('');
});

test('on a phone the box fits, and the names are only text', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await name(page).fill('<b>Ama</b> Mensah-Boateng of Tamale');
  await sell(page);
  await addToCart(page, SOAP);
  await name(page).fill('mensah');
  await expect(box(page).getByRole('button')).toContainText('<b>Ama</b>');
  for (const part of await box(page).locator('*').all()) {
    const at = (await part.boundingBox())!;
    expect(at.x + at.width).toBeLessThanOrEqual(360);
  }
});

test('the sales history shows who bought what and how they paid, and finds a customer', async ({ page, till }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  for (const [who, method] of [['Ama', 'cash'], ['Casey', 'card'], ['', 'cash']] as const) {
    await addToCart(page, SOAP);
    if (method === 'card') await setPayment(page, 0, 'card', await page.locator('.pay-amount').inputValue(), `SLIP-${who}`);
    if (who) await name(page).fill(who);
    await sell(page);
  }
  await page.locator('nav.till-menu').getByRole('button', { name: 'Sales history', exact: true }).click();
  const list = page.locator('.till-page');
  const rows = list.locator('tbody tr');
  await expect(list).toContainText('2 different customers, and 1 sale without a name');
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(0)).toContainText('Walk-in');
  await expect(rows.nth(1)).toContainText('Casey');
  await expect(rows.nth(1)).toContainText('C-0003');
  await expect(rows.nth(1)).toContainText(`1 × ${SOAP}`);
  await expect(rows.nth(1)).toContainText('Card');
  await list.getByLabel('Customer', { exact: true }).fill('C-0002');
  await list.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Ama');
  expect(await list.getByRole('region', { name: 'Sales', exact: true }).evaluate((node: any) => node.scrollWidth - node.clientWidth)).toBe(0);
});

test('the sales history fits a till screen with a wide font and a long name, and cuts nothing off on a phone', async ({ page, till }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, SOAP);
  await name(page).fill('Akosua Serwaa Owusu-Ansah');
  await sell(page);
  await page.locator('nav.till-menu').getByRole('button', { name: 'Sales history', exact: true }).click();
  await page.addStyleTag({ content: '* { font-family: Verdana, "DejaVu Sans" !important }' });
  const list = page.getByRole('region', { name: 'Sales', exact: true });
  await expect(list.locator('th')).toHaveText(['Time and receipt', 'Customer', 'Items', 'Total', 'Paid by', 'Received', 'Cashier']);
  const cutOff = () => list.locator('td, td *').evaluateAll((all: any[]) => all.filter((each) => each.scrollWidth > each.clientWidth + 1 && each.clientWidth > 0).map((each) => each.textContent));
  const idLines = () => list.getByText('C-0002', { exact: true }).evaluate((node: any) => { const range = node.ownerDocument.createRange(); range.selectNodeContents(node); return range.getClientRects().length; });
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(list.locator('tbody tr')).toContainText('Akosua Serwaa Owusu-Ansah');
    expect(await cutOff(), `${width} px`).toEqual([]);
    expect(await idLines(), 'the ID stays on one line').toBe(1);
    expect(await page.evaluate<number>('document.documentElement.scrollWidth'), 'the page itself').toBe(width);
    if (width === 1280) expect(await list.evaluate((node: any) => node.scrollWidth - node.clientWidth)).toBe(0);
  }
  // The table itself scrolls on a phone, up to its last column.
  await list.evaluate((node: any) => node.scrollTo(node.scrollWidth, 0));
  await expect(list.locator('td').last()).toBeInViewport({ ratio: 0.99 }); // its edge falls between two pixels
});

test('no request has a typed name or telephone in its address', async ({ page, till }) => {
  await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
  const addresses: string[] = [];
  page.on('request', (request) => addresses.push(decodeURIComponent(request.url().replaceAll('+', ' '))));
  const open = (tab: string) => page.locator('nav.till-menu').getByRole('button', { name: tab, exact: true }).click();
  await login(page, till, 'Kofi Manager', PIN.manager);

  // At Sell: looking somebody up, and somebody new.
  await addToCart(page, SOAP);
  await name(page).fill('0244000111');
  await expect.poll(() => addresses.some((each) => each.endsWith('/api/shop/customers/find'))).toBe(true);
  await name(page).fill('Akosua Serwaa');
  await phone(page).fill('0244000111');
  await sell(page);

  const list = page.locator('.till-page');
  await open('Sales history');
  await expect(list.locator('tbody tr')).toHaveCount(1);
  for (const typed of ['Akosua', '0244000111', '0209999222']) {
    await list.getByLabel('Customer', { exact: true }).fill(typed);
    await list.getByRole('button', { name: 'Search', exact: true }).click();
    await expect(list.locator('tbody tr')).toHaveText(typed === '0209999222' ? 'No sales match.' : /Akosua Serwaa/);
  }
  for (const tab of ['Customers', 'Hire purchase']) {
    await open(tab);
    await list.getByLabel('Search', { exact: true }).fill('Akosua');
    await list.getByLabel('Search', { exact: true }).fill('0244000111');
  }
  expect(addresses.length).toBeGreaterThan(10);
  // The port and a sale's own ID are random, and may hold any digits by chance.
  const read = addresses.map((each) => each.replace(/^https?:\/\/[^/]+/, '').replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi, 'ID'));
  expect(read.filter((each) => /akosua|serwaa|0244|000111|0209|999222/i.test(each))).toEqual([]);
});

base.describe('a till without a shop key', () => {
  base.use({ shiftOpen: true });
  base('has no box, and sells as before', async ({ page, till }) => {
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await addToCart(page, SOAP);
    await expect(box(page)).toBeHidden();
    await page.click('#checkout');
    await expect(receipt(page)).toBeVisible();
  });
});
