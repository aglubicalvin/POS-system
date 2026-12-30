import { readdirSync, readFileSync } from 'node:fs';
import type { Page } from '@playwright/test';
import { newProjectSql } from '../../scripts/new-project-sql.ts';
import { newUuid } from '../../src/domain/ids.ts';
import { Sealer } from '../../src/domain/sealed-payload.ts';
import { ShopClient } from '../../src/sync/shop-client.ts';
import { ShopSync } from '../../src/sync/shop-sync.ts';
import { addToCart, expect, login, openTill, PIN, test as base, type Till } from '../browser/fixture.ts';
import { heading } from '../browser/office-fixture.ts';
import { api, owner, person, publicKey, table, url, type Person } from './project.ts';

/**
 * The office pages, the till's sync and the access rules against a real Supabase: what the
 * stand-ins in `tests/helpers` and the server tests can't show. One story, in order, with the
 * two contracts that the owner approved. All people are invented.
 */
let [admin, manager, cashier]: Person[] = [];
let shopKey = '';
/** Today a month ago, or the last day of that month: the first instalment is then due this month. */
const START = (() => {
  const now = new Date();
  const lastDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).getUTCDate();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1, Math.min(now.getUTCDate(), lastDay))).toISOString().slice(0, 10);
})();
const MONTH = new Date().toISOString().slice(0, 7);

const test = base.extend({
  officeDatabase: async ({}, use) => use({ url, publicKey }),
});
test.describe.configure({ mode: 'serial' });

async function office(page: Page, till: Till, who: Person, hash = ''): Promise<void> {
  await page.goto(`${till.base}/office${hash}`);
  await page.getByLabel('E-mail').fill(who.email);
  await page.getByLabel('Password').fill(who.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { level: 1 })).not.toHaveText('');
}
const sure = (page: Page, button: string) => page.getByRole('dialog').getByRole('button', { name: button }).click();

test('one paste sets up an empty project: all of it or nothing, and once', async () => {
  // As the SQL Editor sends it: everything in one go. With something in the way of a file in the
  // middle, nothing may be left, or the second try would fail too.
  await owner('create function public.shop_today() returns date language sql as $$ select current_date $$');
  await expect(owner(newProjectSql('.'))).rejects.toThrow('0011 hire_purchase_rules');
  await owner('drop function public.shop_today()');
  await owner(newProjectSql('.'));
  // The history holds every file as it is in the repository.
  const migrations = readdirSync('supabase/migrations').filter((file) => !file.endsWith('.rollback.sql')).sort();
  const files = ['server/src/main/resources/db/schema.sql', ...migrations.map((file) => `supabase/migrations/${file}`)];
  const history = await owner('select statements from supabase_migrations.schema_migrations order by version');
  expect(history.map((row) => row.statements)).toEqual(files.map((file) => [readFileSync(file, 'utf8').replaceAll('\r\n', '\n')]));
  await expect(owner(newProjectSql('.'))).rejects.toThrow('nothing was changed');
  // The API needs a moment to see the new tables. Until then it answers "not found".
  await owner("notify pgrst, 'reload schema'");
  await expect.poll(async () => (await api(null, 'customers?limit=1')).status, { timeout: 30_000 }).toBe(401);
});

test('the check in SETUP.md finds nothing open after every migration', async () => {
  const check = [...readFileSync('SETUP.md', 'utf8').replaceAll('\r\n', '\n').matchAll(/```sql\n([\s\S]*?)```/g)]
    .map(([, sql]) => sql!).filter((sql) => sql.includes('has_any_column_privilege'));
  expect(check).toHaveLength(1);
  expect(await owner(check[0]!)).toEqual([]);
  [admin, manager, cashier] = [await person('Ama Admin', 'admin'), await person('Kofi Manager', 'manager'), await person('Esi Cashier', 'cashier')];
});

