import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb, run } from '../src/db/db.ts';
import { assertApproval, createApproval } from '../src/domain/approvals.ts';
import { checkout } from '../src/domain/checkout.ts';
import { initiateMobileMoneyPayment, type MomoProvider } from '../src/domain/momo.ts';
import { confirmPayment, createPayment, PaymentError } from '../src/domain/payments.ts';
import { seedStore, type SeededStore } from './helpers.ts';

/** PR #9 pre-review round 3: database-level guarantees and domain error handling. */

const DIR = resolve(import.meta.dirname, '../test-results/round3');
const files: string[] = [];
afterEach(() => {
  for (const file of files.splice(0)) rmSync(file, { recursive: true, force: true });
});

function sale(store: SeededStore): string {
  return checkout(store.db, {
    deviceId: store.deviceId,
    cashierId: store.cashier.user_id,
    lines: [{ productId: store.products['WATER-500']!.product_id, quantity: 1 }],
  }).sale.sale_id;
}

function rawPayment(db: DatabaseSync, saleId: string, id: string, method: string, provider: string | null, ref: string): void {
  db.prepare(
    `INSERT INTO payments (payment_id, sale_id, method, amount, status, idempotency_key, provider, provider_ref,
                           failure_reason, reconciled_at, created_at, updated_at)
     VALUES (?, ?, ?, 100, 'confirmed', ?, ?, ?, NULL, NULL, '2026-12-01T09:00:00.000Z', '2026-12-01T09:00:00.000Z')`,
  ).run(id, saleId, method, `key-${id}`, provider, ref);
}

describe('payment references are unique at database level (migration 0003)', () => {
  it('rejects a second card or bank payment with the same reference, even with no provider', () => {
    const store = seedStore();
    const saleId = sale(store);
    rawPayment(store.db, saleId, 'p1', 'card', null, 'SLIP-9');
    expect(() => rawPayment(store.db, saleId, 'p2', 'card', null, ' slip-9 ')).toThrow(/UNIQUE/);
    rawPayment(store.db, saleId, 'p3', 'bank_transfer', null, 'SLIP-9'); // another method: allowed
    expect(store.db.prepare("SELECT version FROM schema_migrations WHERE version = '0003'").get()).toBeDefined();
  });

  it('refuses to migrate a database that already has duplicate references, and keeps every row', () => {
    const dir = resolve(DIR, `dupes-${process.pid}-${Date.now()}`);
    files.push(dir);
    mkdirSync(dir, { recursive: true });
    const file = resolve(dir, 'till.sqlite');
    // Build an "old" file: the current schema without migration 0003, holding duplicates.
    const old = openDb(file);
    old.exec('DROP INDEX IF EXISTS ux_payments_reference');
    old.exec("DELETE FROM schema_migrations WHERE version = '0003'");
    old.exec('PRAGMA foreign_keys = OFF');
    rawPayment(old, 'sale-x', 'd1', 'mobile_money', 'manual:mtn', 'TX-1');
    rawPayment(old, 'sale-y', 'd2', 'mobile_money', 'manual:mtn', 'tx-1');
    old.close();

    let opened: ReturnType<typeof openDb> | undefined;
    try {
      expect(() => (opened = openDb(file))).toThrow(/duplicate payment reference.*TX-1/i);
    } finally {
      opened?.close();
    }
    const check = new DatabaseSync(file);
    expect(check.prepare('SELECT COUNT(*) AS n FROM payments').get()).toEqual({ n: 2 });
    expect(check.prepare("SELECT version FROM schema_migrations WHERE version = '0003'").get()).toBeUndefined();
    check.close();
  });

  it('confirming with a used reference gives the same clear error', () => {
    const store = seedStore();
    const a = createPayment(store.db, { saleId: sale(store), method: 'mobile_money', amount: 100, provider: 'manual:mtn', providerRef: 'TX-50' });
    const b = createPayment(store.db, { saleId: sale(store), method: 'mobile_money', amount: 100, provider: 'manual:mtn' });
    expect(a.provider_ref).toBe('TX-50');
    expect(() => confirmPayment(store.db, b.payment_id, 'tx-50')).toThrow(PaymentError);
    expect(() => confirmPayment(store.db, b.payment_id, 'tx-50')).toThrow(/TX-50 was already used/i);
  });

  it('a provider handing back a used reference gives the same clear error', async () => {
    const store = seedStore();
    const provider = {
      name: 'fakepay',
      initiate: async () => ({ provider: 'fakepay', providerRef: 'FP-7' }),
      verify: async () => ({ status: 'pending' as const }),
    } as unknown as MomoProvider;
    const first = createPayment(store.db, { saleId: sale(store), method: 'mobile_money', amount: 100 });
    await initiateMobileMoneyPayment(store.db, first.payment_id, provider);
    const second = createPayment(store.db, { saleId: sale(store), method: 'mobile_money', amount: 100, idempotencyKey: 'second' });
    await expect(initiateMobileMoneyPayment(store.db, second.payment_id, provider)).rejects.toThrow(/FP-7 was already used/i);
  });
});

