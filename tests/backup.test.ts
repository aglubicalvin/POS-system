import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/db.ts';
import { verifyChain } from '../src/domain/audit.ts';
import { verifyStockCache } from '../src/domain/stock.ts';
import { BackupService } from '../src/ops/backup.ts';
import { openShifts, PINS, startShop, TillClient } from './helpers/shop.ts';

/**
 * Launch run A, phase 4: a daily backup of the till database to a second disk
 * or USB drive, kept 30 days, an admin "Back up now", and a restore that has
 * been tried: a backup taken while three tills sell restores into a fresh
 * install with the same sales, stock and audit log.
 */
const RESTORE = fileURLToPath(new URL('../scripts/till-restore.ts', import.meta.url));
const dirs: string[] = [];
function freshDir(prefix = 'till-backup-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

/** What a restore must bring back: every sale, payment, stock level, user, till and audit entry. */
function snapshot(db: Db | DatabaseSync) {
  const rows = (sql: string) => db.prepare(sql).all();
  return {
    sales: rows('SELECT sale_id, device_id, receipt_number, cashier_id, total FROM sales ORDER BY sale_id'),
    payments: rows('SELECT payment_id, sale_id, method, amount, status FROM payments ORDER BY payment_id'),
    stock: rows('SELECT product_id, quantity FROM stock_on_hand ORDER BY product_id'),
    movements: rows('SELECT COUNT(*) AS n, SUM(quantity_delta) AS net FROM stock_movements'),
    audit: rows('SELECT device_id, MAX(seq) AS seq, COUNT(*) AS n FROM audit_log GROUP BY device_id ORDER BY device_id'),
    lastHashes: rows(
      'SELECT a.device_id, a.hash FROM audit_log a WHERE a.seq = (SELECT MAX(seq) FROM audit_log b WHERE b.device_id = a.device_id) ORDER BY a.device_id',
    ),
    users: rows('SELECT user_id, role, pin_hash FROM users ORDER BY user_id'),
    devices: rows('SELECT device_id, name FROM devices ORDER BY device_id'),
  };
}

/** The checks a restore makes, applied in the test independently. */
function assertConsistent(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    expect(db.prepare('PRAGMA integrity_check').get()).toEqual({ integrity_check: 'ok' });
    for (const { device_id } of db.prepare('SELECT device_id FROM devices').all() as Array<{ device_id: string }>) {
      expect(verifyChain(db as unknown as Db, device_id).ok, device_id).toBe(true);
    }
    expect(verifyStockCache(db as unknown as Db).ok).toBe(true);
    // Every sale is backed up with all of its payments, or not at all.
    const unbalanced = db
      .prepare('SELECT COUNT(*) AS n FROM sales s WHERE s.total <> (SELECT COALESCE(SUM(amount), 0) FROM payments p WHERE p.sale_id = s.sale_id)')
      .get() as { n: number };
    expect(unbalanced.n).toBe(0);
    return snapshot(db);
  } finally {
    db.close();
  }
}

function restore(cwd: string, input: string[], env: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, [RESTORE], {
    cwd,
    input: `${input.join('\n')}\n`,
    encoding: 'utf8',
    env: { ...process.env, TILL_CONFIG: join(cwd, 'till.config.json'), TILL_DB: '', TILL_DEVICE_ID: '', ...env },
    timeout: 30_000,
  });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