test('a day at the tills arrives once, with the till\'s own books', async () => {
  const key = await api(admin!, 'rpc/admin_create_shop_key', { p_request_id: newUuid(), p_shop_name: 'A day' });
  expect(key).toEqual({ status: 200, body: expect.any(String) });
  // With codes of its own: the till of the last test sells some of the same goods.
  const day = JSON.parse(readFileSync('contract/shop-records.json', 'utf8').replace(/"(WATER-500|SOAP-BAR|MILO-400)"/g, '"DAY-$1"'));
  const client = new ShopClient({ url, publicKey, shopKey: String(key.body) });
  for (const status of ['applied', 'duplicate']) {
    for (let from = 0; from < day.records.length; from += 50) {
      const records = day.records.slice(from, from + 50);
      const { results } = await client.push(records, AbortSignal.timeout(20_000));
      expect(results.map((result) => [result.eventId, result.status])).toEqual(records.map((record: { eventId: string }) => [record.eventId, status]));
    }
  }
  const books = {
    sales: `select kind, status, count(*), sum(subtotal), sum(discount_total), sum(tax_total), sum(total)
              from public.sales group by kind, status order by kind collate "C", status collate "C"`,
    items: `select s.kind, sum(i.quantity), sum(i.tax), sum(i.line_total)
              from public.sale_items i join public.sales s using (sale_id) group by s.kind order by s.kind collate "C"`,
    payments: `select method, status, count(*), sum(amount)
                 from public.payments group by method, status order by method collate "C", status collate "C"`,
    stock: 'select product_id, quantity from public.stock_on_hand order by product_id collate "C"',
    buyers: `select c.full_name, c.phone, count(*), sum(s.total)
               from public.sales s join public.customers c on c.customer_id::text = s.customer_ref group by 1, 2`,
    people: `select c.full_name, c.staff_number, p.ghana_card, p.district_station, w.full_name as witness, w.address, w.form_signed_on::text, w.form_checked_by
               from public.customers c join public.customer_private_details p using (customer_id) join public.hire_purchase_witnesses w using (customer_id)`,
  };
  for (const [what, sql] of Object.entries(books)) expect(await table(sql), what).toEqual(day.books[what].map((row: object) => Object.values(row).map(String)));
});

test('an admin sets the rate and makes the two contracts of the rehearsal', async ({ page, till }) => {
  await owner(`insert into public.products (product_id, device_id, sku, name, unit_price, tax_rate_bp, created_at, updated_at)
    values (gen_random_uuid()::text, 'office', 'HP-TV', 'TV 32 inch', 300000, 0, now(), now()),
           (gen_random_uuid()::text, 'office', 'HP-TV-VAT', 'TV with VAT', 300000, 2000, now(), now())`);
  await owner("insert into public.stock_on_hand (product_id, quantity, updated_at) select product_id, 5, now() from public.products where device_id = 'office'");
  await office(page, till, admin!, '#settings');
  await page.getByLabel('Percent a month').fill('2.5');
  await page.getByRole('button', { name: 'Save the rate' }).click();
  await sure(page, 'Use this rate');
  await expect(page.getByText('New contracts now pay 2.5% a month.')).toBeVisible();
  await page.getByLabel('Name of the shop').fill('Main shop');
  await page.getByRole('button', { name: 'Make a key' }).click();
  shopKey = /shop_[\w-]+/.exec(await page.getByRole('dialog').innerText())![0];
  await page.getByRole('button', { name: 'I have it' }).click();
  // The closing window reloads the page that is open by then. Going on before that would empty the next form.
  // The office page still has that fault: a late reload can empty a form somebody is typing in. This wait doesn't fix it.
  await expect(page.getByText('Main shop has a key.')).toBeVisible();

  const contracts = [
    { name: 'Kofi Boateng', staff: 'S-100', item: 'TV 32 inch · HP-TV · GHS 3,000.00', deposit: '', figures: ['GHS 900.00', 'GHS 3,900.00'], plan: '12 × GHS 325.00.' },
    { name: 'Esi Mensah', staff: 'S-200', item: 'TV with VAT · HP-TV-VAT · GHS 3,000.00', deposit: '500', figures: ['GHS 600.00', 'GHS 900.00', 'GHS 4,500.00', 'GHS 4,000.00'], plan: '11 × GHS 333.33, then GHS 333.37.' },
  ];
  for (const { name, staff, item, deposit, figures, plan } of contracts) {
    await page.goto(`${till.base}/office#customer/new`);
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByLabel('Staff number').fill(staff);
    await page.getByRole('button', { name: 'Add the customer' }).click();
    await expect(page.getByText(`${name} is saved.`)).toBeVisible();
    await page.getByRole('link', { name: 'New contract' }).click();
    await expect(page.getByLabel('Customer')).toHaveValue(`${name} · ${staff}`);
    await page.getByLabel('Item').fill(item);
    await page.getByLabel('Months').fill('12');
    await page.getByLabel('Start').fill(START);
    if (deposit) await page.getByLabel('Deposit in GHS').fill(deposit);
    await expect(page.getByText(plan)).toBeVisible();
    for (const figure of figures) await expect(page.locator('.office-figures')).toContainText(figure);
    await page.getByRole('button', { name: 'Make the contract' }).click();
    await sure(page, 'Make the contract');
    await expect(page.getByText(`The contract for ${name} is saved.`)).toBeVisible();
  }
  expect(await table(`select c.full_name, x.interest_amount, x.tax_amount, x.total_amount, x.remaining_balance,
      (select sum(p.amount) from public.hire_purchase_payments p where p.contract_id = x.contract_id and p.installment_no > 0)
    from public.hire_purchase_contracts x join public.customers c using (customer_id) order by c.staff_number`)).toEqual([
    ['Kofi Boateng', '90000', '0', '390000', '390000', '390000'],
    ['Esi Mensah', '90000', '60000', '450000', '400000', '400000'],
  ]);
});

