import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { get } from '../src/db/db.ts';
import { receiveGoods } from '../src/domain/inventory.ts';
import { createUser } from '../src/domain/users.ts';
import { startTillUi, type TillUiHandle } from '../src/ui/server.ts';
import { openShift } from '../src/domain/shifts.ts';
import { seedStore, type SeededStore } from './helpers.ts';

/**
 * Review 6284708758: a request body of the wrong SHAPE (a null line, a line
 * that is a number, a body that is an array) is the caller's mistake. It must
 * come back as a 400 with a message that says what was wrong, never as a 500,
 * and it must leave nothing behind: no sale, payment, stock movement, audit
 * entry or outbox event.
 */
describe('request body shapes', () => {
  let store: SeededStore;
  let till: TillUiHandle;
  let base: string;
  let cashier: string;
  let manager: string;
  let admin: string;
  let pendingPaymentId: string;

  const MANAGER_PIN = '4321';
  const WRITE_TABLES = [
    'sales',
    'sale_items',
    'payments',
    'stock_movements',
    'audit_log',
    'outbox',
    'approvals',
    'checkout_requests',
  ] as const;

  const counts = () =>
    Object.fromEntries(
      WRITE_TABLES.map((table) => [table, get<{ n: number }>(store.db, `SELECT COUNT(*) AS n FROM ${table}`)!.n]),
    );

  const auth = (token: string) => ({ 'content-type': 'application/json', authorization: `Bearer ${token}` });

  async function login(userId: string, pin: string): Promise<string> {
    const response = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ userId, pin }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { token: string }).token;
  }

  const water = () => store.products['WATER-500']!;

  beforeAll(async () => {
    store = seedStore();
    openShift(store.db, { deviceId: store.deviceId, userId: store.cashier.user_id, openingFloat: 0 });
    const boss = createUser(store.db, {
      deviceId: store.deviceId,
      fullName: 'Yaw Manager',
      role: 'manager',
      pin: MANAGER_PIN,
    });
    receiveGoods(store.db, {
      deviceId: store.deviceId,
      supplierId: store.supplier.supplier_id,
      receivedBy: store.manager.user_id,
      reference: 'INV-SHAPES-1',
      lines: [{ productId: water().product_id, quantity: 50, unitCost: 90 }],
    });
    // The sweep below sends dozens of malformed logins from one address; the
    // per-address PIN limit (tests/multi-till.test.ts) would rightly stop them.
    // Raised here so this file keeps testing body shapes, not the limiter.
    till = await startTillUi(store.db, { port: 0, deviceId: store.deviceId, pinFailureLimit: 1_000 });
    base = `http://127.0.0.1:${till.port}`;
    cashier = await login(store.cashier.user_id, '1234');
    manager = await login(boss.user_id, MANAGER_PIN);
    const owner = createUser(store.db, { fullName: 'Efua Admin', role: 'admin', pin: '7788' });
    admin = await login(owner.user_id, '7788');

    // One MoMo payment taken by hand, still pending, so the confirm and
    // not-received handlers get as far as reading their bodies.
    const lines = [{ productId: water().product_id, quantity: 1 }];
    const quote = (await (
      await fetch(`${base}/api/quote`, { method: 'POST', headers: auth(cashier), body: JSON.stringify({ lines }) })
    ).json()) as { total: number };
    const sale = await fetch(`${base}/api/checkout`, {
      method: 'POST',
      headers: auth(cashier),
      body: JSON.stringify({
        lines,
        payments: [{ method: 'momo_mtn', amount: quote.total, reference: 'SHAPES-MTN-0001' }],
      }),
    });
    expect(sale.status).toBe(201);
    pendingPaymentId = ((await sale.json()) as { paymentId: string }).paymentId;
  });

  afterAll(async () => {
    await till.close();
  });

  async function post(path: string, rawBody: string, token = cashier): Promise<{ status: number; body: { error?: string } }> {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: auth(token), body: rawBody });
    return { status: response.status, body: (await response.json()) as { error?: string } };
  }

  const malformedLines: Array<[string, unknown, RegExp]> = [
    ['a null line', [null], /lines\[0\] must be an object/],
    ['a number line', [1], /lines\[0\] must be an object/],
    ['a string line', ['x'], /lines\[0\] must be an object/],
    ['an array line', [[]], /lines\[0\] must be an object/],
    ['an empty object line', [{}], /lines\[0\]\.productId must be a non-empty string/],
    ['a string quantity', [{ productId: 'p', quantity: '2' }], /lines\[0\]\.quantity must be a number/],
    ['an object discount', [{ productId: 'p', quantity: 1, discount: {} }], /lines\[0\]\.discount must be a number/],
    ['a string lines', 'water', /lines must be an array/],
    ['an object lines', { 0: {} }, /lines must be an array/],
    ['a null lines', null, /lines must be an array/],
  ];

  for (const [label, lines, message] of malformedLines) {
    it(`checkout with ${label} is a 400 that writes nothing`, async () => {
      const before = counts();
      const result = await post('/api/checkout', JSON.stringify({ lines, paymentMethod: 'cash' }));
      expect(result.status).toBe(400);
      expect(result.body.error).toMatch(message);
      expect(counts()).toEqual(before);
    });
  }

  const nonObjectBodies: Array<[string, string]> = [
    ['null', 'null'],
    ['an array', JSON.stringify([{ productId: 'p', quantity: 1 }])],
    ['a string', '"lines"'],
    ['a number', '42'],
    ['a boolean', 'true'],
  ];

  for (const [label, raw] of nonObjectBodies) {
    it(`checkout with ${label} as the body is a 400 that writes nothing`, async () => {
      const before = counts();
      const result = await post('/api/checkout', raw);
      expect(result.status).toBe(400);
      expect(result.body.error).toMatch(/request body must be a JSON object/);
      expect(counts()).toEqual(before);
    });
  }

  it('checkout with body that is not JSON at all is a 400 that writes nothing', async () => {
    const before = counts();
    const result = await post('/api/checkout', '{"lines": [');
    expect(result.status).toBe(400);
    expect(result.body.error).toMatch(/not valid JSON/);
    expect(counts()).toEqual(before);
  });

  it('a well-formed checkout still sells (the validation does not refuse good carts)', async () => {
    const result = await post(
      '/api/checkout',
      JSON.stringify({ lines: [{ productId: water().product_id, quantity: 2, discount: 0 }], paymentMethod: 'cash' }),
    );
    expect(result.status).toBe(201);
  });

  // Every POST handler, every malformed shape: never a 5xx, never a write.
  const SHAPES: string[] = [
    'null',
    '[]',
    '[1]',
    '"x"',
    '7',
    'false',
    '{"lines": [',
    '{"lines": [null]}',
    '{"lines": [1]}',
    '{"lines": "x"}',
    '{"payments": [null]}',
    '{"payments": "cash"}',
    '{"approval": "x"}',
    '{"approval": [1]}',
    '{"approval": {"approverId": 1, "pin": [], "reason": {}}}',
    '{"userId": {}, "pin": [], "deviceId": 5}',
    '{"openingFloat": "lots"}',
    '{"openingFloat": {}}',
    '{"limitBp": null}',
    '{"limitBp": "2000"}',
    '{"sku": {}, "name": [], "unitPrice": "9"}',
    '{"paymentId": {}}',
    '{"paymentId": 12}',
    '{"checkoutKey": {}}',
    '{"payments": [{"method": "cash", "amount": 150, "tendered": "lots"}]}',
    '{"payments": [{"method": "cash", "amount": 150, "tendered": {}}]}',
    '{"lines": [{"itemId": 5, "quantity": "1"}]}',
    '{"lines": [{"itemId": "x", "quantity": 1}], "refundMethod": {}}',
    '{"refundMethod": "cash", "reference": []}',
    '{"denominations": "x"}',
    '{"denominations": {"2000": "2"}}',
    '{"denominations": {"2000": 1}, "note": 7}',
    '{"limit": "5"}',
    '{"csv": 5, "dryRun": "yes"}',
    '{"kind": {}, "csv": "sku\\n"}',
  ];

  const handlers = (): Array<[string, string]> => [
    ['/api/login', cashier],
    [`/api/products/${water().product_id}`, manager],
    ['/api/settings/discount-limit', manager],
    ['/api/shift', cashier],
    ['/api/quote', cashier],
    ['/api/checkout', cashier],
    ['/api/payments/mobile-money/initiate', cashier],
    [`/api/payments/${pendingPaymentId}/confirm`, manager],
    [`/api/payments/${pendingPaymentId}/not-received`, manager],
    ['/api/shift/close', cashier],
    ['/api/users', admin],
    ['/api/products', manager],
    ['/api/stock/receive', manager],
    ['/api/backup', admin],
    ['/api/pair', cashier],
    [`/api/sales/${anySaleId()}/print`, cashier],
    [`/api/sales/${anySaleId()}/refund`, cashier],
    [`/api/sales/${anySaleId()}/void`, cashier],
    ['/api/cart/void', cashier],
    ['/api/settings/cash-variance-limit', manager],
    ['/api/shifts/no-such-shift/z-report/print', manager],
    ['/api/import/products', admin],
    ['/api/import/opening-stock', admin],
  ];
  const anySaleId = () => (store.db.prepare("SELECT sale_id FROM sales WHERE kind = 'sale' LIMIT 1").get() as { sale_id: string }).sale_id;

  // Some of these shapes are a valid object with no known fields (a product
  // edit that changes nothing is still an edit), so this sweep asserts only
  // that no handler crashes; the no-write guarantee is asserted for checkout above.
  it('no POST handler answers a malformed body with a 5xx', async () => {
    const failures: string[] = [];
    for (const [path, token] of handlers()) {
      for (const raw of SHAPES) {
        const result = await post(path, raw, token);
        if (result.status >= 500) failures.push(`${path} ${raw} -> ${result.status} ${result.body.error ?? ''}`);
      }
    }
    expect(failures).toEqual([]);
    // About a thousand requests, some checking PINs: slow on a busy machine.
  }, 120_000);

  it('logout ignores a malformed body without a 5xx', async () => {
    const throwaway = await login(store.cashier.user_id, '1234');
    for (const raw of SHAPES) {
      const result = await post('/api/logout', raw, throwaway);
      expect(result.status).toBeLessThan(500);
    }
  });
});
