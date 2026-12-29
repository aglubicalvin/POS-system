/**
 * Restore the till from a backup:
 *
 *   npm run till:restore
 *
 * Asks for the backup file (for example E:\till-backups\till-20261217T...Z.sqlite).
 * It checks the file first: a sound SQLite database, holding a till, with
 * every till's audit chain intact and stock that matches its ledger. Then:
 *
 * - on a NEW PC (no till.config.json) it asks for the data folder, whether
 *   other tills on the shop network may connect, and the daily backup folder
 *   (the same questions as setup), puts the backup there and writes
 *   till.config.json with the shop name from the backup;
 * - on a PC that already has a till, the till must be stopped, and you must
 *   type RESTORE. The current database is kept beside it as
 *   till.sqlite.before-restore-<time>.sqlite, never deleted. Its
 *   till.config.json is kept as it is.
 *
 * The new-PC questions can be answered with flags instead:
 *   npm run till:restore -- --shop-network=yes --backup-dir=E:\till-backups
 *   npm run till:restore -- --shop-network=no --no-backup
 */
import { copyFileSync, existsSync, mkdirSync, renameSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { configPath, DEFAULTS, loadTillConfig, TillConfigError, writeConfigFile } from '../src/config/till-config.ts';
import { openDb, type Db } from '../src/db/db.ts';
import { verifyChain } from '../src/domain/audit.ts';
import { highestNumber, leaveNumbersOut } from '../src/domain/shop-customers.ts';
import { verifyStockCache } from '../src/domain/stock.ts';
import { integrityOf } from '../src/ops/backup.ts';

/** --shop-network=yes|no, --backup-dir=PATH, --no-backup; anything else is refused. */
function readFlags(argv: string[]): { network?: boolean; backupDir?: string | null } {
  const flags: { network?: boolean; backupDir?: string | null } = {};
  for (const arg of argv) {
    const [name, value] = arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (name === '--shop-network' && (value === 'yes' || value === 'no')) flags.network = value === 'yes';
    else if (name === '--backup-dir' && value) {
      if (flags.backupDir === null) fail('Give either --backup-dir or --no-backup, not both. Nothing was changed.');
      flags.backupDir = resolve(value);
    } else if (name === '--no-backup' && value === undefined) {
      if (typeof flags.backupDir === 'string') fail('Give either --backup-dir or --no-backup, not both. Nothing was changed.');
      flags.backupDir = null;
    } else {
      fail(`Unknown option ${arg}. Use --shop-network=yes|no and --backup-dir=PATH or --no-backup. Nothing was changed.`);
    }
  }
  return flags;
}
function fail(message: string): never {
  console.error(message);
  process.exit(1);
}
const flags = readFlags(process.argv.slice(2));

const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
const lines = rl[Symbol.asyncIterator]();
async function ask(question: string, fallback = ''): Promise<string> {
  process.stdout.write(question);
  const next = await lines.next();
  if (!process.stdin.isTTY) process.stdout.write('\n');
  const answer = next.done ? '' : String(next.value).trim().replace(/^"(.*)"$/, '$1');
  return answer === '' ? fallback : answer;
}
function stop(message: string): never {
  console.error(`\n${message}`);
  rl.close();
  process.exit(1);
}

interface Checked {
  sales: number;
  payments: number;
  products: number;
  audit: number;
  lastSaleAt: string | null;
  serverTill: { device_id: string; name: string } | undefined;
  shopName: string | undefined;
}

/** Everything a backup must pass before it replaces anything. */
function checkBackup(path: string): Checked {
  if (!existsSync(path)) stop(`No file at ${path}. Nothing was changed.`);
  const integrity = integrityOf(path);
  if (integrity !== 'ok') stop(`${path} is not a sound till database (${integrity}). Nothing was changed.`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = new Set((db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((t) => t.name));
    for (const table of ['devices', 'users', 'sales', 'payments', 'audit_log', 'stock_on_hand']) {
      if (!tables.has(table)) stop(`${path} is not a till backup (no ${table} table). Nothing was changed.`);
    }
    const devices = db.prepare('SELECT device_id, name FROM devices ORDER BY rowid').all() as Array<{ device_id: string; name: string }>;
    if (devices.length === 0) stop(`${path} holds no shop. Nothing was changed.`);
    for (const device of devices) {
      const chain = verifyChain(db as unknown as Db, device.device_id);
      if (!chain.ok) stop(`The audit log of till ${device.name} in this backup is broken (${chain.reason}). Nothing was changed.`);
    }
    if (!verifyStockCache(db as unknown as Db).ok) stop('Stock levels in this backup do not match its stock ledger. Nothing was changed.');
    const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    // The server PC's till: the one setup created, else the shop's first.
    const setup = db.prepare("SELECT entity_id FROM audit_log WHERE action = 'shop.setup' ORDER BY occurred_at LIMIT 1").get() as
      | { entity_id: string }
      | undefined;
    const setupDetails = db
      .prepare("SELECT details FROM audit_log WHERE action = 'shop.setup' ORDER BY occurred_at LIMIT 1")
      .get() as { details: string | null } | undefined;
    let shopName: string | undefined;
    try {
      const parsed = setupDetails?.details ? (JSON.parse(setupDetails.details) as { shopName?: unknown }) : {};
      if (typeof parsed.shopName === 'string' && parsed.shopName) shopName = parsed.shopName;
    } catch {
      shopName = undefined;
    }
    return {
      shopName,
      sales: n('SELECT COUNT(*) AS n FROM sales'),
      payments: n('SELECT COUNT(*) AS n FROM payments'),
      products: n('SELECT COUNT(*) AS n FROM products'),
      audit: n('SELECT COUNT(*) AS n FROM audit_log'),
      lastSaleAt: (db.prepare('SELECT MAX(created_at) AS at FROM sales').get() as { at: string | null }).at,
      serverTill: devices.find((d) => d.device_id === setup?.entity_id) ?? devices[0],
    };
  } finally {
    db.close();
  }
}

/** Of the till data that is replaced. 0 when it can't be read, or is from before customers had numbers. */
function highestCustomerNumber(path: string): number {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    return highestNumber(db);
  } catch {
    return 0;
  } finally {
    db?.close();
  }
}

/** Is a till answering on this PC right now? */
async function tillIsRunning(port: number): Promise<boolean> {
  if (!port) return false;
  try {
    await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_500) });
    return true;
  } catch {
    return false;
  }
}

