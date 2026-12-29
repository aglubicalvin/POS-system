import { run, transaction, type Db } from '../db/db.ts';
import { assertApproval, createApproval, type ApprovalRow } from '../domain/approvals.ts';
import { appendAudit } from '../domain/audit.ts';
import {
  ChangedRequestError,
  entriesNotInCopy,
  masked,
  queueCustomerEntry,
  readCustomerEntry,
  readCustomerId,
  savedBefore,
  type CustomerEntry,
} from '../domain/customer-details.ts';
import { assertCan, can, PermissionError, type Capability, type Role } from '../domain/permissions.ts';
import type { Sealer } from '../domain/sealed-payload.ts';
import { customersById, findCustomers, rememberCustomer } from '../domain/shop-customers.ts';
import type { ShopSync } from '../sync/shop-sync.ts';
import { staffKey } from './static/shared/staff-number.js';

/**
 * What the till's pages ask about the office: its hire purchase and payroll lists, the sync,
 * and customers. Everything shown comes from the read-only copy that the sync keeps in memory.
 *
 *   GET  /api/shop/status             every paired till, logged in or not: when it last synced
 *   GET  /api/shop/contracts          managers and admins; each opening is in the activity log
 *   GET  /api/shop/payroll            managers and admins; each opening is in the activity log
 *   GET  /api/shop/problems           managers and admins: what the office didn't accept yet
 *   POST /api/shop/problems/retry     managers and admins: try all of it again now
 *   POST /api/shop/problems/remove    managers and admins: take out customer details
 *   GET  /api/shop/customers          everyone: masked, and nothing about contracts
 *   POST /api/shop/customers/find     everyone: a few customers for a sale, by name, telephone or number
 *   POST /api/shop/customers/approve  a manager's PIN, for one customer in the next 15 minutes
 *   POST /api/shop/customers          a new customer, private details or a witness
 */
export interface ShopConnectionParts {
  sync: ShopSync;
  sealer: Sealer;
}

export interface Person {
  userId: string;
  role: Role;
  deviceId: string;
}

export interface DeskReply {
  status: number;
  body: unknown;
}

/** Checks a manager's PIN the way every approval on the till does. */
export type CheckManager = (
  body: Record<string, unknown>,
  capability: Capability,
) => { approverId: string; approverRole: Role; reason: string } | DeskReply;

const NOT_CONNECTED = "This till isn't connected to the office yet. An admin does that on the server PC.";
const APPROVAL_COUNTS_FOR_MS = 15 * 60_000;
/** What an approval names until it is used: this, with the customer's ID or `NEW_CUSTOMER`. */
const APPROVED_FOR = 'customer.approved';
const NEW_CUSTOMER = 'new';

type Row = Record<string, any>;

interface CustomerForTill {
  customerId: string;
  /** Such as C-0048. */
  number: string | null;
  fullName: string;
  staffNumber: string | null;
  company: string | null;
  phone: string | null;
  isActive: boolean;
  /** Something of it isn't in the office yet. */
  waiting: boolean;
  ghanaCard: string | null;
  hasDistrictStation: boolean;
  witnesses: Row[];
}

export class ShopDesk {
  readonly #db: Db;
  readonly #shop: ShopConnectionParts | undefined;

  constructor(db: Db, shop: ShopConnectionParts | undefined) {
    this.#db = db;
    this.#shop = shop;
  }

  status(): Record<string, unknown> {
    return this.#shop ? { connected: true, ...this.#shop.sync.status() } : { connected: false };
  }

