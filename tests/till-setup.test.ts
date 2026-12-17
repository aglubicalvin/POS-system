import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.ts';
import { verifyPin } from '../src/domain/users.ts';
import { TillClient } from './helpers/shop.ts';

/**
 * Launch run A, phase 2: a shop sets up a till with no developer. `npm run
 * till:setup` asks a few questions, creates the shop's till and first admin
 * on an EMPTY database, and writes till.config.json so `npm run till` needs no
 * environment variables. The admin then adds staff, products and stock in
 * the till itself, and a cashier sells. All names and PINs here are fake.
 */
const SETUP = fileURLToPath(new URL('../scripts/till-setup.ts', import.meta.url));
const TILL = fileURLToPath(new URL('../scripts/till.ts', import.meta.url));
const ADMIN_PIN = '482913';

interface Answers {
  shop?: string;
  dataDir: string;
  tillName?: string;
  network?: string;
  backupDir?: string;
  adminName?: string;
  pin?: string;
  pinAgain?: string;
}

function runSetup(dir: string, answers: Answers) {
  const input = [
    answers.shop ?? 'Test Shop',
    answers.dataDir,
    answers.tillName ?? '',
    answers.network ?? '',
    answers.backupDir ?? '',
    answers.adminName ?? 'Esi Admin',
    answers.pin ?? ADMIN_PIN,
    answers.pinAgain ?? answers.pin ?? ADMIN_PIN,
  ].join('\n');
  const result = spawnSync(process.execPath, [SETUP], {
    cwd: dir,
    input: `${input}\n`,
    encoding: 'utf8',
    env: { ...process.env, TILL_CONFIG: join(dir, 'till.config.json'), TILL_DB: '', TILL_DEVICE_ID: '' },
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

const dirs: string[] = [];
function freshDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'till-setup-'));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

describe('npm run till:setup', () => {
  it('creates the shop, this till and the first admin, and prints a pasteable device id', () => {
    const dir = freshDir();
    const { status, output } = runSetup(dir, { dataDir: join(dir, 'data') });
    expect(status, output).toBe(0);

    const config = JSON.parse(readFileSync(join(dir, 'till.config.json'), 'utf8'));
    expect(config).toMatchObject({ shopName: 'Test Shop', host: '127.0.0.1', port: 8787, backupKeepDays: 30 });
    expect(output).toContain(`TILL_DEVICE_ID=${config.deviceId}`);
    expect(output).not.toContain(ADMIN_PIN);

    const db = openDb(config.db);
    try {
      const devices = db.prepare('SELECT device_id, name FROM devices').all();
      expect(devices).toEqual([{ device_id: config.deviceId, name: 'TILL-1' }]);
      const users = db.prepare('SELECT user_id, role, device_id FROM users').all() as Array<{ user_id: string }>;
      expect(users).toEqual([{ user_id: expect.any(String), role: 'admin', device_id: null }]);
      expect(verifyPin(db, users[0]!.user_id, ADMIN_PIN, config.deviceId).ok).toBe(true);
    } finally {
      db.close();
    }
  });

  it('listens on the shop network only when asked, and keeps the backup folder', () => {
    const dir = freshDir();
    const usb = join(dir, 'usb');
    expect(runSetup(dir, { dataDir: join(dir, 'data'), network: 'y', tillName: 'COUNTER', backupDir: usb }).status).toBe(0);
    const config = JSON.parse(readFileSync(join(dir, 'till.config.json'), 'utf8'));
    expect(config.host).toBe('0.0.0.0');
    expect(config.backupDir).toBe(usb);
  });

  it('refuses to run twice, and changes nothing the second time', () => {
    const dir = freshDir();
    expect(runSetup(dir, { dataDir: join(dir, 'data') }).status).toBe(0);
    const before = readFileSync(join(dir, 'till.config.json'), 'utf8');
    const again = runSetup(dir, { dataDir: join(dir, 'data'), adminName: 'Someone Else' });
    expect(again.status).not.toBe(0);
    expect(again.output).toMatch(/already set up/);
    expect(readFileSync(join(dir, 'till.config.json'), 'utf8')).toBe(before);
  });

  it('refuses a database that already holds a shop, even without a config file', () => {
    const dir = freshDir();
    expect(runSetup(dir, { dataDir: join(dir, 'data') }).status).toBe(0);
    rmSync(join(dir, 'till.config.json'));
    const again = runSetup(dir, { dataDir: join(dir, 'data') });
    expect(again.status).not.toBe(0);
    expect(again.output).toMatch(/already holds a shop/);
    expect(existsSync(join(dir, 'till.config.json'))).toBe(false);
  });

  it('refuses a weak or mistyped admin PIN and creates nothing', () => {
    for (const answers of [{ pin: '12' }, { pin: 'abcd' }, { pin: ADMIN_PIN, pinAgain: '482914' }]) {
      const dir = freshDir();
      const result = runSetup(dir, { dataDir: join(dir, 'data'), ...answers });
      expect(result.status).not.toBe(0);
      expect(existsSync(join(dir, 'till.config.json'))).toBe(false);
      expect(existsSync(join(dir, 'data'))).toBe(false);
    }
  });
});

describe('from a fresh database to a cashier selling, using only the till', () => {
  let dir: string;
  let child: ChildProcess;
  let base: string;
  let config: { db: string; deviceId: string };

  beforeAll(async () => {
    dir = freshDir();
    expect(runSetup(dir, { dataDir: join(dir, 'data') }).status).toBe(0);
    config = JSON.parse(readFileSync(join(dir, 'till.config.json'), 'utf8'));
    // `npm run till` with nothing but the config file (port 0 only so tests can run in parallel).
    child = spawn(process.execPath, [TILL], {
      cwd: dir,
      env: { ...process.env, TILL_CONFIG: join(dir, 'till.config.json'), TILL_DB: '', TILL_DEVICE_ID: '', TILL_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    base = await new Promise<string>((resolve, reject) => {
      let output = '';
      const timer = setTimeout(() => reject(new Error(output)), 20_000);
      const onData = (chunk: Buffer) => {
        output += chunk.toString();
        const match = /Till UI on http:\/\/[^:]+:(\d+)/.exec(output);
        if (match) {
          clearTimeout(timer);
          resolve(`http://127.0.0.1:${match[1]}`);
        }
      };
      child.stdout!.on('data', onData);
      child.stderr!.on('data', onData);
    });
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', () => resolve());
      child.kill();
    });
  });

  it('admin adds staff, a manager adds a product and stock, a cashier sells', async () => {
    // The server PC's own browser is the till from the config.
    const users = await new TillClient(base, undefined).call('GET', '/api/users');
    expect(users.status).toBe(200);
    const admin = users.body.find((u: { role: string }) => u.role === 'admin');
    const adminTill = await new TillClient(base, undefined).login(admin.userId, ADMIN_PIN);

    // Staff: admins only, PINs of 4-8 digits, roles cashier/manager/admin.
    for (const bad of [
      { fullName: 'X', role: 'cashier', pin: '12' },
      { fullName: 'X', role: 'cashier', pin: '12ab' },
      { fullName: 'X', role: 'owner', pin: '1234' },
      { fullName: '', role: 'cashier', pin: '1234' },
    ]) {
      expect((await adminTill.call('POST', '/api/users', bad)).status, JSON.stringify(bad)).toBe(400);
    }
    const manager = await adminTill.call('POST', '/api/users', { fullName: 'Kofi Manager', role: 'manager', pin: '5821' });
    expect(manager.status).toBe(201);
    const cashier = await adminTill.call('POST', '/api/users', { fullName: 'Ama Cashier', role: 'cashier', pin: '7314' });
    expect(cashier.status).toBe(201);
    expect(JSON.stringify(manager.body) + JSON.stringify(cashier.body)).not.toMatch(/5821|7314|hash/);

    const cashierTill = await new TillClient(base, undefined).login(cashier.body.userId, '7314');
    expect((await cashierTill.call('POST', '/api/users', { fullName: 'Y', role: 'cashier', pin: '1111' })).status).toBe(403);
    expect((await cashierTill.call('POST', '/api/products', { sku: 'X', name: 'X', unitPrice: 1 })).status).toBe(403);

    // Products and stock: managers and admins, audited.
    const managerTill = await new TillClient(base, undefined).login(manager.body.userId, '5821');
    const product = await managerTill.call('POST', '/api/products', {
      sku: 'RICE-5KG',
      name: 'Rice 5kg',
      unitPrice: 12_000,
      costPrice: 9_000,
      taxRateBp: 0,
      lowStockThreshold: 3,
    });
    expect(product.status).toBe(201);
    expect((await managerTill.call('POST', '/api/products', { sku: 'RICE-5KG', name: 'Again', unitPrice: 1 })).status).toBe(409);
    expect((await managerTill.call('POST', '/api/products', { sku: 'BAD', name: 'Bad', unitPrice: 1.5 })).status).toBe(400);

    expect((await cashierTill.call('POST', '/api/stock/receive', { productId: product.body.productId, quantity: 1, unitCost: 1, supplierName: 'S' })).status).toBe(403);
    for (const bad of [{ quantity: 0 }, { quantity: 2.5 }, { unitCost: -1 }, { supplierName: '' }]) {
      const reply = await managerTill.call('POST', '/api/stock/receive', {
        productId: product.body.productId,
        quantity: 10,
        unitCost: 9_000,
        supplierName: 'Accra Rice Ltd',
        ...bad,
      });
      expect(reply.status, JSON.stringify(bad)).toBe(400);
    }
    const received = await managerTill.call('POST', '/api/stock/receive', {
      productId: product.body.productId,
      quantity: 10,
      unitCost: 9_000,
      supplierName: 'Accra Rice Ltd',
      reference: 'INV-0042',
    });
    expect(received.status).toBe(201);
    expect(received.body.onHand).toBe(10);

    // The cashier sells.
    expect((await cashierTill.call('POST', '/api/shift', { openingFloat: 5_000 })).status).toBe(200);
    const sale = await cashierTill.call('POST', '/api/checkout', {
      lines: [{ productId: product.body.productId, quantity: 2 }],
      paymentMethod: 'cash',
    });
    expect(sale.status).toBe(201);
    expect(sale.body.total).toBe(24_000);

    const db = openDb(config.db);
    try {
      const actions = (db.prepare('SELECT action, actor_id FROM audit_log ORDER BY occurred_at').all() as Array<{ action: string; actor_id: string }>);
      expect(actions).toEqual(
        expect.arrayContaining([
          { action: 'user.created', actor_id: admin.userId },
          { action: 'product.created', actor_id: manager.body.userId },
          { action: 'goods_received.created', actor_id: manager.body.userId },
        ]),
      );
      expect((db.prepare('SELECT quantity FROM stock_on_hand WHERE product_id = ?').get(product.body.productId) as { quantity: number }).quantity).toBe(8);
    } finally {
      db.close();
    }
  });
});

describe('npm run till', () => {
  it('stops with a clear message when till.config.json is broken', () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'till.config.json'), '{ not json');
    const result = spawnSync(process.execPath, [TILL], {
      cwd: dir,
      env: { ...process.env, TILL_CONFIG: join(dir, 'till.config.json'), TILL_DB: '', TILL_PORT: '0' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    expect(result.status).not.toBe(0);
    expect(`${result.stdout}${result.stderr}`).toMatch(/till\.config\.json/);
  });
});