const config = configPath();
const hasConfig = existsSync(config);
let current: ReturnType<typeof loadTillConfig> | undefined;
if (hasConfig) {
  try {
    current = loadTillConfig();
  } catch (error) {
    if (error instanceof TillConfigError) stop(error.message);
    throw error;
  }
}

console.log('Business Store till restore.\n');
const file = resolve(await ask('Backup file to restore: '));
const checked = checkBackup(file);
console.log(
  `\nThe backup is sound: ${checked.sales} sales, ${checked.payments} payments, ${checked.products} products, ` +
    `${checked.audit} audit entries; last sale ${checked.lastSaleAt ?? 'none'}.`,
);

let dbPath: string;
let network = false;
let backupDir: string | null = null;
if (current?.db) {
  if (flags.network !== undefined || flags.backupDir !== undefined) {
    console.log(`\nThis PC already has a till: its settings in ${config} are kept, so --shop-network and --backup-dir are not used.`);
  }
  dbPath = current.db;
  if (await tillIsRunning(current.port)) stop('The till is running. Stop the till first (docs/install-windows.md, "Stop and start"), then restore. Nothing was changed.');
  if (existsSync(dbPath)) {
    const answer = await ask(`\nThis replaces the till data in ${dbPath} (kept beside it, not deleted).\nType RESTORE to go ahead: `);
    if (answer !== 'RESTORE') stop('Not restored. Nothing was changed.');
  }
} else {
  const dataDir = resolve(await ask('Folder for the till database [./data]: ', './data'));
  dbPath = join(dataDir, 'till.sqlite');
  if (existsSync(dbPath)) stop(`${dbPath} already exists. Choose an empty folder. Nothing was changed.`);
  // The same two questions as setup, so the restored PC is a working shop server.
  if (flags.network === undefined) {
    const answer = (await ask('Let other tills on the shop network connect to this PC? (y/N): ')).toLowerCase();
    if (!['', 'y', 'yes', 'n', 'no'].includes(answer)) stop('Answer y or n for the shop network. Nothing was changed.');
    network = answer.startsWith('y');
  } else {
    network = flags.network;
  }
  if (flags.backupDir === undefined) {
    const answer = await ask('Daily backup folder on a second disk or USB drive, for example E:\\till-backups (Enter to skip): ');
    backupDir = answer ? resolve(answer) : null;
  } else {
    backupDir = flags.backupDir;
  }
}
rl.close();

mkdirSync(resolve(dbPath, '..'), { recursive: true });
let replaced = 0;
if (existsSync(dbPath)) {
  const aside = `${dbPath}.before-restore-${new Date().toISOString().replace(/[-:.]/g, '')}`;
  renameSync(dbPath, `${aside}.sqlite`);
  // A stopped till leaves its WAL beside the file; it belongs to the old data.
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${dbPath}${suffix}`)) renameSync(`${dbPath}${suffix}`, `${aside}.sqlite${suffix}`);
  }
  console.log(`The old till data is kept as ${aside}.sqlite`);
  replaced = highestCustomerNumber(`${aside}.sqlite`);
}
copyFileSync(file, dbPath);
// Bring an older backup up to this version's schema, then check it again.
const restored = openDb(dbPath);
leaveNumbersOut(restored, replaced);
restored.close();
const after = checkBackup(dbPath);
if (after.sales !== checked.sales || after.payments !== checked.payments || after.audit !== checked.audit) {
  stop(`The restored copy at ${dbPath} does not match the backup. Do not start the till; ask for help.`);
}

if (!hasConfig) {
  writeConfigFile(config, {
    ...(checked.shopName ? { shopName: checked.shopName } : {}),
    db: dbPath,
    ...(checked.serverTill ? { deviceId: checked.serverTill.device_id } : {}),
    host: network ? '0.0.0.0' : DEFAULTS.host,
    port: DEFAULTS.port,
    backupDir,
    backupKeepDays: DEFAULTS.backupKeepDays,
  });
}

console.log(`
Restored to ${dbPath}.
${hasConfig ? '' : `Settings written to ${config} (this PC is till ${checked.serverTill?.name}${checked.shopName ? ` of ${checked.shopName}` : ''}).\n`}Start the till again:  npm run till
Other till PCs keep their pairing; if one asks to pair again, an admin pairs it.`);
if (!hasConfig) {
  console.log(
    backupDir
      ? `Backups: daily to ${backupDir}, kept ${DEFAULTS.backupKeepDays} days.`
      : 'No backup folder yet: set backupDir in till.config.json (see README), or restore again with --backup-dir.',
  );
  if (network) {
    console.log(`Other tills: open http://<this PC's address>:${DEFAULTS.port}. Keep the till server on the shop's own wired or
private network, never on guest Wi-Fi.`);
  }
}