test('money that came in is recorded once, needs its number, and can be reversed', async ({ page, till }) => {
  await office(page, till, admin!, '');
  await page.getByRole('link', { name: 'Kofi Boateng' }).first().click();
  const record = page.getByRole('button', { name: 'Record the payment' });
  await page.getByLabel('Amount in GHS').fill('100');
  await record.first().click();
  await sure(page, 'Record the payment');
  const received = page.getByRole('region', { name: 'Money received' });
  await expect(received).toContainText('GHS 100.00');

  for (const answer of ['GHS 50.00 from Kofi Boateng is recorded.', 'Transaction number MM-1 is already on another payment']) {
    await page.getByLabel('Amount in GHS').fill('50');
    await page.getByLabel('Paid by').selectOption({ label: 'Mobile money' });
    await page.getByLabel('Transaction number').fill('MM-1');
    await page.getByLabel('I have seen this money in the account').check();
    await record.first().click();
    await sure(page, 'Record the payment');
    await expect(page.getByText(answer).first()).toBeVisible();
  }
  await received.getByRole('button', { name: 'Reverse GHS 100.00' }).click();
  await page.getByRole('dialog').getByLabel('Why').fill('Typed in twice');
  await sure(page, 'Reverse it');
  await expect(received).toContainText('Reversed, not counted: Typed in twice');
  expect(await table('select remaining_balance from public.hire_purchase_contracts order by total_amount limit 1')).toEqual([['385000']]);
});

test('a payroll report counts once, becomes money with its transfer, and can be taken back', async ({ page, till }) => {
  const file = { name: 'report.csv', mimeType: 'text/csv', buffer: Buffer.from('Staff No,Name,Amount\nS-200,Esi Mensah,333.33\nS-999,Nobody Known,50.00\n') };
  await office(page, till, admin!, `#payroll/${MONTH}`);
  await page.locator('input[type=file]').setInputFiles(file);
  await expect(page.getByText('Matches: 1 line, GHS 333.33. Needs a decision: 1 line.')).toBeVisible();
  await page.getByRole('button', { name: 'Import this report' }).click();
  await sure(page, 'Import it');
  await expect(page.getByText('report.csv is imported.')).toBeVisible();
  await page.locator('input[type=file]').setInputFiles(file);
  await expect(page.getByText('Imported before, and left as it is: 2 lines.')).toBeVisible();
  await page.getByRole('button', { name: 'Import this report' }).click();
  await expect(page.getByText('Everything in this file was imported before.')).toBeVisible();
  expect(await table('select staff_number, amount, state from public.payroll_report_lines order by staff_number')).toEqual([
    ['S-200', '33333', 'matched'], ['S-999', '5000', 'review'],
  ]);
  const owed = () => table('select remaining_balance from public.hire_purchase_contracts order by total_amount desc limit 1');
  expect(await owed(), 'a report is not money yet').toEqual([['400000']]);
  await page.getByLabel('Bank\'s transaction number').fill('TR-1');
  await page.getByLabel('Whole transfer in GHS').fill('333.33');
  await page.getByLabel('I have seen this money in the account').check();
  await page.getByRole('button', { name: 'Record this money' }).click();
  await sure(page, 'Record this money');
  await expect(page.getByText('GHS 333.33 from payroll is recorded.')).toBeVisible();
  expect(await owed()).toEqual([['366667']]);
  await page.getByRole('button', { name: 'Take back: S-200' }).click();
  await page.getByRole('dialog').getByLabel('Why').fill('It never came');
  await sure(page, 'Take it back');
  await expect(page.getByRole('button', { name: 'Take back: S-200' })).toHaveCount(0);
  expect(await owed()).toEqual([['400000']]);
});