/** The same, without blocking this process (so a server in it can still answer). */
function restoreAsync(cwd: string, input: string[]): Promise<{ status: number | null; output: string }> {
  const child = spawn(process.execPath, [RESTORE], {
    cwd,
    env: { ...process.env, TILL_CONFIG: join(cwd, 'till.config.json'), TILL_DB: '', TILL_DEVICE_ID: '' },
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  child.stdin.end(`${input.join('\n')}\n`);
  return new Promise((resolve) => child.on('close', (status) => resolve({ status, output })));
}

const backupFiles = (dir: string) => readdirSync(dir).filter((name) => /^till-\d{8}T\d{9}Z\.sqlite$/.test(name));

describe('backups while three tills sell, restored into a fresh install', () => {
  it('backs up mid-rush consistently, and a quiet backup restores identically', async () => {
    const backupDir = join(freshDir(), 'usb');
    const shop = await startShop();
    openShifts(shop);
    const service = new BackupService(shop.db, { dir: backupDir, keepDays: 30 });
    try {
      const tills = await Promise.all(
        shop.tills.map((till) => new TillClient(shop.base, till.credential).login(till.cashier.user_id, PINS.cashier[shop.tills.indexOf(till)]!)),
      );
      const sell = (index: number) =>
        tills[index % 3]!.call('POST', '/api/checkout', {
          lines: [{ productId: shop.products.water.product_id, quantity: 1 }],
          paymentMethod: 'cash',
        });
      // 45 sales from three tills with a backup taken in the middle of them.
      const first = Array.from({ length: 20 }, (_, i) => sell(i));
      const midRush = service.backupNow();
      const second = Array.from({ length: 25 }, (_, i) => sell(i + 20));
      const statuses = (await Promise.all([...first, ...second])).map((reply) => reply.status);
      expect(statuses.every((status) => status === 201)).toBe(true);
      const during = await midRush;

      const rush = assertConsistent(join(backupDir, during.file));
      expect(rush.sales.length).toBeGreaterThanOrEqual(0);
      expect(rush.sales.length).toBeLessThanOrEqual(45);

      // Shop closed: a backup now must hold exactly what the till holds.
      const quiet = await service.backupNow();
      expect(quiet.file).not.toBe(during.file);
      const live = snapshot(shop.db);
      expect(live.sales).toHaveLength(45);
      expect(assertConsistent(join(backupDir, quiet.file))).toEqual(live);

      // A fresh install on a new PC: no config, no database.
      const newPc = freshDir('till-newpc-');
      const result = restore(newPc, [join(backupDir, quiet.file), join(newPc, 'data')]);
      expect(result.status, result.output).toBe(0);
      expect(result.output).toMatch(/45 sales/);
      const config = JSON.parse(readFileSync(join(newPc, 'till.config.json'), 'utf8'));
      expect(config.db).toBe(join(newPc, 'data', 'till.sqlite'));
      // The server PC's till is the first one the shop registered.
      expect(config.deviceId).toBe(shop.tills[0]!.deviceId);
      const restored = openDb(config.db);
      try {
        expect(snapshot(restored)).toEqual(live);
      } finally {
        restored.close();
      }
    } finally {
      await shop.close();
    }
  }, 60_000);
});

describe('BackupService', () => {
  it('keeps 30 days of its own backups and never touches other files', async () => {
    const dir = freshDir();
    const db = openDb(join(dir, 'till.sqlite'));
    const backupDir = join(dir, 'backups');
    mkdirSync(backupDir);
    for (const name of ['till-20261101T000000000Z.sqlite', 'till-20261120T000000000Z.sqlite', 'notes.txt', 'till-manual-copy.sqlite']) {
      writeFileSync(join(backupDir, name), 'x');
    }
    const service = new BackupService(db, { dir: backupDir, keepDays: 30, now: () => new Date('2026-12-17T10:00:00.000Z') });
    const made = await service.backupNow();
    expect(made.file).toBe('till-20261217T100000000Z.sqlite');
    expect(made.removed).toEqual(['till-20261101T000000000Z.sqlite']);
    expect(readdirSync(backupDir).sort()).toEqual(
      ['notes.txt', 'till-20261120T000000000Z.sqlite', 'till-20261217T100000000Z.sqlite', 'till-manual-copy.sqlite'].sort(),
    );
    db.close();
  });

  it('runs once a day: not again within 20 hours, again after', async () => {
    const dir = freshDir();
    const db = openDb(join(dir, 'till.sqlite'));
    let now = new Date('2026-12-17T08:00:00.000Z');
    const service = new BackupService(db, { dir: join(dir, 'backups'), keepDays: 30, now: () => now });
    expect(await service.runIfDue()).toBe('done');
    now = new Date('2026-12-17T20:00:00.000Z');
    expect(await service.runIfDue()).toBe('not-due');
    now = new Date('2026-12-18T05:00:00.000Z');
    expect(await service.runIfDue()).toBe('done');
    expect(backupFiles(join(dir, 'backups'))).toHaveLength(2);
    // A restart finds yesterday's backup on disk and does not repeat it.
    const restarted = new BackupService(db, { dir: join(dir, 'backups'), keepDays: 30, now: () => now });
    expect(restarted.status().lastBackupAt).toBe('2026-12-18T05:00:00.000Z');
    expect(await restarted.runIfDue()).toBe('not-due');
    db.close();
  });

  it('a missing USB drive is reported, not a crash, and leaves no partial file', async () => {
    const dir = freshDir();
    const db = openDb(join(dir, 'till.sqlite'));
    writeFileSync(join(dir, 'a-file'), 'x');
    // A folder "inside" a file can never be created, on any OS: like an unplugged drive.
    const service = new BackupService(db, { dir: join(dir, 'a-file', 'backups'), keepDays: 30 });
    expect(await service.runIfDue()).toBe('failed');
    expect(service.status().lastError).toMatch(/backup folder/);
    await expect(service.backupNow()).rejects.toThrow(/backup folder/);
    expect(readdirSync(dir).sort()).toEqual(['a-file', 'till.sqlite', 'till.sqlite-shm', 'till.sqlite-wal'].filter((n) => existsSync(join(dir, n))).sort());
    db.close();
  });
});

describe('Back up now, in the till', () => {
  it('admins only; it is audited', async () => {
    const backupDir = join(freshDir(), 'usb');
    const shop = await startShop({}, { backupDir });
    try {
      const t = shop.tills[0]!;
      const cashier = await new TillClient(shop.base, t.credential).login(t.cashier.user_id, PINS.cashier[0]);
      const manager = await new TillClient(shop.base, t.credential).login(shop.manager.user_id, PINS.manager);
      const admin = await new TillClient(shop.base, t.credential).login(shop.admin.user_id, PINS.admin);
      expect((await cashier.call('POST', '/api/backup', {})).status).toBe(403);
      expect((await manager.call('POST', '/api/backup', {})).status).toBe(403);
      expect((await manager.call('GET', '/api/backup')).status).toBe(403);

      const before = await admin.call('GET', '/api/backup');
      expect(before.status).toBe(200);
      expect(before.body).toMatchObject({ backupDir, keepDays: 30, lastBackupAt: null, lastError: null });
      const made = await admin.call('POST', '/api/backup', {});
      expect(made.status).toBe(201);
      expect(backupFiles(backupDir)).toContain(made.body.file);
      expect((await admin.call('GET', '/api/backup')).body.lastBackupAt).toBe(made.body.at);
      const audit = shop.db.prepare("SELECT actor_id FROM audit_log WHERE action = 'backup.created'").all();
      expect(audit).toEqual([{ actor_id: shop.admin.user_id }]);
    } finally {
      await shop.close();
    }
  });

  it('with no backup folder it says so', async () => {
    const shop = await startShop();
    try {
      const t = shop.tills[0]!;
      const admin = await new TillClient(shop.base, t.credential).login(shop.admin.user_id, PINS.admin);
      expect((await admin.call('GET', '/api/backup')).body).toMatchObject({ backupDir: null });
      const reply = await admin.call('POST', '/api/backup', {});
      expect(reply.status).toBe(409);
      expect(reply.body.error).toMatch(/no backup folder/);
    } finally {
      await shop.close();
    }
  });

  it('a failing backup folder answers 503 with the reason', async () => {
    const dir = freshDir();
    writeFileSync(join(dir, 'a-file'), 'x');
    const shop = await startShop({}, { backupDir: join(dir, 'a-file', 'backups') });
    try {
      const t = shop.tills[0]!;
      const admin = await new TillClient(shop.base, t.credential).login(shop.admin.user_id, PINS.admin);
      const reply = await admin.call('POST', '/api/backup', {});
      expect(reply.status).toBe(503);
      expect(reply.body.error).toMatch(/backup folder/);
    } finally {
      await shop.close();
    }
  });
});

describe('npm run till:backup', () => {
  it('backs up a stopped till to the configured folder', async () => {
    const pc = freshDir('till-update-');
    const db = openDb(join(pc, 'till.sqlite'));
    db.close();
    writeFileSync(join(pc, 'till.config.json'), JSON.stringify({ db: 'till.sqlite', backupDir: 'usb', backupKeepDays: 30 }));
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/till-backup.ts', import.meta.url))], {
      cwd: tmpdir(),
      encoding: 'utf8',
      env: { ...process.env, TILL_CONFIG: join(pc, 'till.config.json'), TILL_DB: '', TILL_BACKUP_DIR: '' },
    });
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(backupFiles(join(pc, 'usb'))).toHaveLength(1);
  });
});

