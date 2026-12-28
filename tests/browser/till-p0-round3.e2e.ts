import { addToCart, api, apiToken, count, expect, login, onHand, openTill, PIN, selectByText, setPayment, test, type Till } from './fixture.ts';

/** PR #9 pre-review round 3: who may confirm MoMo, idempotent checkout, no 500s for bad input. */

function paymentAudit(till: Till, action: string, paymentId: string): Array<Record<string, unknown> & { actor: string | null }> {
  return (
    till.db
      .prepare('SELECT actor_id, details FROM audit_log WHERE action = ? AND entity_id = ? ORDER BY seq')
      .all(action, paymentId) as Array<{ actor_id: string | null; details: string }>
  ).map((row) => ({ ...JSON.parse(row.details), actor: row.actor_id }));
}

async function momoSale(till: Till, token: string, reference: string): Promise<string> {
  const sale = await api(till, token, '/api/checkout', {
    lines: [{ productId: till.products['SOAP-BAR'].product_id, quantity: 1 }], // 900
    payments: [{ method: 'momo_mtn', amount: 900, reference }],
  });
  expect(sale.status).toBe(201);
  return (sale.body.payments as Array<{ paymentId: string }>)[0]!.paymentId;
}

test('14. confirming MoMo needs a manager or admin, with a PIN and a reason; cashiers only see the list', async ({ page, till }) => {
  openTill(till);
  const cashier = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const manager = await apiToken(till, till.manager.user_id, PIN.manager);
  const paymentId = await momoSale(till, cashier, 'MTN-R3-1');
  const url = `/api/payments/${paymentId}/confirm`;
  const approval = (reason: string, pin: string = PIN.manager) => ({ approval: { approverId: till.manager.user_id, pin, reason } });
  const before = (await api(till, manager, '/api/reports/sales')).body.totals;

  // A cashier can't confirm, not even with a manager's PIN, and the report doesn't move.
  expect((await api(till, cashier, url, {})).status).toBe(403);
  expect((await api(till, cashier, url, approval('seen on statement'))).status).toBe(403);
  expect((await api(till, manager, '/api/reports/sales')).body.totals).toEqual(before);
  expect(till.db.prepare('SELECT status FROM payments WHERE payment_id = ?').get(paymentId)).toEqual({ status: 'pending' });

  // A manager needs their PIN and a reason too.
  expect((await api(till, manager, url, {})).status).toBe(403);
  expect((await api(till, manager, url, approval(''))).status).toBe(400);
  expect((await api(till, manager, url, approval('seen', '9999'))).status).toBe(403);
  const done = await api(till, manager, url, approval('seen on the MTN statement'));
  expect(done.status).toBe(200);
  expect(paymentAudit(till, 'payment.confirmed', paymentId)).toEqual([
    expect.objectContaining({
      actor: till.manager.user_id,
      approverId: till.manager.user_id,
      sellerId: till.cashier.user_id,
      reason: 'seen on the MTN statement',
      amount: 900,
    }),
  ]);
  expect((await api(till, manager, '/api/reports/sales')).body.totals).toMatchObject({
    received: before.received + 900,
    unconfirmed: before.unconfirmed - 900,
  });

  // At the till: a cashier sees unconfirmed MoMo but has no buttons to act on it.
  await momoSale(till, cashier, 'MTN-R3-2');
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await page.click('#momo-pending');
  await expect(page.locator('#momo-rows tr', { hasText: 'MTN-R3-2' })).toBeVisible();
  await expect(page.locator('#momo-rows button')).toHaveCount(0);
  await page.click('#momo-close');
  await page.click('#logout');

  // A manager confirms it with their PIN and a reason.
  await login(page, till, 'Kofi Manager', PIN.manager);
  await page.click('#momo-pending');
  const row = page.locator('#momo-rows tr', { hasText: 'MTN-R3-2' });
  await row.locator('button.momo-confirm').click();
  await selectByText(page, '#momo-approval-user', 'Kofi Manager');
  await page.fill('#momo-approval-pin', PIN.manager);
  await page.fill('#momo-approval-reason', 'on the statement');
  await page.click('#momo-approval-submit');
  await expect(row).toHaveCount(0);
});

test('15. checkout is idempotent: a repeated request returns the original sale', async ({ page, till }) => {
  openTill(till);
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const soap = till.products['SOAP-BAR'].product_id;
  const stock = onHand(till, 'SOAP-BAR');
  const request = {
    checkoutKey: 'ck-round3-0001',
    lines: [{ productId: soap, quantity: 1 }],
    payments: [{ method: 'card', amount: 900, reference: 'CARD-IDEM-1' }],
  };

  // Two identical requests at once: one sale, stock reduced once, the same sale for both.
  const [a, b] = await Promise.all([api(till, token, '/api/checkout', request), api(till, token, '/api/checkout', request)]);
  expect([a.status, b.status].sort()).toEqual([200, 201]);
  expect(a.body.saleId).toBeTruthy();
  expect(b.body.saleId).toBe(a.body.saleId);
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(1);
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM payments')).toBe(1);
  expect(onHand(till, 'SOAP-BAR')).toBe(stock - 1);

  // A later retry still gets the original sale (not "reference already used").
  const retry = await api(till, token, '/api/checkout', request);
  expect(retry.status).toBe(200);
  expect(retry.body).toMatchObject({ saleId: a.body.saleId, receiptNumber: a.body.receiptNumber });

  // The same key for a different cart is refused.
  const other = await api(till, token, '/api/checkout', { ...request, lines: [{ productId: soap, quantity: 2 }] });
  expect(other.status).toBe(409);
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(1);

  // At the till: Sell double-clicked while the server is slow makes one sale.
  await page.route('**/api/checkout', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  });
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Sachet Water');
  await setPayment(page, 0, 'cash', '1.50');
  await page.locator('#checkout').dblclick();
  await expect(page.locator('#receipt')).toBeVisible();
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(2);
});

test('16. bad input to the till is a 4xx with a message, never a 500', async ({ till }) => {
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const fractional = await api(till, token, '/api/shift', { openingFloat: 1.5 });
  expect(fractional.status).toBe(400);
  expect(fractional.body.error).toMatch(/opening float/i);
  expect((await api(till, token, '/api/shift', { openingFloat: 5000 })).status).toBe(200);
  const twice = await api(till, token, '/api/shift', { openingFloat: 5000 });
  expect(twice.status).toBeGreaterThanOrEqual(400);
  expect(twice.status).toBeLessThan(500);
  expect(twice.body.error).toMatch(/already has an open shift/i);
});
