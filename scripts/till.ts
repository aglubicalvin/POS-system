/**
 * Run the till server:
 *
 *   npm run till
 *
 * It reads till.config.json (written by `npm run till:setup`; another file
 * with TILL_CONFIG). Any of TILL_DB, TILL_DEVICE_ID, TILL_HOST, TILL_PORT and
 * TILL_BACKUP_DIR, when set, override the file. With host 127.0.0.1 only this
 * PC can use it; with 0.0.0.0 the shop's other tills can too, once an admin
 * pairs each of them.
 */
import { configPath, loadTillConfig, TillConfigError, type TillConfig } from '../src/config/till-config.ts';
import { openDb } from '../src/db/db.ts';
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
const till = await startTillUi(db, {
  host: config.host,
  port: config.port,
  ...(config.deviceId ? { deviceId: config.deviceId } : {}),
});

console.log(
  `Till UI on http://${config.host}:${till.port} (${config.shopName ?? 'shop'}; this PC's till ${config.deviceId ?? 'none: pair it'})`,
);
const stop = () => void till.close().then(() => {
  db.close();
  process.exit(0);
});
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
