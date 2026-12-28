import { addToCart, api, apiToken, count, expect, login, PIN, selectByText, setPayment, test, type Till } from './fixture.ts';

test.use({ shiftOpen: true });

/**
 * PR #9 follow-ups: reference reuse, MoMo that never arrived, the receipt's
 * sync claim, and the cashier discount limit as a setting.
 */

function auditRows(till: Till, action: string): Array<Record<string, unknown> & { actor: string | null }> {
  return (
    till.db.prepare('SELECT actor_id, details FROM audit_log WHERE action = ? ORDER BY seq').all(action) as Array<{
      actor_id: string | null;
      details: string;
    }>
  ).map((row) => ({ ...JSON.parse(row.details), actor: row.actor_id }));
}

const soapLines = (till: Till) => [{ productId: till.products['SOAP-BAR'].product_id, quantity: 1 }]; // 900

test('10. a card, bank or MoMo reference cannot be used on a second sale', async ({ page, till }) => {
  const token = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const sell = (method: string, reference: string) =>
    api(till, token, '/api/checkout', { lines: soapLines(till), payments: [{ method, amount: 900, reference }] });

  expect((await sell('card', 'CARD-0001')).status).toBe(201);
  const sales = count(till.db, 'SELECT COUNT(*) AS n FROM sales');

  const again = await sell('card', 'CARD-0001');
  expect(again.status).toBe(400);
  expect(again.body.error).toMatch(/CARD-0001.*already used/i);
  // Case and surrounding spaces don't make it a different reference.
  expect((await sell('card', ' card-0001 ')).status).toBe(400);
  expect(count(till.db, 'SELECT COUNT(*) AS n FROM sales')).toBe(sales);

  // The same text under a different method is a different reference.
  expect((await sell('bank_transfer', 'CARD-0001')).status).toBe(201);
  expect((await sell('momo_mtn', 'TX-77')).status).toBe(201);
  expect((await sell('momo_mtn', 'TX-77')).status).toBe(400);

  // Two lines of one sale can't share a reference either.
  const twice = await api(till, token, '/api/checkout', {
    lines: soapLines(till),
    payments: [
      { method: 'momo_at', amount: 400, reference: 'AT-9' },
      { method: 'momo_at', amount: 500, reference: 'AT-9' },
    ],
  });
  expect(twice.status).toBe(400);

  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Key Soap');
  await expect(page.locator('#cart-total')).toContainText('GHS 9.00');
  await setPayment(page, 0, 'card', '9.00', 'CARD-0001');
  await page.click('#checkout');
  await expect(page.locator('#checkout-error')).toContainText(/already used/i);
});

