import { all, get, nowIso, run, transaction, type Db, type SqlValue } from '../db/db.ts';
import { forgetSentEntries, isCustomerRecord, removeEntry } from '../domain/customer-details.ts';
import { followOfficeCustomers } from '../domain/shop-customers.ts';
import { queueChangedRows, STAFF_FIELDS } from '../domain/outbox-rows.ts';
import { findEvent, markAcked, markFailed, type OutboxRow } from '../domain/outbox.ts';
import type { Sealer } from '../domain/sealed-payload.ts';
import { toSyncEvent } from './client.ts';
import { applyOfficeStock, followOfficePrices } from './office-changes.ts';
import { ShopError, type OfficeCopy, type RecordAnswer, type ShopClient, type ShopRecord } from './shop-client.ts';

/**
 * Keeps Supabase up to date with everything that happens on the shop's tills.
 *
 * Selling never waits for this: a sale is saved on the till server together with its record
 * in the outbox, and this sends what is in there, for every till, in the order it happened.
 *
 * - A record counts as sent only when Supabase says it is saved. Without an answer it is
 *   sent again, and its ID keeps it from being saved twice.
 * - Every record gets its own answer. One that is refused is kept with the reason for the
 *   manager and tried again later; the others go on. When Supabase itself is in trouble,
 *   no record gets the blame.
 * - Without internet it tries again, less and less often, and nothing is lost.
 * - Customers typed in at a till wait sealed. They are opened here, just before they are sent.
 */

/** Supabase gives the public key 3 seconds for a call. Fifty sales take a tenth of one. */
const MOST_AT_ONCE = 50;
/** So many records that fail one after the other: then it may not be the records. */
const IN_A_ROW = 5;
const EVERY_MS = 20_000;
const SLOWEST_MS = 5 * 60_000;
const REFUSED_AGAIN_MS = 10 * 60_000;
/** Asking the office for a bit more than what is new catches changes that were saved slowly. */
const OVERLAP_MS = 24 * 60 * 60_000;
const CLOCK_MAY_BE_OFF_MS = 2 * 60_000;

export interface SyncStatus {
  /** When everything was last sent and fetched. Kept when the till server restarts. */
  lastSyncedAt: string | null;
  /** Records Supabase doesn't have yet, refused ones included. */
  toSend: number;
  refused: number;
  /** Why the last try didn't work; null when it did. */
  problem: string | null;
  /** How far this PC's clock is ahead (or behind, below zero) in minutes; null when it is right. */
  clockAheadMinutes: number | null;
}

/** A record that needs a person, or that has been waiting for another one. */
export interface SyncProblem {
  eventId: string;
  what: string;
  till: string;
  at: string;
  refused: boolean;
  reason: string;
  /** Only customer details can be taken out. A sale, a payment or stock has to arrive. */
  canRemove: boolean;
}

export interface ShopSyncOptions {
  /** The server PC's own till. Changes that belong to no till are sent in its name. */
  deviceId?: string;
  /** Opens the customer details that wait in the outbox. */
  sealer?: Sealer;
  everyMs?: number;
  log?: (message: string) => void;
}

export class ShopSync {
  readonly #db: Db;
  readonly #shop: Pick<ShopClient, 'push' | 'pull'>;
  readonly #deviceId: string;
  readonly #sealer: Sealer | undefined;
  readonly #everyMs: number;
  readonly #log: (message: string) => void;

  #running: Promise<void> | undefined;
  #timer: NodeJS.Timeout | undefined;
  #stop = new AbortController();
  #started = false;
  #failures = 0;
  #atOnce = MOST_AT_ONCE;
  #problem: string | null = null;
  #clockAheadMs = 0;
  #copy: { id: string | null; at: string; data: OfficeCopy } | null = null;

  constructor(db: Db, shop: Pick<ShopClient, 'push' | 'pull'>, options: ShopSyncOptions = {}) {
    this.#db = db;
    this.#shop = shop;
    this.#deviceId = options.deviceId ?? 'server';
    this.#sealer = options.sealer;
    this.#everyMs = options.everyMs ?? EVERY_MS;
    this.#log = options.log ?? (() => {});
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#next(0);
  }