  /** The answer to a call by somebody who is logged in, or null when there is no such call. */
  async answer(call: string, person: Person, body: Record<string, unknown>, checkManager: CheckManager): Promise<DeskReply | null> {
    switch (call) {
      case 'GET /api/shop/contracts':
        return this.#list('contracts', 'hp.list_opened', person);
      case 'GET /api/shop/payroll':
        return this.#list('payroll', 'payroll.list_opened', person);
      case 'GET /api/shop/problems':
        assertCan(person.role, 'office.view');
        return ok(this.#connected().sync.problems());
      case 'POST /api/shop/problems/retry':
        assertCan(person.role, 'office.view');
        await this.#connected().sync.retry();
        return ok(this.#sync());
      case 'POST /api/shop/problems/remove': {
        assertCan(person.role, 'office.view');
        const removed = await this.#connected().sync.remove(String(body.eventId ?? ''), person);
        return ok({ removed, ...this.#sync() });
      }
      case 'GET /api/shop/customers': {
        const { sync, sealer } = this.#connected();
        const list = this.#customers();
        const known = customersById(this.#db, sealer, list.map((each) => each.customerId));
        const customers = list.map((each) => ({ ...each, number: known.get(each.customerId)?.number ?? null }));
        this.#log(person, 'customer.list_opened', customers.length);
        return ok({ at: sync.copy()?.at ?? null, customers });
      }
      case 'POST /api/shop/customers/find':
        return ok({ customers: findCustomers(this.#db, this.#connected().sealer, typeof body.text === 'string' ? body.text.slice(0, 120) : '') });
      case 'POST /api/shop/customers/approve':
        this.#connected();
        return this.#approve(person, readCustomerId(body), checkManager(body, 'customer.details'));
      case 'POST /api/shop/customers':
        return this.#save(person, body);
      default:
        return null;
    }
  }

  #connected(): ShopConnectionParts {
    if (!this.#shop) throw new NotConnectedError(NOT_CONNECTED);
    return this.#shop;
  }

  #sync(): Record<string, unknown> {
    return { status: this.status(), problems: this.#connected().sync.problems() };
  }

  #list(name: 'contracts' | 'payroll', action: string, person: Person): DeskReply {
    assertCan(person.role, 'office.view');
    const copy = this.#connected().sync.copy();
    const rows = copy?.data[name] ?? [];
    if (copy) this.#log(person, action, rows.length);
    return ok({ at: copy?.at ?? null, [name]: rows });
  }

  #log(person: Person, action: string, shown: number): void {
    appendAudit(this.#db, { deviceId: person.deviceId, actorId: person.userId, action, entityType: 'office_copy', details: { shown } });
  }

  /** The office's customers, with what was typed in here since. Never more than a mask of a private value. */
  #customers(): Array<Omit<CustomerForTill, 'number'>> {
    const { sync, sealer } = this.#connected();
    const copy = sync.copy()?.data;
    const details = new Map((copy?.private ?? []).map((row) => [row.customer_id, row as Row]));
    const list = new Map<string, Omit<CustomerForTill, 'number'>>();
    for (const row of (copy?.customers ?? []) as Row[]) {
      const own = details.get(row.customer_id);
      list.set(row.customer_id, {
        customerId: row.customer_id, fullName: row.full_name, staffNumber: row.staff_number, company: row.company, phone: row.phone,
        isActive: row.is_active, waiting: false, ghanaCard: own?.ghana_card ?? null, hasDistrictStation: own?.has_district_station ?? false,
        witnesses: ((own?.witnesses ?? []) as Row[]).map((w) => ({
          fullName: w.full_name, phone: w.phone, ghanaCard: w.ghana_card, hasAddress: w.has_address,
          formSignedOn: w.form_signed_on, formCheckedBy: w.form_checked_by,
        })),
      });
    }
    for (const { type, values: v, sent } of entriesNotInCopy(this.#db, sealer)) {
      if (type === 'customer.added') {
        list.set(v.customerId, {
          customerId: v.customerId, fullName: v.fullName, staffNumber: v.staffNumber, company: v.company, phone: v.phone && masked.phone(v.phone),
          isActive: true, waiting: false, ghanaCard: null, hasDistrictStation: false, witnesses: [],
        });
      }
      const customer = list.get(v.customerId);
      if (!customer) continue;
      customer.waiting ||= !sent;
      if (v.ghanaCard && type === 'customer.private_saved') customer.ghanaCard = masked.card(v.ghanaCard);
      if (v.districtStation) customer.hasDistrictStation = true;
      if (type === 'hp.witness_saved') {
        customer.witnesses.push({
          fullName: masked.name(v.fullName), phone: v.phone && masked.phone(v.phone), ghanaCard: v.ghanaCard && masked.card(v.ghanaCard),
          hasAddress: Boolean(v.address), formSignedOn: v.formSignedOn, formCheckedBy: null,
        });
      }
    }
    return [...list.values()].sort((a, b) => a.fullName.localeCompare(b.fullName));
  }

  #approve(person: Person, customerId: string | null, verdict: ReturnType<CheckManager>): DeskReply {
    if ('status' in verdict) return verdict;
    const approval = createApproval(this.#db, {
      deviceId: person.deviceId,
      requestedBy: person.userId,
      approverId: verdict.approverId,
      approverRole: verdict.approverRole,
      action: 'customer.details',
      entityType: APPROVED_FOR,
      entityId: customerId ?? NEW_CUSTOMER,
      reason: verdict.reason,
    });
    return { status: 201, body: { approvalId: approval.approval_id } };
  }

  #save(person: Person, body: Record<string, unknown>): DeskReply {
    const { sync, sealer } = this.#connected();
    const entry = readCustomerEntry(body);
    // Asked again after an answer that got lost: nothing new happens, so nobody has to approve it again.
    const before = savedBefore(this.#db, sealer, entry);
    if (before) return { status: 201, body: { customerId: before } };

    let customerId;
    try {
      customerId = transaction(this.#db, () => {
        const approval = can(person.role, 'customer.details') ? null : this.#approval(person, body.approvalId, entry);
        this.#checkCustomer(entry);
        const id = queueCustomerEntry(this.#db, sealer, {
          entry, deviceId: person.deviceId, enteredBy: person.userId, approvedBy: approval?.approved_by ?? person.userId,
        });
        if (entry.customerId === null) rememberCustomer(this.#db, sealer, id, { name: entry.fullName!, phone: entry.phone, staffNumber: entry.staffNumber });
        // Used now, and never again.
        if (approval) run(this.#db, "UPDATE approvals SET entity_type = 'customer', entity_id = ? WHERE approval_id = ?", id, approval.approval_id);
        return id;
      });
    } catch (error) {
      if (!(error instanceof PermissionError)) throw error;
      return { status: 403, body: { code: 'approval_required', error: 'A manager has to approve this with their PIN.' } };
    }
    void sync.syncNow();
    return { status: 201, body: { customerId } };
  }

  /** One approval is for the customer the manager was asked about, by the same cashier on the same till, soon after. */
  #approval(person: Person, approvalId: unknown, entry: CustomerEntry): ApprovalRow {
    const approval = assertApproval(this.#db, typeof approvalId === 'string' ? approvalId : null, 'customer.details', person.deviceId);
    const age = Date.now() - Date.parse(approval.created_at);
    const meant = approval.entity_type === APPROVED_FOR && approval.entity_id === (entry.customerId ?? NEW_CUSTOMER);
    if (approval.requested_by !== person.userId || !meant || age > APPROVAL_COUNTS_FOR_MS) {
      throw new PermissionError('this approval was for something else');
    }
    return approval;
  }

  /** What the office would refuse later is said now, while the customer is still there. */
  #checkCustomer(entry: CustomerEntry): void {
    const customers = this.#customers();
    if (entry.customerId !== null) {
      if (!customers.some((each) => each.customerId === entry.customerId)) {
        throw new ChangedRequestError("This customer isn't in the list any more. Open the list again.");
      }
      return;
    }
    const key = staffKey(entry.staffNumber);
    const same = key && customers.find((each) => staffKey(each.staffNumber) === key);
    if (same) throw new ChangedRequestError(`Staff number ${same.staffNumber} is ${same.fullName}. Open that customer in the list instead.`);
  }
}

class NotConnectedError extends ChangedRequestError {
  override name = 'NotConnectedError';
}

function ok(body: unknown): DeskReply {
  return { status: 200, body };
}