test('a manager opens private details, which is logged, and changes no money', async ({ page, till }) => {
  await office(page, till, manager!, '');
  await page.getByRole('link', { name: 'Kofi Boateng' }).first().click();
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  await expect(page.getByRole('button', { name: /Record|Reverse|Waive/ })).toHaveCount(0);
  await page.getByRole('button', { name: 'Show private details' }).click();
  await page.getByLabel('Ghana card no.').first().fill('GHA-123456789-0');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => table('select ghana_card from public.customer_private_details p join public.customers c using (customer_id) where c.staff_number = \'S-100\''))
    .toEqual([['GHA-123456789-0']]);
  const log = await owner('select action, details::text as details from public.audit_log where actor_id = $1', manager!.id);
  expect(log.map((line) => line.action)).toContain('customer.private_opened');
  expect(JSON.stringify(log)).not.toContain('123456789');
});

test.describe('the shop\'s till', () => {
  let sync: ShopSync;
  // Only this one is connected. Every test has a till with products of its own, and a project takes one
  // product list: the same code from another till is refused.
  test.use({
    connectShop: async ({}, use) => use((db, deviceId) => {
      const sealer = new Sealer(shopKey);
      sync = new ShopSync(db, new ShopClient({ url, publicKey, shopKey }), { deviceId, sealer });
      return { sync, sealer };
    }),
  });

  test('the till sells, its sale reaches the office once, and its manager reads the contracts', async ({ page, till }) => {
    await page.addInitScript(() => localStorage.setItem('till-ui', 'new'));
    await login(page, till, 'Kofi Manager', PIN.manager);
    await page.locator('nav.till-menu').getByRole('button', { name: 'Hire purchase', exact: true }).click();
    await expect(page.locator('.till-page')).toContainText('Kofi Boateng');
    await expect(page.locator('.till-page')).toContainText('GHS 3,850.00');
    await expect(page.locator('.till-page').getByRole('button', { name: /Record|Reverse|Waive/ })).toHaveCount(0);

    await page.click('#logout');
    await login(page, till, 'Ama Cashier', PIN.cashier);
    await expect(page.locator('nav.till-menu').getByRole('button', { name: 'Hire purchase', exact: true })).toHaveCount(0);
    const sales = async () => Number((await owner('select count(*) as n from public.sales'))[0]!.n);
    const before = await sales();
    openTill(till);
    await addToCart(page, 'Sachet Water', 2);
    await page.getByLabel('Customer (optional)', { exact: true }).fill('Casey Walkin');
    await page.click('#checkout');
    await expect(page.locator('#receipt-totals')).toContainText('Total GHS 3.00');
    await expect(page.locator('#receipt-customer')).toHaveText(/^Customer C-\d{4}$/);
    await sync.syncNow();
    await sync.syncNow();
    expect(sync.problems()).toEqual([]);
    expect(await sales()).toBe(before + 1);
    expect(await table(`select s.total, c.staff_number from public.sales s join public.customers c on c.customer_id::text = s.customer_ref
      where c.full_name = 'Casey Walkin'`), 'a cashier added them, without a manager').toEqual([['300', 'null']]);
  });
});

