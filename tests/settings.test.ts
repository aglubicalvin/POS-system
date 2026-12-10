import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.ts';
import { checkDiscount } from '../src/domain/permissions.ts';
import { cashierDiscountLimitBp, setCashierDiscountLimitBp } from '../src/domain/settings.ts';
import { seedStore } from './helpers.ts';

/**
 * The cashier discount limit is a till setting (default 5%, pending the
 * owner's confirmation). It lives in till_settings, a device-only table that
 * migration 0002 creates, so it is not part of the schema shared with the server.
 */
describe('cashier discount limit setting', () => {
  it('defaults to 5% and is created by migration 0002', () => {
    const db = openDb(':memory:');
    expect(db.prepare("SELECT name FROM schema_migrations WHERE version = '0002'").get()).toEqual({ name: 'till_settings' });
    expect(cashierDiscountLimitBp(db)).toBe(500);
  });

  it('is changed by a manager, logged, and validated', () => {
    const store = seedStore();
    expect(() => setCashierDiscountLimitBp(store.db, { limitBp: 1000, userId: store.cashier.user_id, deviceId: store.deviceId })).toThrow();
    for (const bad of [-1, 10001, 2.5]) {
      expect(() => setCashierDiscountLimitBp(store.db, { limitBp: bad, userId: store.manager.user_id, deviceId: store.deviceId })).toThrow();
    }
    setCashierDiscountLimitBp(store.db, { limitBp: 1000, userId: store.manager.user_id, deviceId: store.deviceId });
    expect(cashierDiscountLimitBp(store.db)).toBe(1000);
    const audit = store.db.prepare("SELECT actor_id, details FROM audit_log WHERE action = 'setting.changed'").get() as {
      actor_id: string;
      details: string;
    };
    expect(audit.actor_id).toBe(store.manager.user_id);
    expect(JSON.parse(audit.details)).toMatchObject({ key: 'cashier_discount_limit_bp', oldValue: 500, newValue: 1000 });
  });

  it('checkDiscount uses the limit it is given, in exact pesewas', () => {
    expect(checkDiscount('cashier', 100, 1000, 1000).needsApproval).toBe(false);
    expect(checkDiscount('cashier', 101, 1000, 1000).needsApproval).toBe(true);
    expect(checkDiscount('cashier', 50, 1000).needsApproval).toBe(false); // default 5%
    expect(checkDiscount('cashier', 51, 1000).needsApproval).toBe(true);
  });
});
