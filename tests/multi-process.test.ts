import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.ts';
import { count, onHand, PINS, seedShopDb, TillClient } from './helpers/shop.ts';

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
    const sell = (productId: string) => ({ lines: [{ productId, quantity: 1 }], paymentMethod: 'cash' });

    const race = await Promise.all(tills.map((till) => till.call('POST', '/api/checkout', sell(lastOne))));
    expect(race.map((r) => r.status).sort()).toEqual([201, 400, 400]);

    const burst = await Promise.all(Array.from({ length: 60 }, (_, i) => tills[i % 3]!.call('POST', '/api/checkout', sell(water))));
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
});
