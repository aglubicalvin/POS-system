import type { Page } from '@playwright/test';
import {
  addToCart,
  api,
  apiToken,
  approveWith,
  count,
  domainSale,
  expect,
  login,
  onHand,
  PIN,
  selectByText,
  setPayment,
  test,
  type Till,
} from './fixture.ts';

test.use({ shiftOpen: true });

/**
 * Till P0 money-safety behaviours (readiness audit, 9 Dec 2026). One test per
 * required behaviour; each runs in a real browser against its own till with
 * fake data, and checks the server and database, not only the screen.
 */

/** Answer the next window.prompt() calls in order. */
function answerPrompts(page: Page, answers: string[]): void {
  const queue = [...answers];
  page.on('dialog', (dialog) => {
    const next = queue.shift();
    if (next === undefined) void dialog.dismiss();
    else void dialog.accept(next);
  });
}

const cash = (amount: number) => [{ method: 'cash', amount }];

function rowsChanged(till: Till) {
  const tables = ['sales', 'sale_items', 'payments', 'stock_movements', 'audit_log', 'outbox', 'receipt_counters', 'approvals'];
  const snapshot = () => tables.map((t) => count(till.db, `SELECT COUNT(*) AS n FROM ${t}`));
  const before = snapshot();
  return () => {
    const after = snapshot();
    return tables.filter((_, i) => after[i] !== before[i]);
  };
}

function auditDetails(till: Till, action: string): Array<Record<string, unknown> & { actor: string | null }> {
  return (
    till.db.prepare('SELECT actor_id, details FROM audit_log WHERE action = ? ORDER BY seq').all(action) as Array<{
      actor_id: string | null;
      details: string;
    }>
  ).map((row) => ({ ...JSON.parse(row.details), actor: row.actor_id }));
}

test('1. login works for admin, manager and cashier; products load; reload keeps the session', async ({ page, till }) => {
  for (const [name, pin] of [
    ['Esi Admin', PIN.admin],
    ['Kofi Manager', PIN.manager],
    ['Ama Cashier', PIN.cashier],
  ] as const) {
    await login(page, till, name, pin);
    await expect(page.locator('#catalog .product')).toHaveCount(3);
    await expect(page.locator('#cashier-name')).toHaveText(name);

    await page.reload();
    await expect(page.locator('#till-view')).toBeVisible();
    await expect(page.locator('#catalog .product')).toHaveCount(3);
    await expect(page.locator('#cashier-name')).toHaveText(name);

    await page.click('#logout');
    await expect(page.locator('#login-view')).toBeVisible();
  }
});

test('2. a cashier cannot change a price; a manager approves an override at the till and it is logged', async ({ page, till }) => {
  const water = till.products['WATER-500'];
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);

  // Server-enforced: no approval, no override.
  const changed = rowsChanged(till);
  const denied = await api(till, token, '/api/checkout', {
    lines: [{ productId: water.product_id, quantity: 1, overrideUnitPrice: 100, overrideReason: 'customer asked' }],
    payments: cash(100),
  });
  expect(denied.status).toBe(403);
  expect(denied.body.code).toBe('approval_required');
  expect(changed()).toEqual([]);

  // A cashier cannot edit the catalog price either.
  const edit = await api(till, token, `/api/products/${water.product_id}`, { unitPrice: 1 });
  expect(edit.status).toBe(403);
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM products WHERE unit_price = 150 AND product_id = ?', water.product_id)).toBe(1);

  // At the till: the cashier asks for GHS 1.20, the manager approves with a PIN.
  await login(page, till, 'Ama Cashier', PIN.cashier);
  answerPrompts(page, ['1.20', 'damaged packaging']);
  await addToCart(page, 'Sachet Water');
  await page.locator('#cart-lines li').first().locator('button[data-cart=price]').click();
  await expect(page.locator('#cart-total')).toContainText('GHS 1.20');
  await setPayment(page, 0, 'cash', '1.20');
  await page.click('#checkout');
  await approveWith(page, 'Kofi Manager', PIN.manager, 'damaged packaging');
  await expect(page.locator('#receipt')).toBeVisible();

  const item = till.db.prepare('SELECT unit_price, price_source FROM sale_items').get() as { unit_price: number; price_source: string };
  expect(item).toEqual({ unit_price: 120, price_source: 'override' });
  const [logged] = auditDetails(till, 'price.override');
  expect(logged).toMatchObject({
    actor: till.cashier.user_id,
    approvedBy: till.manager.user_id,
    productId: water.product_id,
    oldPrice: 150,
    newPrice: 120,
    reason: 'damaged packaging',
  });
  expect(typeof logged!.at).toBe('string');
});