test('11. a manager can mark unconfirmed MoMo "not received"; the sale is then outstanding', async ({ page, till }) => {
  const cashier = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const sale = await api(till, cashier, '/api/checkout', {
    lines: [{ productId: till.products['SOAP-BAR'].product_id, quantity: 2 }], // 1800
    payments: [
      { method: 'cash', amount: 1000 },
      { method: 'momo_mtn', amount: 800, reference: 'MTN-LOST-1' },
    ],
  });
  expect(sale.status).toBe(201);
  const momo = (sale.body.payments as Array<{ paymentId: string; method: string }>).find((p) => p.method === 'mobile_money')!;
  const url = `/api/payments/${momo.paymentId}/not-received`;
  const manager = await apiToken(till, till.manager.user_id, PIN.manager);

  // A manager or admin session, a manager PIN and a reason are required (round 3:
  // a cashier session can't do it even with a manager's PIN).
  expect((await api(till, manager, url, {})).status).toBe(403);
  expect((await api(till, cashier, url, { approval: { approverId: till.cashier.user_id, pin: PIN.cashier, reason: 'x' } })).status).toBe(403);
  expect((await api(till, cashier, url, { approval: { approverId: till.manager.user_id, pin: PIN.manager, reason: 'x' } })).status).toBe(403);
  expect((await api(till, manager, url, { approval: { approverId: till.manager.user_id, pin: PIN.manager, reason: '' } })).status).toBe(400);
  expect(till.db.prepare('SELECT status FROM payments WHERE payment_id = ?').get(momo.paymentId)).toEqual({ status: 'pending' });

  const done = await api(till, manager, url, {
    approval: { approverId: till.manager.user_id, pin: PIN.manager, reason: 'not on the MoMo statement' },
  });
  expect(done.status).toBe(200);
  expect(till.db.prepare('SELECT status FROM payments WHERE payment_id = ?').get(momo.paymentId)).toEqual({ status: 'failed' });
  expect(auditRows(till, 'payment.failed')).toEqual([
    expect.objectContaining({ actor: till.manager.user_id, reason: 'not on the MoMo statement', amount: 800 }),
  ]);
  // It can't be confirmed afterwards, and it leaves the unconfirmed list.
  expect((await api(till, manager, `/api/payments/${momo.paymentId}/confirm`, {})).status).toBe(409);
  expect((await api(till, manager, '/api/payments/unconfirmed')).body).toEqual([]);

  // The report shows the sale as outstanding, never as paid.
  const report = await api(till, manager, '/api/reports/sales');
  expect(report.body.sales[0]).toMatchObject({ total: 1800, received: 1000, unconfirmed: 0, outstanding: 800, paymentState: 'outstanding' });
  expect(report.body.totals).toMatchObject({ received: 1000, unconfirmed: 0, outstanding: 800 });

  // The same at the till screen, for a second payment.
  const second = await api(till, cashier, '/api/checkout', {
    lines: soapLines(till),
    payments: [{ method: 'momo_telecel', amount: 900, reference: 'TEL-LOST-2' }],
  });
  expect(second.status).toBe(201);
  await login(page, till, 'Kofi Manager', PIN.manager);
  await page.click('#momo-pending');
  const row = page.locator('#momo-rows tr', { hasText: 'TEL-LOST-2' });
  await row.locator('button.momo-not-received').click();
  await selectByText(page, '#momo-approval-user', 'Kofi Manager');
  await page.fill('#momo-approval-pin', PIN.manager);
  await page.fill('#momo-approval-reason', 'customer reversed it');
  await page.click('#momo-approval-submit');
  await expect(row).toHaveCount(0);
  await page.click('#momo-close');
  await page.click('#sales-report');
  await expect(page.locator('#report-outstanding')).toHaveText('GHS 17.00');
});

test('12. the receipt says nothing about syncing or uploading', async ({ page, till }) => {
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await addToCart(page, 'Sachet Water');
  await setPayment(page, 0, 'cash', '1.50');
  await page.click('#checkout');
  await expect(page.locator('#receipt')).toBeVisible();
  await expect(page.locator('#receipt')).not.toContainText(/sync|upload|network/i);
});

test('13. the cashier discount limit is a setting: default 5%, managers change it, changes are logged', async ({ page, till }) => {
  const cashier = await apiToken(till, till.cashier.user_id, PIN.cashier);
  const manager = await apiToken(till, till.manager.user_id, PIN.manager);
  const water = till.products['WATER-500'].product_id;
  const sell = (discount: number) =>
    api(till, cashier, '/api/checkout', {
      lines: [{ productId: water, quantity: 10, discount }], // gross 1500
      payments: [{ method: 'cash', amount: 1500 - discount }],
    });

  expect((await api(till, cashier, '/api/settings')).body).toMatchObject({ cashierDiscountLimitBp: 500 });
  expect((await sell(150)).status).toBe(403); // 10% > 5%

  // Only managers and admins can change it, to a whole number of basis points from 0 to 10000.
  expect((await api(till, cashier, '/api/settings/discount-limit', { limitBp: 1000 })).status).toBe(403);
  for (const bad of [-1, 10001, 5.5, '1000']) {
    expect((await api(till, manager, '/api/settings/discount-limit', { limitBp: bad })).status).toBe(400);
  }
  expect((await api(till, manager, '/api/settings/discount-limit', { limitBp: 1000 })).status).toBe(200);
  expect(auditRows(till, 'setting.changed')).toEqual([
    expect.objectContaining({ actor: till.manager.user_id, key: 'cashier_discount_limit_bp', oldValue: 500, newValue: 1000 }),
  ]);

  // The new limit applies at once, still in exact pesewas.
  expect((await sell(150)).status).toBe(201); // exactly 10%
  const over = await sell(151);
  expect(over.status).toBe(403);
  expect(over.body.error).toMatch(/10%/);

  // At the till screen.
  await login(page, till, 'Kofi Manager', PIN.manager);
  page.on('dialog', (dialog) => void dialog.accept('7.5'));
  await page.click('#discount-limit');
  await expect.poll(async () => (await api(till, manager, '/api/settings')).body.cashierDiscountLimitBp).toBe(750);
  await page.click('#logout');
  await login(page, till, 'Ama Cashier', PIN.cashier);
  await expect(page.locator('#discount-limit')).toBeHidden();
});
