import type { Page } from '@playwright/test';
import { newUuid } from '../../src/domain/ids.ts';
import { Sealer } from '../../src/domain/sealed-payload.ts';
import { ShopSync } from '../../src/sync/shop-sync.ts';
import { FakeSupabase, SHOP_KEY } from '../helpers/fake-supabase.ts';
import { approveWith, count, expect, login, PIN, selectByText, test as base, type Till } from './fixture.ts';

/**
 * The till's pages with the office's data: hire purchase and payroll to read, customers to
 * type in after a manager's PIN, and the sync. What the server refuses is in
 * `shop-desk.test.ts`; this is what people see and press.
 */
const [YAA, KWEKU, NANA] = [newUuid(), newUuid(), newUuid()];
const contract = (more: object) => ({
  contract_id: newUuid(), product_name: 'TV 32 inch', brand: 'Nasco', quantity: 1, retail_price: 300_000, interest_amount: 90_000,
  total_amount: 390_000, duration_months: 12, form_signed_on: null, deposit_reversed: false, ...more,
});
const month = new Date().toISOString().slice(0, 7);
const deduction = (more: object) => ({ deduction_id: newUuid(), deduction_month: month, company: 'GES', amount: 32_500, ...more });

const test = base.extend<{ supabase: FakeSupabase }>({
  supabase: async ({}, use) => {
    const supabase = new FakeSupabase();
    supabase.copy = {
      contracts: [
        contract({ customer_id: KWEKU, full_name: 'Kweku Mensah', staff_number: '00777', phone: '0244000111', district_station: 'Accra', status: 'active', display_status: 'active', remaining_balance: 325_000, next_due_date: '2027-01-15', next_due_amount: 32_500 }),
        contract({ customer_id: YAA, full_name: 'Yaa Asante', staff_number: '00123', phone: '0244000222', district_station: 'Tamale', product_name: 'Fridge', status: 'defaulted', display_status: 'defaulted', remaining_balance: 390_000, next_due_date: '2026-10-15', next_due_amount: 32_500 }),
      ],
      payroll: [
        deduction({ customer_id: YAA, full_name: 'Yaa Asante', staff_number: '00123', due: 12_500, received_amount: 20_000, state: 'part_paid' }),
        deduction({ customer_id: KWEKU, full_name: 'Kweku Mensah', staff_number: '00777', due: 32_500, received_amount: 0, state: 'review' }),
        deduction({ customer_id: KWEKU, full_name: 'Kweku Mensah', staff_number: '00777', deduction_month: '2026-01', due: 0, received_amount: 32_500, state: 'paid' }),
        deduction({ customer_id: YAA, full_name: 'Yaa Asante', staff_number: '00123', deduction_month: '2026-01', due: 0, received_amount: 0, state: 'nothing_due' }),
      ],
      customers: [
        { customer_id: KWEKU, staff_number: '00777', full_name: 'Kweku Mensah', company: 'GES', phone: '*******111', is_active: true },
        { customer_id: NANA, staff_number: null, full_name: 'Nana Osei', company: null, phone: null, is_active: false },
        { customer_id: YAA, staff_number: '00123', full_name: 'Yaa Asante', company: 'GES', phone: '*******222', is_active: true },
      ],
      private: [{
        customer_id: YAA, ghana_card: 'GHA-*******89-0', has_district_station: true,
        witnesses: [{ witness_id: newUuid(), contract_id: null, full_name: 'K*** M***', phone: null, ghana_card: null, has_address: true, form_signed_on: '2026-12-20', form_checked_by: 'Kofi Manager' }],
      }],
      prices: [],
    };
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

const newLook = (page: Page) => page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
const menu = (page: Page) => page.locator('nav.till-menu');
const tab = (page: Page, name: string | RegExp) => menu(page).getByRole('button', { name, exact: true });
const content = (page: Page) => page.locator('.till-page');
const table = (page: Page, name: string) => content(page).getByRole('region', { name });
const rows = (page: Page, name: string) => table(page, name).locator('tbody tr');

async function open(page: Page, till: Till, name: string, pin: string, tabName?: string): Promise<void> {
  await newLook(page);
  await login(page, till, name, pin);
  if (tabName) {
    await tab(page, tabName).click();
    await expect(content(page).getByRole('heading', { level: 1 })).toHaveText(tabName);
  }
}

test('a manager reads the contracts, late ones first, with the columns of the paper form', async ({ page, till }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Hire purchase');
  await expect(content(page)).toContainText('2 contracts, GHS 7,150.00 still owed. 0 with a warning, 1 defaulted.');
  await expect(content(page)).toContainText(/As the office had it on \d+ \w{3} \d{4}, \d\d:\d\d/);
  await expect(table(page, 'Hire purchase contracts').locator('th')).toHaveText([
    'Name of staff', 'Staff no.', 'District / station', 'Telephone', 'Item', 'Brand', 'Qty', 'Unit price', 'Interest', 'Total amount', 'Duration',
    'Status', 'Still owed', 'Next due', 'Form signed',
  ]);
  await expect(rows(page, 'Hire purchase contracts').first()).toContainText('Yaa Asante');
  await expect(rows(page, 'Hire purchase contracts').first()).toContainText('Defaulted: two months late');
  await expect(rows(page, 'Hire purchase contracts').first()).toContainText('GHS 3,900.00');

  await content(page).getByLabel('Search').fill('kweku');
  await expect(rows(page, 'Hire purchase contracts')).toHaveCount(1);
  await expect(table(page, 'Hire purchase contracts').locator('a, button, input'), 'only to read').toHaveCount(0);
});

test('a manager reads the payroll deductions of each month', async ({ page, till }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Payroll deductions');
  await expect(rows(page, 'Due this month')).toHaveCount(2);
  await expect(rows(page, 'Due this month').filter({ hasText: 'Yaa' })).toContainText('Part paid');
  await expect(rows(page, 'Due this month').filter({ hasText: 'Kweku' })).toContainText('Needs a decision');
  await expect(content(page)).toContainText('GHS 450.00');
  await content(page).getByRole('combobox', { name: 'Month' }).selectOption({ label: 'Jan 2026' });
  await expect(rows(page, 'Due this month')).toHaveCount(2);
  await expect(rows(page, 'Due this month').filter({ hasText: 'Kweku' }).locator('td').last()).toHaveText('Paid');
  await expect(rows(page, 'Due this month').filter({ hasText: 'Yaa' }).locator('td').last()).toHaveText('Nothing due: already paid or waived');
  await expect(table(page, 'Due this month').locator('a, button, input')).toHaveCount(0);
});

test('a cashier has neither of those tabs, and nothing of them stays on the page after a manager logs out', async ({ page, till }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Hire purchase');
  await expect(content(page)).toContainText('Yaa Asante');
  await tab(page, 'Log out').click();
  await expect(page.locator('#login-view')).toBeVisible();
  expect(await page.content()).not.toContain('Yaa Asante');

  await selectByText(page, '#login-user', 'Ama Cashier');
  await page.fill('#login-pin', PIN.cashier);
  await page.click('#login-form button[type=submit]');
  await expect(tab(page, 'Customers')).toBeVisible();
  await expect(tab(page, 'Hire purchase')).toHaveCount(0);
  await expect(tab(page, 'Payroll deductions')).toHaveCount(0);
});

test('a cashier types in a customer after a manager\'s PIN, and then sees only masks', async ({ page, till, supabase }) => {
  await open(page, till, 'Ama Cashier', PIN.cashier, 'Customers');
  await expect(rows(page, 'Customers').filter({ hasText: 'Yaa Asante' })).toContainText('GHA-*******89-0');
  await expect(rows(page, 'Customers').filter({ hasText: 'Yaa Asante' })).toContainText('K*** M***, form signed 20 Dec 2026');
  await expect(rows(page, 'Customers').filter({ hasText: 'Nana Osei' })).toContainText('No new contracts');

  // Without a manager there is no form.
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await page.click('#approval-cancel');
  await expect(rows(page, 'Customers')).toHaveCount(3);
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await approveWith(page, 'Kofi Manager', '0000', 'new customer');
  await expect(page.locator('#approval-error')).toHaveText('Manager PIN not accepted.');
  await approveWith(page, 'Kofi Manager', PIN.manager, 'new customer');

  await expect(content(page).getByRole('heading', { level: 1 })).toHaveText('New customer');
  await content(page).getByLabel('Customer\'s name').fill('Efua Sarpong');
  await content(page).getByLabel('Staff number').fill('00888');
  await content(page).getByLabel('Customer\'s telephone').fill('0209998887');
  await content(page).getByLabel('Customer\'s Ghana card no.').fill('12');
  await content(page).getByLabel('District / station').fill('Kumasi');
  await content(page).getByLabel('Witness\'s name').fill('Kojo Baah');
  await content(page).getByLabel('Digital address / house no.').fill('AK-039-5028');

  // A mistake costs nothing: what was typed stays, and nobody has to approve it again.
  await content(page).getByRole('button', { name: 'Save' }).click();
  await expect(content(page).getByRole('alert')).toContainText('like GHA-123456789-0');
  await content(page).getByLabel('Customer\'s Ghana card no.').fill('gha 999888777 6');
  await content(page).getByRole('button', { name: 'Save' }).click();

  await expect(content(page).getByRole('status')).toContainText('Efua Sarpong is saved.');
  const row = rows(page, 'Customers').filter({ hasText: 'Efua Sarpong' });
  await expect(row).toContainText('GHA-*******77-6');
  await expect(row).toContainText('K*** B***');
  expect(await page.content()).not.toMatch(/999888777|0209998887|AK-039-5028|Kojo Baah/);
  await expect.poll(() => supabase.savedOf('hp.witness_saved').length).toBe(1);
  expect(supabase.savedOf('customer.added')[0]!.payload).toMatchObject({ fullName: 'Efua Sarpong', enteredBy: till.cashier.user_id, approvedBy: till.manager.user_id });

  // Once the office's copy has them, the till forgets what was typed. The list still shows the masks.
  await expect.poll(() => count(till.db, "SELECT COUNT(*) AS n FROM outbox WHERE aggregate_type = 'customer' AND payload <> '{}'")).toBe(0);
  await tab(page, 'Customers').click();
  await expect(row).toContainText('GHA-*******77-6');
  await expect(row).toContainText('K*** B***');
});

test('details for somebody who is in the list: a manager needs no PIN, and nothing typed is lost while the menu changes', async ({ page, till, supabase }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Customers');
  await content(page).getByLabel('Search').fill('kweku');
  await content(page).getByRole('button', { name: 'Add details: Kweku Mensah' }).click();
  await expect(content(page).getByRole('heading', { level: 1 })).toHaveText('Kweku Mensah');
  await expect(content(page).getByLabel('Customer\'s name')).toHaveCount(0);
  await content(page).getByLabel('District / station').fill('Ho');
  await page.getByRole('button', { name: 'Main menu' }).click();
  await expect(content(page).getByLabel('District / station')).toHaveValue('Ho');
  await content(page).getByRole('button', { name: 'Save' }).click();
  await expect(content(page).getByRole('status')).toContainText('Kweku Mensah is saved.');
  await expect.poll(() => supabase.savedOf('customer.private_saved').map((event) => event.payload.districtStation)).toEqual(['Ho']);
  expect(supabase.savedOf('hp.witness_saved')).toEqual([]);
});

test('an answer that got lost: pressing again finds out, and the customer is saved once', async ({ page, till, supabase }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Customers');
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await content(page).getByLabel('Customer\'s name').fill('Efua Sarpong');
  let calls = 0;
  await page.route('**/api/shop/customers', async (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    calls += 1;
    if (calls > 1) return route.fallback();
    await route.fetch();
    await route.abort();
  });
  await content(page).getByRole('button', { name: 'Save' }).click();
  await expect(content(page).getByRole('alert')).toContainText('It isn\'t known yet whether this was saved.');
  await expect(content(page).getByLabel('Customer\'s name')).toBeDisabled();
  await content(page).getByRole('button', { name: 'Ask again' }).click();
  await expect(content(page).getByRole('status')).toContainText('Efua Sarpong is saved.');
  await expect(rows(page, 'Customers').filter({ hasText: 'Efua Sarpong' })).toHaveCount(1);
  await expect.poll(() => supabase.savedOf('customer.added').length).toBe(1);
});

test('somebody who opens another tab while a customer is being saved finds them in the list', async ({ page, till }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Customers');
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await content(page).getByLabel('Customer\'s name').fill('Efua Sarpong');
  let letGo = () => {};
  const held = new Promise<void>((done) => { letGo = done; });
  await page.route('**/api/shop/customers', async (route) => {
    if (route.request().method() === 'POST') await held;
    await route.fallback();
  });
  await content(page).getByRole('button', { name: 'Save' }).click();
  await tab(page, 'Hire purchase').click();
  await tab(page, 'Customers').click();
  // A list from before the answer doesn't have this customer, and then somebody types them in again.
  await expect(content(page)).toContainText('Loading…');
  letGo();
  await expect(rows(page, 'Customers').filter({ hasText: 'Efua Sarpong' })).toHaveCount(1);
});

test('a refusal after a lost answer is an answer: the form can be put right', async ({ page, till, supabase }) => {
  await open(page, till, 'Kofi Manager', PIN.manager, 'Customers');
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await content(page).getByLabel('Customer\'s name').fill('Efua Sarpong');
  await content(page).getByLabel('Staff number').fill('777'); // that is Kweku's
  let calls = 0;
  await page.route('**/api/shop/customers', (route) => {
    if (route.request().method() !== 'POST') return route.fallback();
    calls += 1;
    return calls === 1 ? route.abort() : route.fallback();
  });
  await content(page).getByRole('button', { name: 'Save' }).click();
  await content(page).getByRole('button', { name: 'Ask again' }).click();
  await expect(content(page).getByRole('alert')).toHaveText('Staff number 00777 is Kweku Mensah. Open that customer in the list instead.');
  await content(page).getByLabel('Staff number').fill('00888');
  await content(page).getByRole('button', { name: 'Save' }).click();
  await expect(content(page).getByRole('status')).toContainText('Efua Sarpong is saved.');
  await expect.poll(() => supabase.savedOf('customer.added').length).toBe(1);
});

test('everybody sees when the till last synced; what the office refused is for managers, who can try it again', async ({ page, till, supabase }) => {
  await open(page, till, 'Ama Cashier', PIN.cashier);
  await expect(menu(page).getByText(/^Last synced \d\d:\d\d$/)).toBeVisible();
  await expect(menu(page).getByRole('button', { name: /^Last synced/ })).toHaveCount(0);
  await tab(page, 'Log out').click();

  supabase.judge = (event) => (event.eventType === 'customer.added' ? { status: 'refused', reason: 'staff number 00888 already belongs to a customer' } : undefined);
  await selectByText(page, '#login-user', 'Kofi Manager');
  await page.fill('#login-pin', PIN.manager);
  await page.click('#login-form button[type=submit]');
  await tab(page, 'Customers').click();
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await content(page).getByLabel('Customer\'s name').fill('Efua Sarpong');
  await content(page).getByRole('button', { name: 'Save' }).click();
  await expect(rows(page, 'Customers').filter({ hasText: 'Efua Sarpong' })).toContainText('Waiting to be sent');

  await tab(page, /^Last synced/).click();
  await expect(content(page).getByRole('heading', { level: 1 })).toHaveText('Sync with the office');
  await expect(rows(page, 'Not in the office yet')).toHaveCount(1);
  await expect(rows(page, 'Not in the office yet')).toContainText('New customer: Efua Sarpong');
  await expect(rows(page, 'Not in the office yet')).toContainText('staff number 00888 already belongs to a customer');
  await expect(tab(page, /^Last synced \d\d:\d\d · 1 to check$/)).toHaveClass(/is-late/);

  supabase.judge = () => undefined;
  await content(page).getByRole('button', { name: 'Try again now' }).click();
  await expect(content(page)).toContainText('Everything is in the office.');
  await expect(tab(page, /^Last synced \d\d:\d\d$/)).not.toHaveClass(/is-late/);
});

test('customer details that the office refuses can be taken out, after a question', async ({ page, till, supabase }) => {
  supabase.judge = () => ({ status: 'refused', reason: 'no' });
  await open(page, till, 'Kofi Manager', PIN.manager, 'Customers');
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await content(page).getByLabel('Customer\'s name').fill('Efua Sarpong');
  await content(page).getByRole('button', { name: 'Save' }).click();
  await expect(content(page).getByRole('status')).toBeVisible();
  await tab(page, /synced/).click();
  const remove = content(page).getByRole('button', { name: 'Take out: New customer: Efua Sarpong' });
  await remove.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Go back' }).click();
  await expect(rows(page, 'Not in the office yet')).toHaveCount(1);
  await remove.click();
  await page.getByRole('dialog').getByRole('button', { name: 'Take out' }).click();
  await expect(content(page)).toContainText('Everything is in the office.');
  await tab(page, 'Customers').click();
  await expect(rows(page, 'Customers')).toHaveCount(3);
});

test('without internet the till says so, and the line stands out after an hour', async ({ page, till, supabase }) => {
  await supabase.stop();
  await page.clock.install({ time: new Date(Date.now() + 2 * 3_600_000) });
  await open(page, till, 'Kofi Manager', PIN.manager);
  await expect(tab(page, /^Last synced/)).toHaveClass(/is-late/);
  await tab(page, /^Last synced/).click();
  await content(page).getByRole('button', { name: 'Try again now' }).click();
  await expect(content(page).getByRole('alert')).not.toBeEmpty();
  // The lists stay readable, with the time they are from.
  await tab(page, 'Hire purchase').click();
  await expect(rows(page, 'Hire purchase contracts')).toHaveCount(2);
});

test('on a phone 360 px wide every page fits: only a table scrolls sideways', async ({ page, till }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await newLook(page);
  await login(page, till, 'Kofi Manager', PIN.manager);
  const open = page.getByRole('button', { name: 'Main menu' });
  const fits = async () => expect(await page.evaluate<number>('document.documentElement.scrollWidth')).toBe(360);
  for (const name of ['Hire purchase', 'Payroll deductions', 'Customers', /synced/]) {
    await open.click();
    await tab(page, name).click();
    await expect(content(page).getByRole('region').first().or(content(page).getByText('Everything is in the office.'))).toBeVisible();
    await fits();
  }
  await open.click();
  await tab(page, 'Customers').click();
  await content(page).getByRole('button', { name: 'New customer' }).click();
  await expect(content(page).getByLabel('Customer\'s name')).toBeVisible();
  await fits();
});