test('3. a cashier discount above 5% needs manager approval and is logged', async ({ page, till }) => {
  const water = till.products['WATER-500'];
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const line = (discount: number) => [{ productId: water.product_id, quantity: 10, discount }];

  // 5% of GHS 15.00 is allowed unaided.
  expect((await api(till, token, '/api/checkout', { lines: line(75), payments: cash(1425) })).status).toBe(201);

  // 10% is not, without a manager.
  const denied = await api(till, token, '/api/checkout', { lines: line(150), payments: cash(1350) });
  expect(denied.status).toBe(403);
  expect(denied.body.code).toBe('approval_required');

  // A cashier cannot approve their own discount.
  const selfApproved = await api(till, token, '/api/checkout', {
    lines: line(150),
    payments: cash(1350),
    approval: { approverId: till.cashier.user_id, pin: PIN.cashier, reason: 'me' },
  });
  expect(selfApproved.status).toBe(403);

  // With the manager's PIN it goes through and is logged.
  const approved = await api(till, token, '/api/checkout', {
    lines: line(150),
    payments: cash(1350),
    approval: { approverId: till.manager.user_id, pin: PIN.manager, reason: 'bulk buyer' },
  });
  expect(approved.status).toBe(201);
  expect(auditDetails(till, 'sale.discount.approved')).toEqual([
    expect.objectContaining({ actor: till.cashier.user_id, approvedBy: till.manager.user_id, discount: 150, reason: 'bulk buyer' }),
  ]);

  // Same rule at the till screen.
  await login(page, till, 'Ama Cashier', PIN.cashier);
  answerPrompts(page, ['0.30']); // 20% of GHS 1.50
  await addToCart(page, 'Sachet Water');
  await page.locator('#cart-lines li').first().locator('button[data-cart=discount]').click();
  await setPayment(page, 0, 'cash', '1.20');
  await page.click('#checkout');
  await approveWith(page, 'Kofi Manager', PIN.manager, 'regular customer');
  await expect(page.locator('#receipt')).toBeVisible();
  expect(auditDetails(till, 'sale.discount.approved')).toHaveLength(2);
});

test('4. a sale and its payments are saved in one transaction; bank transfer works', async ({ page, till }) => {
  const soap = till.products['SOAP-BAR'];
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const lines = [{ productId: soap.product_id, quantity: 1 }]; // 800 + 12.5% VAT = 900

  // Payments that don't add up: nothing is saved, stock is unchanged.
  let changed = rowsChanged(till);
  const short = await api(till, token, '/api/checkout', { lines, payments: cash(500) });
  expect(short.status).toBe(400);
  expect(changed()).toEqual([]);
  expect(onHand(till, 'SOAP-BAR')).toBe(10);

  // One bad payment line fails the whole sale.
  changed = rowsChanged(till);
  const bad = await api(till, token, '/api/checkout', {
    lines,
    payments: [{ method: 'cash', amount: 400 }, { method: 'momo_mtn', amount: 500 }],
  });
  expect(bad.status).toBe(400);
  expect(changed()).toEqual([]);
  expect(onHand(till, 'SOAP-BAR')).toBe(10);

  // Bank transfer at the till.
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Key Soap');
  await expect(page.locator('#cart-total')).toContainText('GHS 9.00');
  await setPayment(page, 0, 'bank_transfer', '9.00', 'BANK-REF-001');
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();
  const payment = till.db.prepare('SELECT method, amount, status, provider_ref FROM payments').get();
  expect(payment).toEqual({ method: 'bank_transfer', amount: 900, status: 'confirmed', provider_ref: 'BANK-REF-001' });
  expect(onHand(till, 'SOAP-BAR')).toBe(9);
});

