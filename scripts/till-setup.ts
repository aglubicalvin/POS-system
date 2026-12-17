/**
 * First-time setup of a shop's till server, with no developer:
 *
 *   npm run till:setup
 *
 * Asks for the shop name, where to keep the data, this till's name, whether
 * other tills on the shop network may connect, and the first admin's name and
 * PIN. On an EMPTY database it creates the shop's first till (this PC) and that
 * admin, writes till.config.json, and prints this till's TILL_DEVICE_ID. It
 * refuses to run against a till that is already set up. The PIN is never
 * printed or written anywhere but as a hash in the database.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { configPath, DEFAULTS, writeConfigFile, type TillConfig } from '../src/config/till-config.ts';
import { openDb, transaction } from '../src/db/db.ts';
import { appendAudit } from '../src/domain/audit.ts';
import { registerDevice } from '../src/domain/devices.ts';
import { newUuid } from '../src/domain/ids.ts';
import { createUser } from '../src/domain/users.ts';

const interactive = Boolean(process.stdin.isTTY);
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: interactive });
let muted = false;
// Hide what is typed for the PIN (only when someone is typing at a terminal).
(rl as unknown as { _writeToOutput: (text: string) => void })._writeToOutput = (text: string) => {
  if (!muted) process.stdout.write(text);
};
const lines = rl[Symbol.asyncIterator]();

async function ask(question: string, { secret = false, fallback = '' } = {}): Promise<string> {
  process.stdout.write(question);
  muted = secret && interactive;
  const next = await lines.next();
  muted = false;
  if (secret && interactive) process.stdout.write('\n');
  else if (!interactive) process.stdout.write('\n');
  const answer = next.done ? '' : String(next.value).trim();
  return answer === '' ? fallback : answer;
}

function stop(message: string): never {
  console.error(`\n${message}`);
  rl.close();
  process.exit(1);
}

const config = configPath();
if (existsSync(config)) stop(`This till is already set up (${config}). Nothing was changed.`);

console.log('Business Store till setup. Press Enter to accept a [default].\n');
const shopName = await ask('Shop name: ');
const dataDir = resolve(await ask('Folder for the till database [./data]: ', { fallback: './data' }));
const tillName = await ask('Name of this till [TILL-1]: ', { fallback: 'TILL-1' });
const network = (await ask('Let other tills on the shop network connect to this PC? (y/N): ')).toLowerCase();
const backupAnswer = await ask('Daily backup folder on a second disk or USB drive, for example E:\\till-backups (Enter to skip): ');
const adminName = await ask("First admin's full name: ");
const pin = await ask('Admin PIN (4 to 8 digits): ', { secret: true });
const pinAgain = await ask('Admin PIN again: ', { secret: true });
rl.close();

// Check every answer before anything is created.
if (!shopName) stop('A shop name is needed. Nothing was changed.');
if (!/^[A-Za-z0-9 _.-]{1,32}$/.test(tillName)) stop('The till name must be 1-32 letters, digits, spaces or _.- . Nothing was changed.');
if (!['', 'y', 'yes', 'n', 'no'].includes(network)) stop('Answer y or n for the shop network. Nothing was changed.');
if (!adminName) stop("The admin's name is needed. Nothing was changed.");
if (!/^\d{4,8}$/.test(pin)) stop('The PIN must be 4 to 8 digits. Nothing was changed.');
if (pin !== pinAgain) stop('The two PINs did not match. Nothing was changed.');

const dbPath = join(dataDir, 'till.sqlite');
if (existsSync(dbPath)) {
  const existing = openDb(dbPath);
  const held = existing.prepare('SELECT (SELECT COUNT(*) FROM devices) + (SELECT COUNT(*) FROM users) AS n').get() as { n: number };
  existing.close();
  if (held.n > 0) stop(`${dbPath} already holds a shop. Use a new folder, or restore that shop instead. Nothing was changed.`);
}

mkdirSync(dataDir, { recursive: true });
const db = openDb(dbPath);
const { deviceId, adminId } = transaction(db, () => {
  const { device } = registerDevice(db, { storeId: newUuid(), name: tillName, model: 'till server' });
  // Admins are shop-wide: not bound to any one till.
  const admin = createUser(db, { fullName: adminName, role: 'admin', pin });
  appendAudit(db, {
    deviceId: device.device_id,
    actorId: admin.user_id,
    action: 'shop.setup',
    entityType: 'device',
    entityId: device.device_id,
    details: { shopName, tillName },
  });
  return { deviceId: device.device_id, adminId: admin.user_id };
});
db.close();

const settings: TillConfig = {
  shopName,
  db: dbPath,
  deviceId,
  host: network.startsWith('y') ? '0.0.0.0' : DEFAULTS.host,
  port: DEFAULTS.port,
  backupDir: backupAnswer ? resolve(backupAnswer) : DEFAULTS.backupDir,
  backupKeepDays: DEFAULTS.backupKeepDays,
};
writeConfigFile(config, settings);

console.log(`
Done. ${shopName} is set up.
  Database:    ${dbPath}
  Settings:    ${config}
  This till:   ${tillName}
  First admin: ${adminName} (${adminId})

This till's device id (keep it with the shop's records):
TILL_DEVICE_ID=${deviceId}

Next:
  1. Start the till:   npm run till
  2. On this PC open http://127.0.0.1:${settings.port} and log in as ${adminName}.
  3. Add managers and cashiers, products and stock from the Manage button.
  ${settings.backupDir ? `Backups: daily to ${settings.backupDir}, kept 30 days.` : 'No backup folder yet: set backupDir in till.config.json (see README).'}`);
if (settings.host === '0.0.0.0') {
  console.log(`  4. On each other till PC, open http://<this PC's address>:${settings.port} and
     have an admin pair it. Keep the till server on the shop's own wired or
     private network, never on guest Wi-Fi.`);
}
