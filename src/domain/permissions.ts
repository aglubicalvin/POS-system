import { DomainError } from './errors.ts';
/**
 * Role model and the controls the spec calls out: who may void, discount,
 * override a price, and adjust stock — and which of those need a second pair of
 * eyes (manager approval).
 */

export type Role = 'cashier' | 'manager' | 'admin';

export type Capability =
  | 'sale.create'
  | 'sale.void'
  | 'sale.refund'
  | 'sale.discount'
  | 'sale.discount.any'
  | 'price.override'
  | 'stock.adjust'
  | 'stock.adjust.large'
  | 'stock.disburse'
  | 'grn.receive'
  /** Look at the shop's suppliers, add them and change them. */
  | 'supplier.manage'
  | 'shift.open'
  | 'shift.close'
  | 'shift.approve'
  | 'payment.reconcile'
  | 'report.view'
  /** The till's sales report: every cashier's sales and the money received. */
  | 'report.sales'
  /** Read the till server's activity log. */
  | 'activity.view'
  | 'user.manage'
  | 'device.register'
  /** Change the cashier discount limit (a till setting). */
  | 'settings.discount'
  /** Look at the office's hire purchase and payroll lists, and at what it didn't accept. */
  | 'office.view'
  /** Approve a customer's private details that are typed in at a till. */
  | 'customer.details';

const MATRIX: Record<Role, readonly Capability[]> = {
  cashier: ['sale.create', 'sale.discount', 'shift.open', 'shift.close', 'grn.receive', 'report.view'],
  manager: [
    'sale.create', 'sale.void', 'sale.refund', 'sale.discount', 'sale.discount.any',
    'price.override', 'stock.adjust', 'stock.disburse', 'grn.receive', 'supplier.manage',
    'shift.open', 'shift.close', 'shift.approve', 'payment.reconcile',
    'report.view', 'report.sales', 'activity.view', 'device.register', 'settings.discount',
    'office.view', 'customer.details',
  ],
  admin: [
    'sale.create', 'sale.void', 'sale.refund', 'sale.discount', 'sale.discount.any',
    'price.override', 'stock.adjust', 'stock.adjust.large', 'stock.disburse', 'grn.receive', 'supplier.manage',
    'shift.open', 'shift.close', 'shift.approve', 'payment.reconcile',
    'report.view', 'report.sales', 'activity.view', 'user.manage', 'device.register', 'settings.discount',
    'office.view', 'customer.details',
  ],
};

/**
 * Default share of a line a cashier may discount unaided (5%); more needs a
 * manager. The till's actual limit is a setting (src/domain/settings.ts).
 */
export const CASHIER_MAX_DISCOUNT_BP = 500;

/** Above this quantity, an adjustment needs `stock.adjust.large` + approval. */
export const LARGE_ADJUSTMENT_QTY = 10;

export function capabilitiesFor(role: Role): readonly Capability[] {
  return MATRIX[role];
}

export function can(role: Role, capability: Capability): boolean {
  return MATRIX[role].includes(capability);
}

export function assertCan(role: Role, capability: Capability): void {
  if (!can(role, capability)) {
    throw new PermissionError(`role '${role}' is not permitted to '${capability}'`);
  }
}

export class PermissionError extends DomainError {
  override name = 'PermissionError';
  override readonly status = 403;
}

export interface DiscountCheck {
  allowed: boolean;
  /** True when the action is permitted only with a manager approval on record. */
  needsApproval: boolean;
  reason?: string;
}

/**
 * Decide whether a role may take `discount` minor units off a line whose gross
 * is `gross`, where a cashier's unaided limit is `limitBp`. Compared in exact
 * integers, so 5.01% is never rounded to 5%.
 * Returns needsApproval rather than throwing so the UI can ask for a manager PIN.
 */
export function checkDiscount(role: Role, discount: number, gross: number, limitBp = CASHIER_MAX_DISCOUNT_BP): DiscountCheck {
  if (!Number.isInteger(discount) || discount < 0 || discount > gross) {
    return { allowed: false, needsApproval: false, reason: 'discount must be whole pesewas between 0 and the line total' };
  }
  if (discount === 0) return { allowed: true, needsApproval: false };
  if (can(role, 'sale.discount.any')) return { allowed: true, needsApproval: false };
  if (!can(role, 'sale.discount')) {
    return { allowed: false, needsApproval: false, reason: `role '${role}' cannot discount` };
  }
  if (discount * 10000 > limitBp * gross) {
    return { allowed: true, needsApproval: true, reason: `a discount above ${limitBp / 100}% needs a manager` };
  }
  return { allowed: true, needsApproval: false };
}

export interface AdjustmentCheck {
  allowed: boolean;
  needsApproval: boolean;
  reason?: string;
}

/** Stock adjustments always need a reason code; large ones need approval. */
export function checkAdjustment(role: Role, quantityDelta: number): AdjustmentCheck {
  if (!can(role, 'stock.adjust')) {
    return { allowed: false, needsApproval: false, reason: `role '${role}' cannot adjust stock` };
  }
  const magnitude = Math.abs(quantityDelta);
  if (magnitude > LARGE_ADJUSTMENT_QTY && !can(role, 'stock.adjust.large')) {
    return { allowed: true, needsApproval: true, reason: 'large adjustment requires manager approval' };
  }
  if (magnitude > LARGE_ADJUSTMENT_QTY) {
    return { allowed: true, needsApproval: false, reason: 'admin standing authority' };
  }
  return { allowed: true, needsApproval: false };
}