// Both are written straight to the tables, so only the database can hold the line.
test('a fault blocks only a payment of its own sale, and a changed staff number is logged once', async () => {
  const supervisor = await person('Yaw Supervisor', 'admin');
  await owner('update public.profiles set is_supervisor = true where id = $1', supervisor.id);
  const [[sale, payment], [otherSale, otherPayment]] = await table(`select distinct on (sale_id) sale_id, payment_id
    from public.payments where status = 'confirmed' and not blocked order by sale_id, payment_id limit 2`) as [[string, string], [string, string]];
  const report = (id: string, on: string) => api(supervisor, 'faults', {
    fault_id: id, sale_id: sale, payment_id: on, reported_by_user_id: supervisor.id, issue_summary: 'Broken on arrival', status: 'posted', is_defect: true,
  });
  const change = (path: string, body: object, who = supervisor) => api(who, path, body, 'PATCH');
  const blocked = async () => (await table('select payment_id from public.payments where blocked')).flat();
  const done = { status: 204, body: null };
  const refused = (message: string) => ({ status: 400, body: expect.objectContaining({ message }) });
  const foreign = refused(`payment ${otherPayment} is not a payment of sale ${sale}`);

  expect(await report('F-1', otherPayment)).toEqual(foreign);
  for (const id of ['F-1', 'F-2']) expect((await report(id, payment)).status).toBe(201);
  expect(await change('faults?fault_id=eq.F-2', { is_defect: false })).toEqual(done);
  expect(await blocked(), 'the first fault still blocks it').toEqual([payment]);
  expect(await change('faults?fault_id=eq.F-1', { payment_id: otherPayment })).toEqual(foreign);
  expect(await change('faults?fault_id=eq.F-1', { sale_id: otherSale, payment_id: otherPayment })).toEqual(done);
  expect(await blocked(), 'the fault is on the other payment now').toEqual([otherPayment]);
  expect((await change(`payments?payment_id=eq.${otherPayment}`, { blocked: false })).status).toBe(403);
  expect(await change('faults?fault_id=eq.F-1', { is_defect: false })).toEqual(done);
  expect(await blocked()).toEqual([]);

  // As the phone app saves a customer: the form as a whole, and pressed twice.
  const [[customer]] = await table("select customer_id from public.customers where staff_number = 'S-100'") as [[string]];
  const save = (body: object) => change(`customers?customer_id=eq.${customer}`, { full_name: 'Kofi Boateng', updated_at: new Date().toISOString(), ...body }, admin);
  for (const time of ['first', 'second']) expect(await save({ staff_number: 'S-101' }), `the ${time} time`).toEqual(done);
  expect(await save({ customer_id: newUuid() })).toEqual(refused('the ID of a customer never changes'));
  expect(await table(`select actor_id, details->'staff_number'->>'from', details->'staff_number'->>'to'
    from public.audit_log where action = 'customer.changed' and entity_id = '${customer}'`)).toEqual([[admin!.id, 'S-100', 'S-101']]);
});

test('the public key and a cashier see nothing, a manager only what the office shows', async () => {
  await owner(`insert into public.faults (fault_id, sale_id, reported_by_user_id, issue_summary)
    select gen_random_uuid()::text, sale_id, $1, 'Broken on arrival' from public.sales limit 1`, admin!.id);
  const names = (await owner(`select relname as name from pg_class where relnamespace = 'public'::regnamespace and relkind in ('r', 'v') order by 1`)).map((row) => String(row.name));
  expect(names.length).toBeGreaterThan(45);
  const seen = async (who: Person | null) => {
    const found: string[] = [];
    for (const name of names) {
      const { body } = await api(who, `${name}?limit=1`);
      if (Array.isArray(body) && body.length > 0) found.push(name);
    }
    return found;
  };
  expect(await seen(null)).toEqual([]);
  expect(await seen(cashier!)).toEqual(['profiles']);
  // All that have rows by now. The activity log, sales, payments, products, stock, faults and private details have some too.
  expect(await seen(manager!)).toEqual([
    'customer_purchase_summary', 'customers', 'hire_purchase_allocations', 'hire_purchase_contracts', 'hire_purchase_overview',
    'hire_purchase_payments', 'hire_purchase_receipts', 'hire_purchase_reversals', 'hp_settings', 'payroll_deductions', 'payroll_month_overview',
    'payroll_receipts', 'payroll_report_lines', 'payroll_reports', 'payroll_take_backs', 'profiles',
  ]);
  for (const who of [cashier!, manager!]) expect((await api(who, 'profiles?select=id')).body, 'only their own').toEqual([{ id: who.id }]);
  for (const [who, status] of [[null, 401], [cashier!, 403], [manager!, 403]] as const) {
    expect((await api(who, 'rpc/admin_set_hp_rate', { p_monthly_rate_bp: 1 })).status).toBe(status);
  }
});
