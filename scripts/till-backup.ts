/**
 * Back up the till now, from the command line:
 *
 *   npm run till:backup
 *
 * For updates: stop the till, run this, then change the code. It writes to
 * backupDir from till.config.json, the same way the daily backup does.
 */
import { loadTillConfig, TillConfigError } from '../src/config/till-config.ts';
import { openDb } from '../src/db/db.ts';
import { BackupError, BackupService } from '../src/ops/backup.ts';

try {
  const config = loadTillConfig();
  if (!config.db) throw new TillConfigError('No till database configured. Run "npm run till:setup" first.');
  if (!config.backupDir) throw new TillConfigError('No backup folder set: add backupDir to till.config.json.');
  const db = openDb(config.db);
  try {
    const made = await new BackupService(db, { dir: config.backupDir, keepDays: config.backupKeepDays }).backupNow();
    console.log(`Backed up to ${config.backupDir} as ${made.file} (${Math.round(made.bytes / 1024)} KB).`);
  } finally {
    db.close();
  }
} catch (error) {
  if (error instanceof TillConfigError || error instanceof BackupError) {
    console.error(error.message);
    process.exit(1);
  }
  throw error;
}