test('5. split payments add up in pesewas; MoMo stays unconfirmed until marked; reports keep it separate', async ({ page, till }) => {
  const soap = till.products['SOAP-BAR'];
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const twoSoap = [{ productId: soap.product_id, quantity: 2 }]; // 1800

  // Card, Telecel and AT lines with references are accepted.
  const mixed = await api(till, token, '/api/checkout', {
    lines: twoSoap,
    payments: [
      { method: 'card', amount: 600, reference: 'CARD-778' },
      { method: 'momo_telecel', amount: 600, reference: 'TEL-1' },
      { method: 'momo_at', amount: 600, reference: 'AT-1' },
    ],
  });
  expect(mixed.status).toBe(201);
  // Card without a reference, and amounts that overshoot, are rejected.
  expect((await api(till, token, '/api/checkout', { lines: twoSoap, payments: [{ method: 'card', amount: 1800 }] })).status).toBe(400);
  expect((await api(till, token, '/api/checkout', { lines: twoSoap, payments: cash(1900) })).status).toBe(400);

  // Cash + MTN MoMo at the till.
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Key Soap', 2);
  await expect(page.locator('#cart-total')).toContainText('GHS 18.00');
  await setPayment(page, 0, 'cash', '10.00');
  await page.click('#add-payment');
  await setPayment(page, 1, 'momo_mtn', '8.00', 'MTN-TX-123');
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();

  const momo = till.db
    .prepare("SELECT payment_id, amount, status, provider, provider_ref FROM payments WHERE provider_ref = 'MTN-TX-123'")
    .get() as { payment_id: string; amount: number; status: string; provider: string; provider_ref: string };
  expect(momo).toMatchObject({ amount: 800, status: 'pending', provider: 'manual:mtn' });

  // Reports never count unconfirmed MoMo as received.
  const manager = await apiToken(till, till.manager.user_id, PIN.manager);
  let report = await api(till, manager, '/api/reports/sales');
  expect(report.status).toBe(200);
  // Received: card 600 + cash 1000. Unconfirmed: Telecel 600 + AT 600 + MTN 800.
  expect(report.body.totals).toMatchObject({ received: 1600, unconfirmed: 2000 });

  // The manager marks the MTN payment confirmed at the till.
  await page.click('#receipt-close');
  await page.click('#logout');
  await login(page, till, 'Kofi Manager', PIN.manager);
  await page.click('#momo-pending');
  const row = page.locator('#momo-rows tr', { hasText: 'MTN-TX-123' });
  await row.locator('button.momo-confirm').click();
  await selectByText(page, '#momo-approval-user', 'Kofi Manager');
  await page.fill('#momo-approval-pin', PIN.manager);
  await page.fill('#momo-approval-reason', 'seen on the MTN statement');
  await page.click('#momo-approval-submit');
  await expect(row).toHaveCount(0);
  expect(till.db.prepare('SELECT status FROM payments WHERE payment_id = ?').get(momo.payment_id)).toEqual({ status: 'confirmed' });
  report = await api(till, manager, '/api/reports/sales');
  expect(report.body.totals).toMatchObject({ received: 2400, unconfirmed: 1200 });
});

test('6. credit and hire purchase are not offered at the till', async ({ page, till }) => {
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const lines = [{ productId: till.products['WATER-500'].product_id, quantity: 1 }];
  for (const method of ['credit', 'hire_purchase']) {
    expect((await api(till, token, '/api/checkout', { lines, payments: [{ method, amount: 150 }] })).status).toBe(400);
    expect((await api(till, token, '/api/checkout', { lines, paymentMethod: method })).status).toBe(400);
  }
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(0);

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Sachet Water');
  const options = await page.locator('#payment-lines select.pay-method option').allTextContents();
  const values = await page.locator('#payment-lines select.pay-method option').evaluateAll((els) =>
    els.map((el) => (el as unknown as { value: string }).value),
  );
  expect(values.length).toBeGreaterThan(0);
  expect([...options, ...values].join(' ')).not.toMatch(/credit|hire/i);
});

