import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.ts';
import { count, onHand, openShifts, PINS, seedShopDb, TillClient } from './helpers/shop.ts';

/**
 * The shop runs ONE till server. This goes further: three server processes on
 * the same SQLite file (WAL), so writes really contend for the file lock, the
 * way they would if someone started a second copy by mistake. Even then the
 * last unit sells once and no sale is lost or doubled.
 */
const TILL_SCRIPT = fileURLToPath(new URL('../scripts/till.ts', import.meta.url));

function startProcess(dbPath: string, deviceId: string): Promise<{ child: ChildProcess; base: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [TILL_SCRIPT], {
      env: { ...process.env, TILL_DB: dbPath, TILL_DEVICE_ID: deviceId, TILL_PORT: '0', TILL_HOST: '127.0.0.1', TILL_BACKUP_DIR: '',
        // Never a developer's own till.config.json.
        TILL_CONFIG: join(dbPath, '..', 'no-such-till.config.json') },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => reject(new Error(`till did not start:\n${output}`)), 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = /Till UI on http:\/\/[^:]+:(\d+)/.exec(output);
      if (match) {
        clearTimeout(timer);
        resolve({ child, base: `http://127.0.0.1:${match[1]}` });
      }
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    child.once('exit', (code) => reject(new Error(`till exited ${code}:\n${output}`)));
  });
}

describe('three till processes on one database file', () => {
  let dir: string;
  let dbPath: string;
  let seeded: ReturnType<typeof seedShopDb>;
  const children: ChildProcess[] = [];
  let tills: TillClient[];

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'till-procs-'));
    dbPath = join(dir, 'shop.sqlite');
    seeded = seedShopDb(dbPath);
    openShifts(seeded);
    seeded.db.close();
    const started = await Promise.all(seeded.tills.map((till) => startProcess(dbPath, till.deviceId)));
    children.push(...started.map((s) => s.child));
    // Each process trusts its own loopback browser as its till (TILL_DEVICE_ID).
    tills = await Promise.all(
      started.map((s, index) => new TillClient(s.base, undefined).login(seeded.tills[index]!.cashier.user_id, PINS.cashier[index]!)),
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.all(
      children.map((child) => new Promise<void>((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('exit', () => resolve());
        child.kill();
      })),
    );
    rmSync(dir, { recursive: true, force: true });
  });

  it('sells the last unit once and 60 others without loss', async () => {
    const lastOne = seeded.products.lastOne.product_id;
    const water = seeded.products.water.product_id;
    let keys = 0;
    const sell = (productId: string) => ({ checkoutKey: `race-key-${(keys += 1)}`, lines: [{ productId, quantity: 1 }], paymentMethod: 'cash' });
    // Every answer seen, first tries and retries alike.
    const seen: number[] = [];
    // As the till does: a busy answer (503, retryable) is sent again with the SAME key.
    async function checkout(till: TillClient, body: ReturnType<typeof sell>) {
      for (let attempt = 0; ; attempt += 1) {
        const reply = await till.call('POST', '/api/checkout', body);
        seen.push(reply.status);
        if (!(reply.status === 503 && reply.body.retryable) || attempt >= 5) return reply;
        await new Promise((resolve) => setTimeout(resolve, 200 * (attempt + 1)));
      }
    }

    const race = await Promise.all(tills.map((till) => checkout(till, sell(lastOne))));
    expect(race.map((r) => r.status).sort()).toEqual([201, 400, 400]);

    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => checkout(tills[i % 3]!, sell(water))));
    if (process.env.TILL_RACE_REPORT) {
      const tally: Record<number, number> = {};
      for (const status of seen) tally[status] = (tally[status] ?? 0) + 1;
      console.info(`TILL_RACE_REPORT ${JSON.stringify(tally)}`);
    }
    // Never a fault: only sold, refused, conflict or busy-retry answers.
    expect(seen.filter((status) => ![201, 200, 400, 409, 503].includes(status))).toEqual([]);
    expect(burst.filter((r) => r.status !== 201).map((r) => `${r.status} ${JSON.stringify(r.body)}`)).toEqual([]);

    const db = openDb(dbPath);
    try {
      expect(onHand(db, lastOne)).toBe(0);
      expect(onHand(db, water)).toBe(1_000 - 60);
      expect(count(db, 'sales')).toBe(61);
      expect(count(db, 'payments')).toBe(61);
      expect((db.prepare('SELECT COUNT(DISTINCT receipt_number) AS n FROM sales').get() as { n: number }).n).toBe(61);
    } finally {
      db.close();
    }
  }, 60_000);

  it('a new PIN, or being turned off, ends a login on the other processes too', async () => {
    const [, second, third] = seeded.tills;
    const admin = await new TillClient(tills[0]!.base, undefined).login(seeded.admin.user_id, PINS.admin);
    const works = async (till: TillClient) => (await till.call('GET', '/api/products')).status;
    expect([await works(tills[1]!), await works(tills[2]!)]).toEqual([200, 200]);

    expect((await admin.call('POST', '/api/staff', { userId: second!.cashier.user_id, pin: '97531' })).status).toBe(200);
    expect((await admin.call('POST', '/api/staff', { userId: third!.cashier.user_id, isActive: false })).status).toBe(200);
    for (const till of [tills[1]!, tills[2]!]) {
      const out = await till.call('GET', '/api/products');
      expect([out.status, out.body.code]).toEqual([401, 'login_ended']);
    }
    await new TillClient(tills[1]!.base, undefined).login(second!.cashier.user_id, '97531');
  }, 60_000);

  it('turned off and on again before the other process hears anything: the login from before stays ended', async () => {
    const { cashier } = seeded.tills[2]!;
    const admin = await new TillClient(tills[0]!.base, undefined).login(seeded.admin.user_id, PINS.admin);
    const turn = async (isActive: boolean) => (await admin.call('POST', '/api/staff', { userId: cashier.user_id, isActive })).status;
    const login = () => new TillClient(tills[2]!.base, undefined).login(cashier.user_id, PINS.cashier[2]!);
    expect(await turn(true)).toBe(200);
    const before = await login();
    expect((await before.call('GET', '/api/products')).status).toBe(200);

    expect([await turn(false), await turn(true)]).toEqual([200, 200]);
    const out = await before.call('GET', '/api/products');
    expect([out.status, out.body.code]).toEqual([401, 'login_ended']);
    expect((await (await login()).call('GET', '/api/products')).status).toBe(200);
  }, 60_000);
});