  /** Doesn't wait for a slow answer: what was on its way is sent again after the restart. */
  async stop(): Promise<void> {
    this.#started = false;
    clearTimeout(this.#timer);
    this.#stop.abort();
    await this.#running;
  }

  /** Send and fetch now, or join the try that is going on. Never throws: see `status`. */
  syncNow(): Promise<void> {
    this.#running ??= this.#once().finally(() => {
      this.#running = undefined;
    });
    return this.#running;
  }

  /** Try the refused records again as well, for example after a product code was corrected. */
  async retry(): Promise<void> {
    await this.#running;
    run(this.#db, "UPDATE outbox SET status = 'pending' WHERE status = 'failed'");
    await this.syncNow();
  }

  /** Take out customer details that a manager doesn't want sent. Returns how many records. */
  async remove(eventId: string, by: { userId: string; deviceId: string }): Promise<number> {
    while (this.#running) await this.#running;
    const removed = removeEntry(this.#db, eventId, by);
    // The office may have this customer after all: its next answer is a whole copy again, which brings them back.
    if (this.#copy) this.#copy = { ...this.#copy, id: null };
    return removed;
  }

  status(): SyncStatus {
    const counts = get<{ refused: number; all_of_them: number }>(
      this.#db,
      "SELECT COALESCE(SUM(status = 'failed'), 0) AS refused, COUNT(*) AS all_of_them FROM outbox WHERE status IN ('pending', 'sent', 'failed')",
    )!;
    return {
      lastSyncedAt: this.#kept('last_synced_at'),
      toSend: counts.all_of_them,
      refused: counts.refused,
      problem: this.#problem,
      clockAheadMinutes: Math.abs(this.#clockAheadMs) > CLOCK_MAY_BE_OFF_MS ? Math.round(this.#clockAheadMs / 60_000) : null,
    };
  }

  /** The error list for the manager, oldest first. */
  problems(limit = 200): SyncProblem[] {
    return all<OutboxRow & { till: string | null }>(
      this.#db,
      `SELECT o.*, d.name AS till FROM outbox o LEFT JOIN devices d ON d.device_id = o.device_id
        WHERE o.status = 'failed' OR (o.status IN ('pending', 'sent') AND o.last_error IS NOT NULL)
        ORDER BY o.rowid LIMIT ?`,
      limit,
    ).map((row) => ({
      eventId: row.event_id,
      what: isCustomerRecord(row) ? this.#describeCustomer(row) : describe(row),
      till: row.till ?? row.device_id,
      at: row.created_at,
      refused: row.status === 'failed',
      reason: row.last_error ?? '',
      canRemove: isCustomerRecord(row),
    }));
  }

  /** What the office has on hire purchase, payroll and customers, as it was at `at`. Never on disk. */
  copy(): { at: string; data: OfficeCopy } | null {
    return this.#copy;
  }

  #next(delayMs: number): void {
    this.#timer = setTimeout(() => {
      void this.syncNow().then(() => {
        if (this.#started) this.#next(Math.min(SLOWEST_MS, this.#everyMs * 2 ** this.#failures));
      });
    }, delayMs);
    this.#timer.unref();
  }

  async #once(): Promise<void> {
    if (this.#stop.signal.aborted) this.#stop = new AbortController();
    try {
      await queueChangedRows(this.#db, this.#deviceId, this.#stop.signal);
      run(
        this.#db,
        "UPDATE outbox SET status = 'pending' WHERE status = 'failed' AND sent_at < ?",
        new Date(Date.now() - REFUSED_AGAIN_MS).toISOString(),
      );
      let sent = await this.#sendAll();
      // What waited for another record gets through once that one has.
      for (let round = 0; round < 2 && sent.saved > 0 && sent.waiting > 0 && sent.alone.length === 0; round += 1) {
        sent = await this.#sendAll();
      }
      // This fails as well when Supabase is in trouble. So whoever fails after it is to blame.
      await this.#askOffice();
      for (const { event_id: id } of sent.alone) {
        const row = findEvent(this.#db, id); // as it is now: a newer record may have taken its place, or a part of it
        if (!row || row.status === 'acked') continue;
        await this.#send([row]).catch((error) => markFailed(this.#db, id, blame(error).message));
      }
      this.#keep('last_synced_at', nowIso());
      if (this.#problem !== null) this.#log('sync works again');
      this.#problem = null;
      this.#failures = 0;
    } catch (error) {
      if (this.#stop.signal.aborted) return;
      const problem = error instanceof Error ? error.message : String(error);
      if (problem !== this.#problem) this.#log(`sync: ${problem}`);
      this.#problem = problem;
      this.#failures = Math.min(this.#failures + 1, 10);
    }
  }

  /**
   * Through everything that isn't saved in Supabase yet, a batch at a time. A record that
   * fails on its own steps aside for the others, and comes back in `alone`. Next time it has
   * its turn after all others.
   */
  async #sendAll(): Promise<{ saved: number; waiting: number; alone: OutboxRow[] }> {
    let [saved, waiting, inARow] = [0, 0, 0];
    let after: Place = { sent_at: null, place: 0 };
    const alone: OutboxRow[] = [];
    while (inARow < IN_A_ROW) {
      const batch = unsent(this.#db, after, this.#atOnce);
      const last = batch.at(-1);
      if (!last) break;
      try {
        const settled = await this.#send(batch);
        saved += settled.saved;
        waiting += settled.waiting;
        inARow = 0;
        this.#atOnce = Math.min(MOST_AT_ONCE, this.#atOnce * 2);
      } catch (error) {
        blame(error);
        if (batch.length > 1) {
          this.#atOnce = Math.ceil(batch.length / 2);
          continue;
        }
        alone.push(last);
        inARow += 1;
      }
      after = last;
    }
    return { saved, waiting, alone };
  }

  async #send(rows: OutboxRow[]): Promise<{ saved: number; waiting: number }> {
    const records = this.#toShopRecords(rows);
    if (records.length === 0) return { saved: 0, waiting: 0 };
    const { results } = await this.#shop.push(records, this.#stop.signal);
    return settle(this.#db, rows, results);
  }

  /** As they are sent. Details that this shop key can't open step aside for a manager to see. */
  #toShopRecords(rows: OutboxRow[]): ShopRecord[] {
    return rows.flatMap((row) => {
      const record = toShopRecord(row);
      if (!isCustomerRecord(row)) return [record];
      const payload = this.#sealer?.open(record.payload);
      if (payload) return [{ ...record, payload }];
      markFailed(this.#db, row.event_id, 'typed in before the shop key changed: remove it here and type it in again');
      return [];
    });
  }

  #describeCustomer(row: OutboxRow): string {
    const values = this.#sealer?.open(JSON.parse(row.payload));
    if (!values) return 'Customer details';
    if (row.event_type === 'customer.added') return `New customer: ${values.fullName}`;
    const known = this.#copy?.data.customers.find((customer) => customer.customer_id === row.aggregate_id)?.full_name;
    const added = known ?? this.#sealer?.open(JSON.parse(
      get<{ payload: string }>(this.#db, "SELECT payload FROM outbox WHERE event_type = 'customer.added' AND aggregate_id = ?", row.aggregate_id)?.payload ?? '{}',
    ))?.fullName;
    return `${row.event_type === 'hp.witness_saved' ? 'Witness' : 'Private details'} of ${added ?? 'a customer'}`;
  }

  async #askOffice(): Promise<void> {
    const [first, last] = [this.#kept('first_pull_at'), this.#kept('last_pull_at')];
    // The till starts with its own stock and prices, so nothing from before the first time.
    const since = first && last ? new Date(Math.max(Date.parse(first), Date.parse(last) - OVERLAP_MS)).toISOString() : null;
    const asked = Date.now();
    const answer = await this.#shop.pull(since, this.#copy?.id ?? null, this.#stop.signal);
    this.#clockAheadMs = (asked + Date.now()) / 2 - Date.parse(answer.at);
    const copy = answer.copy ? { id: answer.copyId, at: answer.at, data: answer.copy } : this.#copy && { ...this.#copy, at: answer.at };
    transaction(this.#db, () => {
      for (const change of answer.stock) applyOfficeStock(this.#db, change);
      followOfficePrices(this.#db, copy?.data.prices ?? [], this.#deviceId);
      if (answer.copy && this.#sealer) followOfficeCustomers(this.#db, this.#sealer, answer.copy.customers);
      forgetSentEntries(this.#db);
      this.#keep('first_pull_at', first ?? answer.at);
      this.#keep('last_pull_at', answer.at);
    });
    // Only now: with the ID of a copy that wasn't saved, the office wouldn't send it again.
    this.#copy = copy;
  }

  #kept(key: string): string | null {
    return get<{ value: string }>(this.#db, 'SELECT value FROM sync_state WHERE key = ?', key)?.value ?? null;
  }

  #keep(key: string, value: string): void {
    run(this.#db, 'INSERT INTO sync_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
  }
}

/** Where a record stands in the queue. `sent_at`: when it failed last, null = never. */
interface Place {
  sent_at: string | null;
  place: number;
}

/**
 * The next records that Supabase doesn't have. First those that never failed, in the order
 * things happened, then those that did, the longest ago first. So however many records fail
 * again and again, all others get their turn.
 */
function unsent(db: Db, after: Place, limit: number): Array<OutboxRow & Place> {
  const next = (which: string, ...values: SqlValue[]) =>
    all<OutboxRow & Place>(db, `SELECT rowid AS place, * FROM outbox WHERE status IN ('pending', 'sent') AND ${which} LIMIT ?`, ...values, limit);
  const neverFailed = after.sent_at === null ? next('sent_at IS NULL AND rowid > ? ORDER BY rowid', after.place) : [];
  if (neverFailed.length > 0) return neverFailed;
  return next('(sent_at, rowid) > (?, ?) ORDER BY sent_at, rowid', after.sent_at ?? '', after.sent_at === null ? 0 : after.place);
}

/** The error, when the records that were sent may be the reason for it. Any other is thrown on. */
function blame(error: unknown): ShopError {
  if (error instanceof ShopError && error.aboutRecords) return error;
  throw error;
}

function toShopRecord(row: OutboxRow): ShopRecord {
  const event = toSyncEvent(row);
  if (event.eventType !== 'user.upserted') return event;
  return { ...event, payload: Object.fromEntries(STAFF_FIELDS.map((field) => [field, event.payload[field]])) };
}

/** Write down what became of each record. One without an answer stays as it was. */
function settle(db: Db, batch: OutboxRow[], results: RecordAnswer[]): { saved: number; waiting: number } {
  const answers = new Map(results.map((result) => [result.eventId, result]));
  let [saved, waiting] = [0, 0];
  transaction(db, () => {
    for (const { event_id: id } of batch) {
      const answer = answers.get(id);
      if (answer?.status === 'applied' || answer?.status === 'duplicate') {
        markAcked(db, id);
        saved += 1;
      } else if (answer?.status === 'waiting') {
        run(db, 'UPDATE outbox SET attempts = attempts + 1, last_error = ? WHERE event_id = ?', answer.reason ?? 'waiting for another record', id);
        waiting += 1;
      } else if (answer) {
        markFailed(db, id, answer.reason ?? 'refused');
      }
    }
  });
  return { saved, waiting };
}

function describe(row: OutboxRow): string {
  const payload = JSON.parse(row.payload) as Record<string, unknown>;
  switch (row.event_type) {
    case 'sale.created':
      return `Sale ${payload.receiptNumber}`;
    case 'sale.voided':
      return `Void ${payload.receiptNumber}`;
    case 'sale.refunded':
      return `Refund ${payload.receiptNumber}`;
    case 'payment.updated':
      return 'Payment';
    case 'goods_received.created':
      return 'Goods received';
    case 'stock.movement':
      return 'Stock change';
    case 'shift.opened':
      return 'Start of a shift';
    case 'shift.closed':
      return 'End of a shift';
    case 'user.upserted':
      return `Staff: ${payload.full_name}`;
    case 'product.upserted':
      return `Product ${payload.sku} ${payload.name}`;
    default:
      return 'Record';
  }
}