describe('npm run till:restore', () => {
  async function shopBackup() {
    const backupDir = join(freshDir(), 'usb');
    const shop = await startShop();
    const service = new BackupService(shop.db, { dir: backupDir, keepDays: 30 });
    const made = await service.backupNow();
    const snap = snapshot(shop.db);
    await shop.close();
    return { file: join(backupDir, made.file), snap };
  }

  it('refuses a damaged or foreign file and changes nothing', async () => {
    const pc = freshDir('till-newpc-');
    writeFileSync(join(pc, 'garbage.sqlite'), 'this is not a database');
    const plain = new DatabaseSync(join(pc, 'other.sqlite'));
    plain.exec('CREATE TABLE notes (x)');
    plain.close();
    for (const file of ['garbage.sqlite', 'other.sqlite', 'missing.sqlite']) {
      const result = restore(pc, [join(pc, file), join(pc, 'data')]);
      expect(result.status, result.output).not.toBe(0);
      expect(existsSync(join(pc, 'till.config.json'))).toBe(false);
      expect(existsSync(join(pc, 'data'))).toBe(false);
    }
  });

  it('replaces an existing till only when told to, keeping the old data aside', async () => {
    const { file, snap } = await shopBackup();
    const pc = freshDir('till-oldpc-');
    mkdirSync(join(pc, 'data'));
    const dbPath = join(pc, 'data', 'till.sqlite');
    const current = openDb(dbPath);
    current.exec("INSERT INTO till_settings (key, value, updated_at) VALUES ('marker', 42, '2026-12-17T00:00:00Z')");
    current.close();
    writeFileSync(join(pc, 'till.config.json'), JSON.stringify({ db: dbPath, deviceId: 'keep-me', host: '127.0.0.1', port: 0, backupDir: null, backupKeepDays: 30 }));

    const declined = restore(pc, [file, 'no']);
    expect(declined.status).not.toBe(0);
    const still = openDb(dbPath);
    expect(still.prepare("SELECT value FROM till_settings WHERE key = 'marker'").get()).toEqual({ value: 42 });
    still.close();

    const accepted = restore(pc, [file, 'RESTORE']);
    expect(accepted.status, accepted.output).toBe(0);
    const restored = openDb(dbPath);
    expect(snapshot(restored)).toEqual(snap);
    restored.close();
    const aside = readdirSync(join(pc, 'data')).filter((name) => name.startsWith('till.sqlite.before-restore-') && name.endsWith('.sqlite'));
    expect(aside).toHaveLength(1);
    const old = new DatabaseSync(join(pc, 'data', aside[0]!), { readOnly: true });
    expect(old.prepare("SELECT value FROM till_settings WHERE key = 'marker'").get()).toEqual({ value: 42 });
    old.close();
    // The existing config (this PC's till) is kept.
    expect(JSON.parse(readFileSync(join(pc, 'till.config.json'), 'utf8')).deviceId).toBe('keep-me');
  });

  it('refuses while the till is running', async () => {
    const { file } = await shopBackup();
    const pc = freshDir('till-busy-');
    const running = createServer((_req, res) => res.end('till'));
    await new Promise<void>((resolve) => running.listen(0, '127.0.0.1', resolve));
    try {
      const port = (running.address() as AddressInfo).port;
      writeFileSync(join(pc, 'till.config.json'), JSON.stringify({ db: join(pc, 'till.sqlite'), host: '127.0.0.1', port, backupDir: null, backupKeepDays: 30 }));
      const result = await restoreAsync(pc, [file, 'RESTORE']);
      expect(result.status, result.output).not.toBe(0);
      expect(result.output).toMatch(/stop the till/i);
      expect(existsSync(join(pc, 'till.sqlite'))).toBe(false);
    } finally {
      running.close();
    }
  });
});
