import { expect, heading, KOFI, open, receipt, shop, signIn, test } from './office-fixture.ts';
import { test as base } from './fixture.ts';

/** The office pages in a real browser: hire purchase, the rate and the shop keys. */

for (const [width, height] of [[1280, 800], [360, 800]] as const) {
  test(`an admin sees the contracts in the paper form's columns, the late one first (${width} px)`, async ({ page, till, office }) => {
    shop(office);
    await page.setViewportSize({ width, height });
    await open(page, till, office);
    await expect(heading(page, 'Hire purchase')).toBeVisible();
    await expect(page.locator('thead th')).toHaveText([
      'Name of staff', 'Staff no.', 'District / station', 'Telephone', 'Item', 'Brand', 'Qty', 'Unit price', 'Interest', 'Total amount', 'Duration',
      'Status', 'Still owed', 'Next due', 'Form signed',
    ]);
    await expect(page.locator('tbody tr')).toHaveCount(2);
    await expect(page.locator('tbody tr').first()).toContainText('Defaulted: two months late');
    await expect(page.locator('tbody tr').nth(1)).toContainText('Tema Station');
    await expect(page.getByText('2 contracts, GHS 4,900.00 still owed. 0 with a warning, 1 defaulted.')).toBeVisible();
    await page.getByLabel('Search').fill('fridge s-200');
    await expect(page.locator('tbody tr')).toHaveCount(1);
    // The status is brought up to date once, and the list is asked for once: opening it is logged.
    expect(office.calls.map(({ name }) => name)).toEqual(['hp_refresh_status', 'office_hp_list']);
    // The page itself never scrolls sideways; a wide table does.
    expect(await page.evaluate(() => (globalThis as any).document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test('a cashier stays out, and a manager can look but not make or set anything', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'cashier');
  await expect(page.locator('#login-error')).toHaveText('The office pages are for managers and admins.');
  await expect(page.locator('#office-view')).toBeHidden();

  await open(page, till, office, 'manager');
  await expect(heading(page, 'Hire purchase')).toBeVisible();
  await expect(page.getByRole('link', { name: 'New contract' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: 'Settings' })).toHaveCount(0);
  await page.goto(`${till.base}/office#new`);
  await expect(page.getByText('Only an admin can open this page.')).toBeVisible();
  // The database shows a manager what money paid, not how it came in.
  office.rows.hire_purchase_receipts = [
    { ...receipt('p1'), payments: null },
    { ...receipt('p2', {}, { amount: 5_000, was_deposit: false, reason: 'Typed in twice' }), payments: null },
  ];
  await page.goto(`${till.base}/office#contract/${KOFI}`);
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  const received = page.getByRole('region', { name: 'Money received' });
  await expect(received.getByRole('row')).toHaveText([/Received/, /GHS 325\.00.*Instalments/, /GHS 50\.00.*Instalments.*Reversed, not counted: Typed in twice/]);
  await expect(page.getByRole('button', { name: /Record|Waive|Reverse/ })).toHaveCount(0);
  expect(office.callsOf('hp_refresh_status')).toEqual([]);
});

test('a new contract: figures first, saved once however often it is pressed', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'admin', '#new');
  await page.getByLabel('Customer').fill('Yaa Owusu · no staff number');
  await expect(page.getByText('payroll deductions can\'t be matched')).toBeVisible();
  await page.getByLabel('Customer').fill('Kofi Boateng · S-100 · Ghana Water · 0240000000');
  await expect(page.getByText('payroll deductions can\'t be matched')).toBeHidden();
  await page.getByLabel('Item').fill('TV 32 inch · TV-32 · GHS 3,000.00');
  await page.getByLabel('Months').fill('12');
  await expect(page.getByText('12 × GHS 325.00. First due 23 Jan 2027, last 23 Dec 2027.')).toBeVisible();
  await expect(page.locator('.office-figures')).toContainText('Interest (2.5% a month × 12 months)');
  await expect(page.locator('.office-figures')).toContainText('GHS 3,900.00');

  await page.getByRole('button', { name: 'Make the contract' }).click();
  const sure = page.getByRole('dialog').getByRole('button', { name: 'Make the contract' });
  await sure.dblclick();
  await expect(page.getByText('The contract for Kofi Boateng is saved.')).toBeVisible();
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  const [saved, ...more] = office.callsOf('admin_create_hire_purchase_contract');
  expect(more).toEqual([]);
  expect(saved).toMatchObject({
    p_customer_id: 'customer-kofi', p_product_id: 'tv', p_quantity: 1, p_months: 12, p_deposit: 0, p_deposit_method: null, p_expected_total: 390_000,
  });
  expect(saved!.p_request_id).toMatch(/^[0-9a-f-]{36}$/);
});

test('a price that changed meanwhile saves nothing and shows the new figures', async ({ page, till, office }) => {
  shop(office);
  office.functions.admin_create_hire_purchase_contract = () => {
    throw new Error('the price or the rate has changed, so look at the new figures first');
  };
  await open(page, till, office, 'admin', '#new');
  await page.getByLabel('Customer').fill('Kofi Boateng · S-100 · Ghana Water · 0240000000');
  await page.getByLabel('Item').fill('TV 32 inch · TV-32 · GHS 3,000.00');
  await page.getByLabel('Months').fill('12');
  await expect(page.locator('.office-figures')).toContainText('GHS 3,900.00');
  const quotes = office.callsOf('admin_quote_hire_purchase').length;
  await page.getByRole('button', { name: 'Make the contract' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Make the contract' }).click();
  await expect(page.getByText('The price or the rate has changed, so look at the new figures first.')).toBeVisible();
  await expect.poll(() => office.callsOf('admin_quote_hire_purchase').length).toBe(quotes + 1);
});

test('mobile money counts only once it was seen, and a lost answer never records it twice', async ({ page, till, office }) => {
  shop(office);
  office.loseAnswerOf.push('admin_record_hp_payment');
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  await page.getByLabel('Amount in GHS').fill('325');
  await page.getByLabel('Paid by').selectOption({ label: 'Mobile money' });
  const record = page.getByRole('button', { name: 'Record the payment' });
  await record.first().click();
  await expect(page.getByText('Enter the transaction number.')).toBeVisible();
  await page.getByLabel('Transaction number').fill('MM-1');
  await record.first().click();
  await expect(page.getByText('Look in the account first')).toBeVisible();
  expect(office.callsOf('admin_record_hp_payment')).toEqual([]);

  await page.getByLabel('I have seen this money in the account').check();
  await record.first().click();
  await expect(page.getByRole('dialog')).toContainText('Record GHS 325.00 from Kofi Boateng?');
  await page.getByRole('dialog').getByRole('button', { name: 'Record the payment' }).click();
  await expect(page.getByText('It isn\'t known yet whether this was saved.')).toBeVisible();
  await expect(page.getByLabel('Amount in GHS')).toBeDisabled();
  await page.getByRole('button', { name: 'Ask again' }).click();
  // The whole message: once the answer is here, nothing is unsure any more.
  await expect(page.getByRole('status')).toHaveText('GHS 325.00 from Kofi Boateng is recorded.');
  const [first, second, ...more] = office.callsOf('admin_record_hp_payment');
  expect(more).toEqual([]);
  expect(first).toMatchObject({ p_contract_id: KOFI, p_amount: 32_500, p_method: 'mobile_money', p_reference: 'MM-1' });
  expect(second).toEqual(first);
});

test('"I have seen this money" is about one amount and one number: another one has to be looked up again', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  const seen = page.getByLabel('I have seen this money in the account');
  await page.getByLabel('Amount in GHS').fill('325');
  await page.getByLabel('Paid by').selectOption({ label: 'Mobile money' });
  await page.getByLabel('Transaction number').fill('MM-1');
  await seen.check();
  await page.getByLabel('Transaction number').fill('MM-2');
  await expect(seen).not.toBeChecked();
  await seen.check();
  await page.getByLabel('Amount in GHS').fill('350');
  await expect(seen).not.toBeChecked();
  await page.getByRole('button', { name: 'Record the payment' }).click();
  await expect(page.getByText('Look in the account first')).toBeVisible();
  expect(office.callsOf('admin_record_hp_payment')).toEqual([]);

  // The deposit of a new contract asks the same way.
  await page.goto(`${till.base}/office#new`);
  await page.getByLabel('Deposit in GHS').fill('500');
  await page.getByLabel('Paid by').selectOption({ label: 'Card' });
  await seen.check();
  await page.getByLabel('Deposit in GHS').fill('600');
  await expect(seen).not.toBeChecked();
});

const note = 'It isn\'t known whether your last entry was saved. Look for it before you enter it again.';

test('an entry whose answer got lost is not forgotten when its page goes', async ({ page, till, office }) => {
  shop(office);
  await page.clock.install();
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  const status = page.getByRole('status');
  async function loseAnswer() {
    office.loseAnswerOf.push('admin_record_hp_payment');
    await page.getByLabel('Amount in GHS').fill('325');
    await page.getByRole('button', { name: 'Record the payment' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Record the payment' }).click();
    await expect(page.getByRole('button', { name: 'Ask again' })).toBeVisible();
  }
  await loseAnswer();
  await page.getByRole('link', { name: '← All contracts' }).click();
  await expect(status).toHaveText(note);
  await page.getByRole('link', { name: 'Kofi Boateng' }).click();
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  await expect(status).toHaveText('');

  await loseAnswer();
  await page.clock.fastForward('16:00');
  await expect(page.locator('#login-error')).toHaveText(`You were signed out after 15 minutes without use. ${note}`);
  await signIn(page, office);
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();
  await expect(status).toHaveText(note);

  // The same when somebody goes back from a dialog.
  office.rows.hire_purchase_receipts = [receipt('p1')];
  await page.reload();
  office.loseAnswerOf.push('admin_waive_hp_installment');
  await page.getByRole('button', { name: 'Waive instalment 2' }).click();
  await page.getByRole('dialog').getByLabel('Why').fill('Item was returned');
  await page.getByRole('dialog').getByRole('button', { name: 'Waive it' }).click();
  await expect(page.getByRole('dialog').getByRole('button', { name: 'Ask again' })).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Go back' }).click();
  await expect(status).toHaveText(note);
});

test('somebody who leaves while an entry is being saved is told how it ended', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  const status = page.getByRole('status');
  const saving = page.getByRole('button', { name: 'Saving…' });
  async function pay() {
    office.holdAnswerOf = 'admin_record_hp_payment';
    await page.getByLabel('Amount in GHS').fill('325');
    await page.getByRole('button', { name: 'Record the payment' }).click();
    await page.getByRole('dialog').getByRole('button', { name: 'Record the payment' }).click();
    await expect(saving).toBeVisible();
  }
  const closing = () => page.evaluate<boolean>("window.dispatchEvent(new Event('beforeunload', { cancelable: true }))");
  expect(await closing()).toBe(true);
  await pay();
  expect(await closing(), 'the browser asks first').toBe(false);
  await page.getByRole('link', { name: '← All contracts' }).click();
  await expect(status).toHaveText(note);
  // A list from before the answer might not have it yet, and then somebody enters it again.
  await expect(page.locator('#office-content')).toHaveText('Loading…');
  office.letGo();
  await expect(status).toHaveText('GHS 325.00 from Kofi Boateng is recorded.');
  await page.getByRole('link', { name: 'Kofi Boateng' }).click();
  await expect(heading(page, 'Kofi Boateng: TV 32 inch')).toBeVisible();

  office.holdAnswerOf = 'admin_waive_hp_installment';
  await page.getByRole('button', { name: 'Waive instalment 2' }).click();
  await page.getByRole('dialog').getByLabel('Why').fill('Item was returned');
  await page.getByRole('dialog').getByRole('button', { name: 'Waive it' }).click();
  await expect(saving).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(status).toHaveText(note);
  office.letGo();
  await expect(status).toHaveText('Instalment 2 is waived.');

  await pay();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#login-error')).toHaveText(`You are signed out. ${note}`);
  office.letGo();
  expect(office.callsOf('admin_record_hp_payment')).toHaveLength(2);
});

test('money that never came is reversed once, with a reason, and stays in the list', async ({ page, till, office }) => {
  shop(office);
  const wrong = { method: 'mobile_money', provider_ref: 'MM-1' };
  Object.assign(office.rows.hire_purchase_overview![0]!, { deposit: 50_000, deposit_reversed: true });
  office.rows.hire_purchase_payments!.push({ ...office.rows.hire_purchase_payments![0]!, hp_payment_id: 'the-deposit', installment_no: 0, amount: 50_000 });
  office.rows.hire_purchase_receipts = [
    receipt('p1', wrong),
    receipt('p2', { method: 'payroll_deduction' }),
    receipt('p3', { amount: 50_000 }, { amount: 50_000, was_deposit: true, reason: 'Never came' }),
  ];
  office.functions.admin_reverse_hp_payment = ({ p_reason }) => {
    office.rows.hire_purchase_receipts![0] = receipt('p1', wrong, { amount: 32_500, was_deposit: false, reason: p_reason });
  };
  office.loseAnswerOf.push('admin_reverse_hp_payment');
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  await expect(page.locator('.office-facts')).toContainText('GHS 500.00, reversed');
  await expect(page.getByRole('button', { name: 'Waive deposit' })).toBeVisible();
  const received = page.getByRole('region', { name: 'Money received' });
  await expect(received.getByRole('row').nth(3)).toContainText('Reversed, not counted: Never came');
  // Money that came off a salary, or is already reversed, has no button.
  await expect(received.getByRole('button')).toHaveCount(1);
  await received.getByRole('button', { name: 'Reverse GHS 325.00' }).click();

  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Reverse it' }).click();
  await expect(dialog.getByText('Say why the payment is reversed.')).toBeVisible();
  await dialog.getByLabel('Why').fill('Never reached the wallet');
  await dialog.getByRole('button', { name: 'Reverse it' }).click();
  await dialog.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByRole('status')).toHaveText('GHS 325.00 is reversed.');
  await expect(received.getByRole('row').nth(1)).toContainText('Reversed, not counted: Never reached the wallet');
  const [first, second, ...more] = office.callsOf('admin_reverse_hp_payment');
  expect(more).toEqual([]);
  expect(first).toEqual({ p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_payment_id: 'p1', p_reason: 'Never reached the wallet' });
  expect(second).toEqual(first);
});

test('waiving an instalment needs a reason', async ({ page, till, office }) => {
  shop(office);
  await open(page, till, office, 'admin', `#contract/${KOFI}`);
  await page.getByRole('button', { name: 'Waive instalment 2' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: 'Waive it' }).click();
  await expect(dialog.getByText('Say why the instalment is waived.')).toBeVisible();
  await dialog.getByLabel('Why').fill('Item was returned');
  await dialog.getByRole('button', { name: 'Waive it' }).click();
  await expect(page.getByText('Instalment 2 is waived.')).toBeVisible();
  expect(office.callsOf('admin_waive_hp_installment')).toEqual([
    { p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_installment_id: 'aaaaaaaa-0000-4000-8000-000000000002', p_reason: 'Item was returned' },
  ]);
});

test('private details show only when asked for, and leave the page again', async ({ page, till, office }) => {
  shop(office);
  office.functions.office_read_private_details = () => ({
    ghana_card: 'GHA-123456789-0', district_station: 'Tema Station',
    witnesses: [{ witness_id: 'w-1', contract_id: KOFI, full_name: 'Abena Witness', phone: '0209999999', ghana_card: 'GHA-987654321-0', address: 'GT-1', form_signed_on: null }],
  });
  const html = () => page.evaluate(() => {
    const { document } = globalThis as any;
    return document.body.innerHTML + [...document.querySelectorAll('input')].map((box: any) => box.value).join();
  });
  await open(page, till, office, 'manager', `#contract/${KOFI}`);
  await expect(heading(page, /Kofi/)).toBeVisible();
  expect(office.callsOf('office_read_private_details')).toEqual([]);
  await page.getByRole('button', { name: 'Show private details' }).click();
  await expect(page.getByLabel('Ghana card no.').first()).toHaveValue('GHA-123456789-0');
  await page.getByLabel('Signed form checked').fill('2026-12-22');
  await page.getByRole('button', { name: 'Save the witness' }).click();
  await expect.poll(() => office.callsOf('office_save_witness')).toEqual([expect.objectContaining({ p_witness_id: 'w-1', p_contract_id: KOFI, p_form_signed_on: '2026-12-22' })]);
  await page.getByRole('button', { name: 'Hide' }).click();
  expect(await html()).not.toMatch(/GHA-|Abena|0209999999/);
});

test('fifteen minutes without use signs out and takes everything off the page', async ({ page, till, office }) => {
  shop(office);
  await page.clock.install();
  await open(page, till, office);
  await expect(heading(page, 'Hire purchase')).toBeVisible();
  await page.clock.fastForward('14:00');
  await page.mouse.click(700, 500);
  await page.clock.fastForward('14:00');
  await expect(heading(page, 'Hire purchase')).toBeVisible();
  await page.clock.fastForward('02:00');
  await expect(page.locator('#login-error')).toHaveText('You were signed out after 15 minutes without use.');
  expect(await page.evaluate(() => (globalThis as any).document.body.textContent)).not.toContain('Kofi');
  expect(await page.evaluate(() => (globalThis as any).sessionStorage.length)).toBe(0);
});

test('an admin sets the rate, and sees a new shop key once', async ({ page, till, office }) => {
  shop(office);
  const keys: object[] = [];
  office.functions.admin_shop_keys = () => keys;
  office.functions.admin_create_shop_key = ({ p_request_id, p_shop_name }) => {
    keys.splice(0, 1, { key_id: p_request_id, shop_name: p_shop_name, created_at: '2026-12-23T08:00:00Z', created_by: 'Ama', last_used_at: null, cancelled_at: null, cancelled_by: null });
    return 'shop_only-for-tests';
  };
  await open(page, till, office, 'admin', '#settings');
  await page.getByLabel('Percent a month').fill('3.25');
  await page.getByRole('button', { name: 'Save the rate' }).click();
  await expect(page.getByRole('dialog')).toContainText('GHS 325.00 in interest');
  await page.getByRole('dialog').getByRole('button', { name: 'Use this rate' }).click();
  await expect(page.getByText('New contracts now pay 3.25% a month.')).toBeVisible();
  expect(office.callsOf('admin_set_hp_rate')).toEqual([{ p_monthly_rate_bp: 325 }]);

  await page.getByLabel('Name of the shop').fill('Main shop');
  office.loseAnswerOf.push('admin_create_shop_key');
  await page.getByRole('button', { name: 'Make a key' }).click();
  await page.getByRole('button', { name: 'Ask again' }).click();
  await expect(page.getByRole('dialog')).toContainText('shop_only-for-tests');
  const [first, second, ...more] = office.callsOf('admin_create_shop_key');
  expect(first).toEqual({ p_request_id: expect.stringMatching(/^[0-9a-f-]{36}$/), p_shop_name: 'Main shop' });
  expect([second, more]).toEqual([first, []]);
  await page.getByRole('button', { name: 'I have it' }).click();
  await expect(page.locator('tbody tr')).toContainText('Main shop');
  expect(await page.content()).not.toContain('shop_only-for-tests');
});

test('a new shop key stays on the screen when an earlier answer comes late', async ({ page, till, office }) => {
  shop(office);
  office.functions.admin_shop_keys = () => [
    { key_id: 'old', shop_name: 'Old shop', created_at: '2026-12-01T08:00:00Z', created_by: 'Ama', last_used_at: null, cancelled_at: null, cancelled_by: null },
  ];
  office.functions.admin_create_shop_key = () => 'shop_only-for-tests';
  await open(page, till, office, 'admin', '#settings');
  const dialog = page.getByRole('dialog');
  office.holdAnswerOf = 'admin_cancel_shop_key';
  await page.getByRole('button', { name: 'Disconnect' }).click();
  await dialog.getByRole('button', { name: 'Disconnect' }).click();
  await expect.poll(() => office.callsOf('admin_cancel_shop_key').length).toBe(1);
  await page.getByLabel('Name of the shop').fill('Main shop');
  await page.getByRole('button', { name: 'Make a key' }).click();
  await expect(dialog).toContainText('shop_only-for-tests');
  office.letGo();
  await expect(page.locator('#office-message')).toHaveText('Old shop is disconnected.');
  await expect(dialog).toContainText('shop_only-for-tests');
});

base('a till without a database says how to connect it', async ({ page, till }) => {
  await page.goto(`${till.base}/office`);
  await expect(page.locator('#login-error')).toContainText('npm run till:connect');
  await expect(page.getByRole('button', { name: 'Sign in' })).toBeDisabled();
});
