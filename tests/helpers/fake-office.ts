import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { canCall, sqlFunctions } from './sql-functions.ts';

export const OFFICE_KEY = 'sb_publishable_test';

interface Person {
  id: string;
  name: string;
  role: 'admin' | 'manager' | 'cashier';
  password: string;
}

type Args = Record<string, any>;

/**
 * A stand-in for the shop's Supabase project as the office pages see it: signing in,
 * reading views, saving a customer and calling functions, over real HTTP from another
 * address, as in the shop. A test says what is stored and what a function answers. Calls are checked against
 * the migrations; what the real functions decide is tested in the server's own tests.
 */
export class FakeOffice {
  readonly people = new Map<string, Person>();
  /** Rows by the name of their table or view. */
  readonly rows: Record<string, Array<Record<string, any>>> = {};
  /** What a function answers. A thrown error is a refusal, with its message. */
  readonly functions: Record<string, (args: Args, person: Person) => unknown> = {};
  readonly calls: Array<{ name: string; args: Args }> = [];
  /** Rows that a page saved, in order. */
  readonly saved: Array<{ name: string; row: Record<string, any> }> = [];
  /** Calls that the real database would not know. */
  readonly unknown: string[] = [];
  /** Saves it, but the answer gets lost on the way (a gateway gives up), once for every function or table in here. */
  readonly loseAnswerOf: string[] = [];
  /** Does the calls to this function, but their answers wait until `letGo`. */
  holdAnswerOf = '';
  readonly #held: Array<() => void> = [];
  readonly #known = sqlFunctions();
  #server: Server | undefined;

  async start(): Promise<void> {
    this.#server = createServer((req, res) => {
      const parts: Buffer[] = [];
      req.on('data', (part: Buffer) => parts.push(part));
      req.on('end', () => {
        const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'apikey, authorization, content-type, prefer' };
        if (req.method === 'OPTIONS') return res.writeHead(204, cors).end();
        const text = Buffer.concat(parts).toString('utf8');
        const [status, answer] = req.headers.apikey === OFFICE_KEY
          ? this.#answer(new URL(req.url!, 'http://office'), req.headers.authorization, text ? JSON.parse(text) : {}, req.headers.prefer as string | undefined, req.method)
          : [401, { message: 'Invalid API key' }];
        const send = () => void res.writeHead(status, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(answer ?? null));
        if (this.holdAnswerOf && req.url!.endsWith(`/rpc/${this.holdAnswerOf}`)) this.#held.push(send);
        else send();
      });
    });
    await new Promise<void>((done) => this.#server!.listen(0, '127.0.0.1', done));
  }

  async stop(): Promise<void> {
    this.#server?.closeAllConnections();
    await new Promise((done) => this.#server?.close(done));
  }

  letGo(): void {
    this.holdAnswerOf = '';
    for (const send of this.#held.splice(0)) send();
  }

  get database(): { url: string; publicKey: string } {
    return { url: `http://127.0.0.1:${(this.#server!.address() as AddressInfo).port}`, publicKey: OFFICE_KEY };
  }

  person(name: string, role: Person['role']): { email: string; password: string } {
    const email = `${name.toLowerCase()}@shop.test`;
    this.people.set(email, { id: `${name.toLowerCase()}-id`, name, role, password: `${name}-pass` });
    return { email, password: `${name}-pass` };
  }

  callsOf(name: string): Args[] {
    return this.calls.filter((call) => call.name === name).map(({ args }) => args);
  }

  #answer(url: URL, authorization: string | undefined, body: Args, prefer: string | undefined, method: string | undefined): [number, unknown] {
    const path = url.pathname;
    if (path === '/auth/v1/logout') return [204, null];
    if (path === '/auth/v1/token') {
      const person = this.people.get(body.email);
      if (person?.password !== body.password) return [400, { error_code: 'invalid_credentials' }];
      return [200, { access_token: body.email, refresh_token: 'refresh', expires_in: 3600, user: { id: person!.id } }];
    }
    const person = this.people.get((authorization ?? '').replace('Bearer ', ''));
    if (!person) return [401, { message: 'JWT expired' }];
    if (path === '/rest/v1/profiles') return [200, [{ full_name: person.name, role: person.role, is_active: true }]];

    if (path.startsWith('/rest/v1/rpc/')) {
      const name = path.slice('/rest/v1/rpc/'.length);
      if (!canCall(this.#known, name, body)) {
        this.unknown.push(`${name}(${Object.keys(body).join(', ')})`);
        return [404, { code: 'PGRST202', message: 'Could not find the function' }];
      }
      this.calls.push({ name, args: body });
      try {
        return this.#sent(name, [200, this.functions[name]?.(body, person)]);
      } catch (error) {
        return [400, { code: 'P0001', message: (error as Error).message }];
      }
    }
    const name = path.slice('/rest/v1/'.length);
    const rows = this.rows[name];
    if (!rows) return [404, { code: 'PGRST205', message: `no table ${path}` }];
    if (method === 'POST') {
      if (name !== 'customers' || person.role !== 'admin') return [403, { code: '42501', message: `new row violates row-level security policy for table "${name}"` }];
      if (rows.some((row) => body.staff_number && row.staff_number === body.staff_number && row.customer_id !== body.customer_id)) {
        return [409, { code: '23505', message: 'duplicate key value violates unique constraint "customers_staff_number_key"' }];
      }
      const same = rows.find((row) => row.customer_id === body.customer_id);
      if (same && !prefer?.includes('resolution=merge-duplicates')) return [409, { code: '23505', message: 'duplicate key value violates unique constraint "customers_pkey"' }];
      this.saved.push({ name, row: body });
      if (same) Object.assign(same, body);
      else rows.push(body);
      return this.#sent(name, [201, null]);
    }
    const filters = [...url.searchParams].filter(([name]) => !['select', 'order', 'limit', 'offset'].includes(name));
    const from = Number(url.searchParams.get('offset'));
    return [200, rows
      .filter((row) => filters.every(([column, value]) => (value.startsWith('in.(')
        ? value.slice(4, -1).split(',').includes(String(row[column]))
        : value === `eq.${row[column]}` || value === `is.${row[column]}`)))
      .slice(from, from + Number(url.searchParams.get('limit')))];
  }

  /** The answer, unless a test wants this one lost. */
  #sent(name: string, answer: [number, unknown]): [number, unknown] {
    const lost = this.loseAnswerOf.indexOf(name);
    if (lost < 0) return answer;
    this.loseAnswerOf.splice(lost, 1);
    return [504, { message: 'the gateway got no answer in time' }];
  }
}