test('7. overselling is blocked by the server with a clear message', async ({ page, till }) => {
  const tv = till.products['TV-32'];
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const changed = rowsChanged(till);
  const over = await api(till, token, '/api/checkout', {
    lines: [{ productId: tv.product_id, quantity: 3 }],
    payments: cash(750_000),
  });
  expect(over.status).toBe(400);
  expect(over.body.error).toMatch(/TV-32.*only 2 in stock/i);
  // Two lines of the same product count together.
  const split = await api(till, token, '/api/checkout', {
    lines: [{ productId: tv.product_id, quantity: 2 }, { productId: tv.product_id, quantity: 1 }],
    payments: cash(750_000),
  });
  expect(split.status).toBe(400);
  expect(changed()).toEqual([]);
  expect(onHand(till, 'TV-32')).toBe(2);

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'TV 32', 3);
  await setPayment(page, 0, 'cash', '7500.00');
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toContainText(/only 2 in stock/i);
  expect(onHand(till, 'TV-32')).toBe(2);
});

test('8. the sales report respects its date and cashier filters', async ({ page, till }) => {
  const old = domainSale(till, till.cashier.user_id, '2000-01-01T10:00:00.000Z');
  domainSale(till, till.cashier.user_id, new Date().toISOString());
  domainSale(till, till.manager.user_id, new Date().toISOString());
  const manager = await apiToken(till, till.manager.user_id, PIN.manager);
  // The report is an object with a `sales` list; main returned a bare array, accepted here so the
  // test fails on the filters, not the shape.
  const ids = async (query: string) => {
    const body = (await api(till, manager, `/api/reports/sales${query}`)).body;
    return (Array.isArray(body) ? body : body.sales) as Array<{ saleId: string; cashierId: string }>;
  };

  expect(await ids('')).toHaveLength(3);
  const byCashier = await ids(`?cashier=${till.cashier.user_id}`);
  expect(byCashier).toHaveLength(2);
  expect(byCashier.every((s) => s.cashierId === till.cashier.user_id)).toBe(true);
  expect((await ids('?to=2000-12-31')).map((s) => s.saleId)).toEqual([old]);
  expect(await ids('?from=2001-01-01')).toHaveLength(2);
  expect(await ids(`?from=2001-01-01&cashier=${till.manager.user_id}`)).toHaveLength(1);

  await login(page, till, 'Kofi Manager', PIN.manager);
  await page.click('#sales-report');
  await selectByText(page, '#report-cashier', 'Ama Cashier');
  await page.fill('#report-from', '2001-01-01');
  await page.click('#report-run');
  await expect(page.locator('#report-rows tr')).toHaveCount(1);
});

test('9. only working manager/admin buttons are shown, and only to roles allowed to use them', async ({ page, till }) => {
  const dead = '#price-override, #stock-adj-large, #shift-approve, #user-mgmt, #device-reg, #report-view';

  const cashierToken = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const pending = await api(till, cashierToken, '/api/checkout', {
    lines: [{ productId: till.products['SOAP-BAR'].product_id, quantity: 1 }],
    payments: [{ method: 'momo_mtn', amount: 900, reference: 'MTN-T9' }],
  });
  expect(pending.status).toBe(201);

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator(dead)).toHaveCount(0);
  await expect(page.locator('#sales-report')).toBeHidden();
  await expect(page.locator('#momo-pending')).toBeVisible();
  // Round 3: cashiers see unconfirmed MoMo read-only.
  await page.click('#momo-pending');
  await expect(page.locator('#momo-rows tr', { hasText: 'MTN-T9' })).toBeVisible();
  await expect(page.locator('#momo-rows button')).toHaveCount(0);
  await page.click('#momo-close');
  expect((await api(till, cashierToken, '/api/reports/sales')).status).toBe(403);
  await page.click('#logout');

  for (const [name, pin] of [
    ['Kofi Manager', PIN.manager],
    ['Esi Admin', PIN.admin],
  ] as const) {
    await login(page, till, name, pin);
    await expect(page.locator(dead)).toHaveCount(0);
    await expect(page.locator('#sales-report')).toBeVisible();
    await page.click('#sales-report');
    await expect(page.locator('#report-dialog')).toBeVisible();
    await page.click('#report-close');
    await page.click('#logout');
  }
});
