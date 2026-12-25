/**
 * Run the till server:
 *
 *   npm run till
 *
 * It reads till.config.json (written by `npm run till:setup`; another file
 * with TILL_CONFIG). Any of TILL_DB, TILL_DEVICE_ID, TILL_HOST, TILL_PORT, TILL_BRAND and
 * TILL_BACKUP_DIR, when set, override the file. With a backup folder set it
 * backs up once a day (checked hourly) and keeps 30 days. With host 127.0.0.1 only this
 * PC can use it; with 0.0.0.0 the shop's other tills can too, once an admin
 * pairs each of them.
 */
import { join } from 'node:path';
import { configPath, loadTillConfig, TillConfigError, type TillConfig } from '../src/config/till-config.ts';
import { openDb } from '../src/db/db.ts';
import { Sealer } from '../src/domain/sealed-payload.ts';
import { BackupService } from '../src/ops/backup.ts';
import { PrintService } from '../src/print/print-service.ts';
import { ShopClient, type ShopConnection } from '../src/sync/shop-client.ts';
import { ShopSync } from '../src/sync/shop-sync.ts';
import { startTillUi } from '../src/ui/server.ts';

let config: TillConfig;
try {
  config = loadTillConfig();
} catch (error) {
  if (error instanceof TillConfigError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
if (!config.db) {
  console.error(`No till database configured. Run "npm run till:setup" first (it writes ${configPath()}), or set TILL_DB.`);
  process.exit(1);
}

const db = openDb(config.db);
const backups = config.backupDir ? new BackupService(db, { dir: config.backupDir, keepDays: config.backupKeepDays }) : undefined;
const printing = new PrintService(db, { shopName: config.shopName ?? 'Shop', printers: config.printers ?? {} });
const shop = config.sync?.shopKey ? connectShop({ ...config.sync, shopKey: config.sync.shopKey }) : undefined;
const till = await startTillUi(db, {
  ...(backups ? { backups } : {}),
  printing,
  host: config.host,
  port: config.port,
  ...(config.deviceId ? { deviceId: config.deviceId } : {}),
  ...(config.brand ? { brand: config.brand } : {}),
  ...(config.sync ? { office: { url: config.sync.url, publicKey: config.sync.publicKey } } : {}),
  ...(shop ? { shop } : {}),
});

console.log(
  `Till UI on http://${config.host}:${till.port} (${config.shopName ?? 'shop'}; this PC's till ${config.deviceId ?? 'none: pair it'})`,
);
const printerTills = Object.keys(config.printers ?? {});
console.log(
  printerTills.length
    ? `Receipt printers for ${printerTills.join(', ')}`
    : 'No receipt printer set up: receipts show on screen only (see docs/printing.md).',
);
if (backups) {
  console.log(`Daily backup to ${backups.dir}, kept ${backups.keepDays} days`);
  backups.start((result, status) => {
    if (result === 'done') console.log(`Backed up to ${join(status.backupDir, status.lastFile ?? '')}`);
    if (result === 'failed') console.error(`BACKUP FAILED: ${status.lastError}`);
  });
} else {
  console.log('No backup folder set: add backupDir to till.config.json (see README).');
}
if (shop) {
  console.log(`Sending the shop's records to ${config.sync!.url}`);
  shop.sync.start();
} else {
  console.log(`${config.sync ? 'No shop key yet' : 'Not connected to Supabase'}: this shop's records stay on this PC (see "Connect the till" in SETUP.md).`);
}
const stop = () => void till.close().then(async () => {
  backups?.stop();
  await shop?.sync.stop();
  db.close();
  process.exit(0);
});
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

function connectShop(connection: ShopConnection) {
  const sealer = new Sealer(connection.shopKey);
  const sync = new ShopSync(db, new ShopClient(connection), {
    ...(config.deviceId ? { deviceId: config.deviceId } : {}),
    sealer,
    log: (message) => console.log(`${new Date().toISOString()} ${message}`),
  });
  return { sync, sealer };
}
