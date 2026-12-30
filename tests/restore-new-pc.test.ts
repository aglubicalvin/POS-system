import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Review 6384130658: restoring onto a NEW PC must give a working shop server,
 * not a till that listens on this PC only and never backs up. The restore asks
 * the same two questions as setup (other tills on the shop network? backup
 * folder?), or takes them as flags, and keeps the shop name from the backup.
 * The installer then adds the firewall rule for such a till, and asks for
 * network and backup settings when a config lacks them.
 */
const SETUP = fileURLToPath(new URL('../scripts/till-setup.ts', import.meta.url));
const RESTORE = fileURLToPath(new URL('../scripts/till-restore.ts', import.meta.url));
const INSTALLER = fileURLToPath(new URL('../scripts/windows/install-till.ps1', import.meta.url));
const CODE = fileURLToPath(new URL('..', import.meta.url));

const dirs: string[] = [];
function freshDir(prefix = 'till-restore-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const env = (dir: string) => ({ ...process.env, TILL_CONFIG: join(dir, 'till.config.json'), TILL_DB: '', TILL_DEVICE_ID: '', TILL_HOST: '', TILL_BACKUP_DIR: '' });

function restore(dir: string, input: string[], args: string[] = []) {
  const result = spawnSync(process.execPath, [RESTORE, ...args], { cwd: dir, input: `${input.join('\n')}\n`, encoding: 'utf8', env: env(dir), timeout: 30_000 });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}
const configOf = (dir: string) => JSON.parse(readFileSync(join(dir, 'till.config.json'), 'utf8'));

let backup: string;
let deviceId: string;

beforeAll(() => {
  // A shop set up the documented way, then its database copied off as a backup.
  const shop = freshDir('till-oldshop-');
  const setup = spawnSync(process.execPath, [SETUP], {
    cwd: shop,
    input: ['Kumasi Electricals', join(shop, 'data'), 'TILL-1', 'y', '', 'Esi Admin', '482913', '482913', ''].join('\n'),
    encoding: 'utf8',
    env: env(shop),
  });
  expect(setup.status, `${setup.stdout}${setup.stderr}`).toBe(0);
  deviceId = configOf(shop).deviceId;
  backup = join(freshDir('till-usb-'), 'till-20261217T120000000Z.sqlite');
  copyFileSync(join(shop, 'data', 'till.sqlite'), backup);
});

describe('npm run till:restore on a new PC', () => {
  it('asks about the shop network and the backup folder, and keeps the shop name', () => {
    const pc = freshDir();
    const result = restore(pc, [backup, join(pc, 'data'), 'y', join(pc, 'usb')]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).toMatch(/Let other tills on the shop network connect to this PC\? \(y\/N\)/);
    expect(configOf(pc)).toEqual({
      shopName: 'Kumasi Electricals',
      db: join(pc, 'data', 'till.sqlite'),
      deviceId,
      host: '0.0.0.0',
      port: 8787,
      backupDir: resolve(pc, 'usb'),
      backupKeepDays: 30,
    });
    const db = new DatabaseSync(join(pc, 'data', 'till.sqlite'), { readOnly: true });
    expect(db.prepare("SELECT value FROM sync_state WHERE key = 'customer_numbers_after'").get(), 'customer numbers given out since the backup are left out').toEqual({ value: '500' });
    db.close();
    expect(result.output).toContain('Backups: daily to');
    expect(result.output).toMatch(/never on guest Wi-Fi/);
  });

  it('the same backup put back twice: customer numbers given out in between are left out too', () => {
    const pc = freshDir();
    expect(restore(pc, [backup, join(pc, 'data'), 'n', '']).status).toBe(0);
    // Not the port of a till that may be running on this PC.
    writeFileSync(join(pc, 'till.config.json'), JSON.stringify({ ...configOf(pc), port: 48_787 }));
    const file = join(pc, 'data', 'till.sqlite');
    const till = new DatabaseSync(file);
    till.exec("INSERT INTO shop_customers (customer_id, number, sealed, created_at) VALUES ('00000000-0000-4000-8000-000000000502', 502, 'x', '2026-12-29')");
    till.close();
    const again = restore(pc, [backup, 'RESTORE']);
    expect(again.status, again.output).toBe(0);
    const db = new DatabaseSync(file, { readOnly: true });
    expect(db.prepare("SELECT value FROM sync_state WHERE key = 'customer_numbers_after'").get()).toEqual({ value: '1002' });
    db.close();
  });

  it('this PC only and no backup folder, when that is the answer', () => {
    const pc = freshDir();
    const result = restore(pc, [backup, join(pc, 'data'), 'n', '']);
    expect(result.status, result.output).toBe(0);
    expect(configOf(pc)).toMatchObject({ shopName: 'Kumasi Electricals', host: '127.0.0.1', backupDir: null });
    expect(result.output).toMatch(/No backup folder yet/);
  });

  it('takes the answers as flags instead', () => {
    const pc = freshDir();
    const result = restore(pc, [backup, join(pc, 'data')], ['--shop-network=yes', `--backup-dir=${join(pc, 'usb')}`]);
    expect(result.status, result.output).toBe(0);
    expect(result.output).not.toMatch(/shop network connect to this PC\?/);
    expect(configOf(pc)).toMatchObject({ host: '0.0.0.0', backupDir: resolve(pc, 'usb') });

    const local = freshDir();
    expect(restore(local, [backup, join(local, 'data')], ['--shop-network=no', '--no-backup']).status).toBe(0);
    expect(configOf(local)).toMatchObject({ host: '127.0.0.1', backupDir: null });
  });

  it('refuses an unclear answer or an unknown flag before changing anything', () => {
    for (const [input, args] of [
      [['maybe', ''], []],
      [[], ['--shop-network=perhaps']],
      [[], ['--network=yes']],
    ] as Array<[string[], string[]]>) {
      const pc = freshDir();
      const result = restore(pc, [backup, join(pc, 'data'), ...input], args);
      expect(result.status, result.output).not.toBe(0);
      expect(existsSync(join(pc, 'till.config.json'))).toBe(false);
      expect(existsSync(join(pc, 'data', 'till.sqlite'))).toBe(false);
    }
  });
});

/** The installer only really runs on a Windows PC; its -WhatIf run changes nothing and shows each decision. */
const windowsPowerShell = process.platform === 'win32' && spawnSync('powershell', ['-NoProfile', '-Command', '1'], { encoding: 'utf8' }).status === 0;

function installerWhatIf(dataDir: string, args: string[] = []) {
  const result = spawnSync(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', INSTALLER, '-WhatIf', '-DataDir', dataDir, '-InstallDir', CODE.replace(/[\\/]$/, ''), ...args],
    { encoding: 'utf8', timeout: 120_000 },
  );
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

describe.skipIf(!windowsPowerShell)('install-till.ps1 -WhatIf after a restore', () => {
  it('adds the firewall rule for a till restored onto the shop network, and changes nothing', () => {
    const pc = freshDir();
    expect(restore(pc, [backup, join(pc, 'data'), 'y', join(pc, 'usb')]).status).toBe(0);
    const before = readFileSync(join(pc, 'till.config.json'), 'utf8');
    const run = installerWhatIf(pc);
    expect(run.status, run.output).toBe(0);
    expect(run.output).toMatch(/What if: Performing the operation "Allow inbound TCP 8787[^"]*" on target "Business Store Till \(TCP\)"/);
    expect(run.output).not.toMatch(/no firewall rule added/);
    expect(readFileSync(join(pc, 'till.config.json'), 'utf8')).toBe(before);
    expect(existsSync(join(pc, 'logs'))).toBe(false);
  }, 180_000);

  it('asks for network and backup settings a config lacks, instead of "Already set up"', () => {
    const pc = freshDir();
    mkdirSync(join(pc, 'usb'));
    const lacking = JSON.stringify({ db: join(pc, 'data', 'till.sqlite'), deviceId, port: 8787 });
    writeFileSync(join(pc, 'till.config.json'), lacking);
    const run = installerWhatIf(pc, ['-ShopNetwork', 'Yes', '-BackupDir', join(pc, 'usb')]);
    expect(run.status, run.output).toBe(0);
    expect(run.output).toMatch(/lacks the shop network and backup settings/);
    expect(run.output).toMatch(/What if: Performing the operation "Set host 0\.0\.0\.0 and backupDir [^"]*usb" on target "[^"]*till\.config\.json"/);
    expect(run.output).toMatch(/What if: Performing the operation "Allow inbound TCP 8787/);
    expect(readFileSync(join(pc, 'till.config.json'), 'utf8')).toBe(lacking);

    // Without answers and without a person to ask, it stops instead of guessing.
    const unattended = installerWhatIf(pc);
    expect(unattended.status).not.toBe(0);
    expect(unattended.output).toMatch(/-ShopNetwork Yes\|No/);
  }, 180_000);

  it('moves a config from an older restore (host 127.0.0.1, no backupDir) onto the shop network with -ShopNetwork Yes -BackupDir', () => {
    const pc = freshDir();
    mkdirSync(join(pc, 'usb'));
    const older = JSON.stringify({ shopName: 'Kumasi Electricals', db: join(pc, 'data', 'till.sqlite'), deviceId, host: '127.0.0.1', port: 8787, backupDir: null, backupKeepDays: 30 });
    writeFileSync(join(pc, 'till.config.json'), older);
    const run = installerWhatIf(pc, ['-ShopNetwork', 'Yes', '-BackupDir', join(pc, 'usb')]);
    expect(run.status, run.output).toBe(0);
    expect(run.output).toMatch(/What if: Performing the operation "Set host 0\.0\.0\.0 and backupDir [^"]*usb" on target "[^"]*till\.config\.json"/);
    expect(run.output).toMatch(/What if: Performing the operation "Allow inbound TCP 8787/);
    expect(readFileSync(join(pc, 'till.config.json'), 'utf8')).toBe(older);
  }, 180_000);
});
