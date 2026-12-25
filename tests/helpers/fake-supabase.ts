import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { masked } from '../../src/domain/customer-details.ts';
import { ShopClient, type OfficeCopy, type OfficeStockChange, type RecordAnswer, type ShopRecord } from '../../src/sync/shop-client.ts';

/**
 * A stand-in for the shop's Supabase project: the two functions of migration 0014 behind a
 * real HTTP port. It keeps every record once, by its ID, and can fail the way a network or
 * a server does. What the real functions do with a record is tested in `TillSyncTest`.
 */
export const PUBLIC_KEY = 'sb_publishable_test';
export const SHOP_KEY = 'shop_only-for-tests';

type Failure = number | 'answer lost';

export class FakeSupabase {
  /** What is saved, in the order it arrived. */
  readonly saved: ShopRecord[] = [];
  /** The body of every call, as it came over the wire. */
  readonly bodies: string[] = [];
  /** Makes one record wait or be refused. */
  judge: (event: ShopRecord, saved: ShopRecord[]) => Omit<RecordAnswer, 'eventId'> | undefined = () => undefined;
  /**
   * Makes a whole call fail: with an HTTP status and nothing saved, or saved but unanswered.
   * A call that asks for the office's changes comes here without records.
   */
  fail: (events: ShopRecord[]) => Failure | undefined = () => undefined;
  shopKey = SHOP_KEY;
  clockAheadMs = 0;
  stock: OfficeStockChange[] = [];
  copy: OfficeCopy = { contracts: [], payroll: [], customers: [], private: [], prices: [] };
  pulls: Array<{ since: string | null; copyId: string | null }> = [];
  #server: Server | undefined;
  #port = 0;

  /** Listens on the same port every time, so a till finds it again. */
  async start(): Promise<void> {
    this.#server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        const text = Buffer.concat(parts).toString('utf8');
        this.bodies.push(text);
        const [status, answer] = this.#answer(req.url ?? '', req.headers.apikey, JSON.parse(text));
        if (status === 0) return res.destroy();
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
      });
    });
    await new Promise<void>((done) => this.#server!.listen(this.#port, '127.0.0.1', done));
    this.#port = (this.#server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    server?.closeAllConnections();
    if (server) await new Promise((done) => server.close(done));
  }

  get url(): string {
    return `http://127.0.0.1:${this.#port}`;
  }

  client(timeoutMs = 5_000): ShopClient {
    return new ShopClient({ url: this.url, publicKey: PUBLIC_KEY, shopKey: SHOP_KEY }, timeoutMs);
  }

  /** The records of one kind that are saved. */
  savedOf(eventType: string): ShopRecord[] {
    return this.saved.filter((event) => event.eventType === eventType);
  }

  #answer(url: string, publicKey: unknown, call: Record<string, unknown>): [number, unknown] {
    if (publicKey !== PUBLIC_KEY) return [401, { message: 'Invalid API key' }];
    if (call.p_secret !== this.shopKey) {
      return [401, { code: 'PT401', message: 'this shop is not connected: an admin can make a new key in the office pages' }];
    }
    const at = new Date(Date.now() - this.clockAheadMs).toISOString();
    if (url === '/rest/v1/rpc/till_pull') {
      const trouble = this.fail([]);
      if (trouble !== undefined) return typeof trouble === 'number' ? [trouble, { message: 'something is wrong here' }] : [0, null];
      const [since, copyId] = [call.p_since as string | null, call.p_copy_id as string | null];
      this.pulls.push({ since, copyId });
      const isNew = (change: { at: string }) => since !== null && Date.parse(change.at) >= Date.parse(since);
      const id = JSON.stringify(this.copy);
      return [200, { at, stock: this.stock.filter(isNew), copyId: id, copy: id === copyId ? null : this.copy }];
    }
    if (url !== '/rest/v1/rpc/till_push') return [404, { message: `no function ${url}` }];

    const events = call.p_events as ShopRecord[];
    const failure = this.fail(events);
    if (typeof failure === 'number') return [failure, { message: 'something is wrong here' }];
    const results = events.map((event): RecordAnswer => {
      if (this.saved.some((saved) => saved.eventId === event.eventId)) return { eventId: event.eventId, status: 'duplicate' };
      const verdict = this.judge(event, this.saved);
      if (!verdict) {
        this.saved.push(event);
        this.#addToCopy(event);
      }
      return { eventId: event.eventId, status: 'applied', ...verdict };
    });
    return failure === 'answer lost' ? [0, null] : [200, { at, results }];
  }

  /** Whoever and whatever was typed in at a till is in the next copy, as the office shows it: masked. */
  #addToCopy({ eventType, payload }: ShopRecord): void {
    const p = payload as Record<string, any>;
    const { customers, private: details } = this.copy;
    if (eventType === 'customer.added') {
      const added = { customer_id: p.customerId, staff_number: p.staffNumber, full_name: p.fullName, company: p.company, phone: p.phone && masked.phone(p.phone), is_active: true };
      this.copy = { ...this.copy, customers: [...customers, added] };
    }
    if (eventType !== 'customer.private_saved' && eventType !== 'hp.witness_saved') return;
    const before = details.find((row) => row.customer_id === p.customerId);
    const own: Record<string, any> = { customer_id: p.customerId, ghana_card: null, has_district_station: false, witnesses: [], ...before };
    if (eventType === 'customer.private_saved') {
      if (p.ghanaCard) own.ghana_card = masked.card(p.ghanaCard);
      if (p.districtStation) own.has_district_station = true;
    } else {
      own.witnesses = [...own.witnesses, {
        witness_id: p.witnessId, contract_id: p.contractId, full_name: masked.name(p.fullName), phone: p.phone && masked.phone(p.phone),
        ghana_card: p.ghanaCard && masked.card(p.ghanaCard), has_address: Boolean(p.address), form_signed_on: p.formSignedOn, form_checked_by: null,
      }];
    }
    this.copy = { ...this.copy, private: [...details.filter((row) => row !== before), own] };
  }
}