describe('checkout keys are unique at database level', () => {
  it('a checkout key can be stored once', () => {
    const store = seedStore();
    const saleId = sale(store);
    const insert = () =>
      run(
        store.db,
        `INSERT INTO checkout_requests (checkout_key, request_hash, sale_id, response_json, created_at)
         VALUES ('ck-1', 'h', ?, '{}', '2026-12-10T00:00:00.000Z')`,
        saleId,
      );
    insert();
    expect(insert).toThrow(/UNIQUE|PRIMARY KEY/);
  });
});

describe('openDb on a fresh clone', () => {
  it('creates the parent directory of a new database file', () => {
    const dir = resolve(DIR, `fresh-${process.pid}-${Date.now()}`);
    files.push(dir);
    const file = resolve(dir, 'nested', 'data', 'till.sqlite');
    const db = openDb(file);
    db.close();
    expect(existsSync(file)).toBe(true);
  });
});

describe('approvals re-check the approver at use time', () => {
  function approved(store: SeededStore): string {
    return createApproval(store.db, {
      deviceId: store.deviceId,
      requestedBy: store.cashier.user_id,
      approverId: store.manager.user_id,
      approverRole: 'manager',
      action: 'price.override',
      reason: 'test',
    }).approval_id;
  }

  it('accepts an approval while the approver is still a manager', () => {
    const store = seedStore();
    expect(assertApproval(store.db, approved(store), 'price.override', store.deviceId).approved_by).toBe(store.manager.user_id);
  });

  it('refuses an approval by a manager who has since been demoted', () => {
    const store = seedStore();
    const id = approved(store);
    run(store.db, "UPDATE users SET role = 'cashier' WHERE user_id = ?", store.manager.user_id);
    expect(() => assertApproval(store.db, id, 'price.override', store.deviceId)).toThrow(/no longer/i);
  });

  it('refuses an approval by an approver who has been deactivated', () => {
    const store = seedStore();
    const id = approved(store);
    run(store.db, 'UPDATE users SET is_active = 0 WHERE user_id = ?', store.manager.user_id);
    expect(() => assertApproval(store.db, id, 'price.override', store.deviceId)).toThrow(/deactivated|no longer/i);
  });
});

describe('every domain error maps to a 4xx response', () => {
  // Imported when the test runs, so the other tests in this file run (and fail on their own) without it.
  const errors = () => import('../src/domain/errors.ts');

  it('each exported *Error in src/domain extends DomainError and maps to 400-499', async () => {
    const { DomainError, domainErrorStatus } = await errors();
    const domainDir = resolve(import.meta.dirname, '../src/domain');
    const found: string[] = [];
    for (const file of readdirSync(domainDir).filter((f) => f.endsWith('.ts'))) {
      const module = (await import(resolve(domainDir, file))) as Record<string, unknown>;
      for (const [name, value] of Object.entries(module)) {
        if (typeof value !== 'function' || !(value.prototype instanceof Error)) continue;
        found.push(name);
        const error = new (value as new (message: string) => Error)('x');
        expect(error, `${file}: ${name}`).toBeInstanceOf(DomainError);
        const status = domainErrorStatus(error);
        expect(status, `${file}: ${name}`).toBeGreaterThanOrEqual(400);
        expect(status, `${file}: ${name}`).toBeLessThan(500);
      }
    }
    expect(found).toEqual(expect.arrayContaining(['AuthError', 'ShiftError', 'StockError', 'CheckoutError', 'PaymentError']));
  });

  it('a plain Error is not a domain error', async () => {
    const { domainErrorStatus } = await errors();
    expect(domainErrorStatus(new Error('boom'))).toBeUndefined();
  });
});
