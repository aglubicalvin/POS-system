import type { SyncEvent } from './client.ts';

/**
 * The till server's line to Supabase: two database functions, `till_push` and `till_pull`
 * (migration 0014), called with the public key and this shop's own secret. Neither the
 * secret nor a record ever gets into an error message or a log line from here.
 */

/** `sync` in till.config.json. */
export interface ShopConnection {
  /** https://<project>.supabase.co */
  url: string;
  /** The project's public (publishable) key. By itself it opens nothing. */
  publicKey: string;
  /** This shop's secret. An admin makes it in the office and can cancel it there. */
  shopKey: string;
}

/** A record as it leaves the shop. */
export interface ShopRecord extends SyncEvent {
  /** What this PC's clock says as it is sent, so that Supabase can correct the times in it. */
  sentAt: string;
}

export interface RecordAnswer {
  eventId: string;
  /** `waiting`: something it belongs to isn't there yet. `refused`: it can't be saved as it is. */
  status: 'applied' | 'duplicate' | 'waiting' | 'refused';
  reason?: string;
}

export interface PushAnswer {
  /** Supabase's clock. */
  at: string;
  results: RecordAnswer[];
}

export interface OfficeStockChange {
  changeId: string;
  productId: string;
  quantityDelta: number;
  reasonCode: string;
  refId: string | null;
  at: string;
}

/** The price that counts, for an item whose price the office has changed at some time. */
export interface OfficePrice {
  productId: string;
  price: number;
  /** The office's last change of it, which says there who made it and why. */
  changeId: string;
}

/** What managers and admins may look at on a till. Private details in it are masked. */
export interface OfficeCopy {
  contracts: Array<Record<string, unknown>>;
  payroll: Array<Record<string, unknown>>;
  customers: Array<Record<string, unknown>>;
  private: Array<Record<string, unknown>>;
  /** These the till follows itself. */
  prices: OfficePrice[];
}

export interface PullAnswer {
  at: string;
  stock: OfficeStockChange[];
  copyId: string;
  /** null when it is still the copy the till has. */
  copy: OfficeCopy | null;
}

export class ShopError extends Error {
  override name = 'ShopError';
  /** The HTTP status, or 0 when no answer came. */
  readonly status: number;
  /** Supabase answered, but doesn't know the shop key: there is none yet, or it was cancelled. */
  readonly unknownShop: boolean;

  constructor(message: string, status: number, unknownShop = false) {
    super(message);
    this.status = status;
    this.unknownShop = unknownShop;
  }

  /** The records that were sent may be the reason, so it's worth sending fewer at a time. */
  get aboutRecords(): boolean {
    return [400, 413, 422, 500, 504].includes(this.status);
  }
}

const ANSWERS = ['applied', 'duplicate', 'waiting', 'refused'];

export class ShopClient {
  readonly #connection: ShopConnection;
  readonly #timeoutMs: number;

  constructor(connection: ShopConnection, timeoutMs = 20_000) {
    this.#connection = connection;
    this.#timeoutMs = timeoutMs;
  }

  /** At most 200 records, in the order things happened. One answer for each. */
  async push(events: ShopRecord[], stop?: AbortSignal): Promise<PushAnswer> {
    const answer = (await this.#call('till_push', { p_events: events }, stop)) as Partial<PushAnswer> | null;
    const results = answer?.results;
    if (typeof answer?.at !== 'string' || !Array.isArray(results) || !results.every((r) => typeof r?.eventId === 'string' && ANSWERS.includes(r.status))) {
      throw new ShopError('the answer from Supabase makes no sense, so everything is sent again later', 200);
    }
    return answer as PushAnswer;
  }

  /** What the office changed since then, and the copy for managers unless the till has it already. */
  async pull(since: string | null, copyId: string | null, stop?: AbortSignal): Promise<PullAnswer> {
    const answer = (await this.#call('till_pull', { p_since: since, p_copy_id: copyId }, stop)) as Partial<PullAnswer> | null;
    if (typeof answer?.at !== 'string' || !Array.isArray(answer.stock) || typeof answer.copyId !== 'string') {
      throw new ShopError('the answer from Supabase makes no sense', 200);
    }
    return { copy: null, ...answer } as PullAnswer;
  }

  async #call(name: string, args: Record<string, unknown>, stop?: AbortSignal): Promise<unknown> {
    const { url, publicKey, shopKey } = this.#connection;
    const timeout = AbortSignal.timeout(this.#timeoutMs);
    let response: Response;
    let body: string;
    try {
      response = await fetch(`${url}/rest/v1/rpc/${name}`, {
        method: 'POST',
        headers: { apikey: publicKey, 'content-type': 'application/json' },
        body: JSON.stringify({ p_secret: shopKey, ...args }),
        signal: stop ? AbortSignal.any([timeout, stop]) : timeout,
      });
      body = await response.text();
    } catch {
      throw new ShopError(timeout.aborted ? 'Supabase took too long to answer' : 'no internet, or Supabase can\'t be reached', 0);
    }
    if (!response.ok) throw refusal(response.status, body);
    try {
      return JSON.parse(body);
    } catch {
      throw new ShopError('the answer from Supabase makes no sense', response.status);
    }
  }
}

/** Why Supabase refused, in plain words. */
function refusal(status: number, body: string): ShopError {
  let answer: { code?: unknown; message?: unknown } = {};
  try {
    answer = (JSON.parse(body) ?? {}) as typeof answer;
  } catch {
    // Not from the database: a proxy, or a page that says the project is paused.
  }
  // Our own function says it best: "this shop is not connected: …".
  if (status === 401 && answer.code === 'PT401') return new ShopError(String(answer.message), status, true);
  if (status === 401 || status === 403) return new ShopError('Supabase doesn\'t accept the public key: check "sync" in till.config.json', status);
  if (status === 404) {
    return new ShopError('this Supabase project can\'t take the shop\'s records yet: check the address in till.config.json, and that migration 0014 is applied', status);
  }
  if (status === 429) return new ShopError('Supabase asks to slow down', status);
  return new ShopError(`Supabase answered ${status}${typeof answer.message === 'string' ? `: ${answer.message.slice(0, 200)}` : ''}`, status);
}
