import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';

/**
 * Where a till finds its database and how it listens: till.config.json,
 * written by `npm run till:setup`, so `npm run till` needs no environment
 * variables (they paste differently in bash and PowerShell). Environment
 * variables, when set and not empty, still override the file.
 */
export interface TillConfig {
  shopName?: string;
  /** Absolute path of the SQLite file. */
  db?: string;
  /** The till on the server PC itself (its own browser, over loopback). */
  deviceId?: string;
  /** 127.0.0.1 = this PC only; 0.0.0.0 = the shop network too. */
  host: string;
  port: number;
  /** A second disk or USB drive for the daily backup; null = no automatic backup. */
  backupDir: string | null;
  backupKeepDays: number;
}

export class TillConfigError extends Error {
  override name = 'TillConfigError';
}

export const DEFAULTS = { host: '127.0.0.1', port: 8787, backupDir: null, backupKeepDays: 30 } as const;

type Env = Record<string, string | undefined>;

export function configPath(env: Env = process.env, cwd = process.cwd()): string {
  return resolve(cwd, env.TILL_CONFIG || 'till.config.json');
}

function set(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

export function readConfigFile(path: string): Partial<TillConfig> {
  if (!existsSync(path)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new TillConfigError(`${path} is not valid JSON (${(error as Error).message}); fix it or run the setup again`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new TillConfigError(`${path} must hold a JSON object`);
  }
  return parsed as Partial<TillConfig>;
}

/** The till's settings: the config file, then any non-empty TILL_* variables over it. */
export function loadTillConfig(env: Env = process.env, cwd = process.cwd()): TillConfig {
  const path = configPath(env, cwd);
  const file = readConfigFile(path);
  const base = dirname(path);
  const fileDb = typeof file.db === 'string' && file.db ? (isAbsolute(file.db) ? file.db : resolve(base, file.db)) : undefined;
  const port = set(env.TILL_PORT) ?? file.port ?? DEFAULTS.port;
  const keep = set(env.TILL_BACKUP_KEEP_DAYS) ?? file.backupKeepDays ?? DEFAULTS.backupKeepDays;
  const config: TillConfig = {
    ...(file.shopName ? { shopName: file.shopName } : {}),
    host: set(env.TILL_HOST) ?? file.host ?? DEFAULTS.host,
    port: Number(port),
    backupDir:
      set(env.TILL_BACKUP_DIR) !== undefined
        ? resolve(cwd, set(env.TILL_BACKUP_DIR)!)
        : typeof file.backupDir === 'string' && file.backupDir
          ? resolve(base, file.backupDir)
          : null,
    backupKeepDays: Number(keep),
  };
  const db = set(env.TILL_DB) ? resolve(cwd, set(env.TILL_DB)!) : fileDb;
  const deviceId = set(env.TILL_DEVICE_ID) ?? file.deviceId;
  if (db) config.db = db;
  if (deviceId) config.deviceId = deviceId;
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65_535) {
    throw new TillConfigError(`port must be a whole number from 0 to 65535, got '${port}'`);
  }
  if (!Number.isInteger(config.backupKeepDays) || config.backupKeepDays < 1) {
    throw new TillConfigError(`backupKeepDays must be a whole number of days (1 or more), got '${keep}'`);
  }
  return config;
}

/** Write the config file whole or not at all. */
export function writeConfigFile(path: string, config: TillConfig): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'w' });
  renameSync(temp, path);
}
