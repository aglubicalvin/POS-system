import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import type { PrinterConfig } from '../print/printers.ts';
import type { ShopConnection } from '../sync/shop-client.ts';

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
  /** Receipt printers, by till name ("TILL-1") or device id. See docs/printing.md. */
  printers?: Record<string, PrinterConfig>;
  /**
   * The shop's Supabase project. Without it, or without a shop key, nothing leaves this PC.
   * The office pages, where an admin makes the shop key, need only the address and the public key.
   */
  sync?: Omit<ShopConnection, 'shopKey'> & { shopKey?: string };
  /**
   * The brand pack the till shows: a folder name in src/ui/static/brands/
   * (e.g. "kofi-hardware"). Unset: the neutral pack. TILL_BRAND overrides it.
   * Read at start-up, so switching needs a restart, not a rebuild.
   */
  brand?: string;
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
  const brand = set(env.TILL_BRAND) ?? (typeof file.brand === 'string' ? set(file.brand) : undefined);
  if (brand) config.brand = brand;
  config.printers = readPrinters(file.printers);
  const sync = readSync(file.sync, env);
  if (sync) config.sync = sync;
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65_535) {
    throw new TillConfigError(`port must be a whole number from 0 to 65535, got '${port}'`);
  }
  if (!Number.isInteger(config.backupKeepDays) || config.backupKeepDays < 1) {
    throw new TillConfigError(`backupKeepDays must be a whole number of days (1 or more), got '${keep}'`);
  }
  return config;
}

function readPrinters(raw: unknown): Record<string, PrinterConfig> {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new TillConfigError('printers must be an object like { "TILL-1": { "type": "network", "host": "192.168.1.50" } }');
  }
  const printers: Record<string, PrinterConfig> = {};
  for (const [till, entry] of Object.entries(raw as Record<string, unknown>)) {
    const at = `printers["${till}"]`;
    const value = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>;
    if (value.type === 'network') {
      if (typeof value.host !== 'string' || value.host.trim() === '') {
        throw new TillConfigError(`${at}.host must be the printer's IP address, e.g. "192.168.1.50"`);
      }
      const port = value.port ?? 9100;
      if (!Number.isInteger(port) || (port as number) < 1 || (port as number) > 65_535) {
        throw new TillConfigError(`${at}.port must be a port number (usually 9100)`);
      }
      printers[till] = { type: 'network', host: value.host.trim(), port: port as number };
    } else if (value.type === 'windows') {
      if (typeof value.name !== 'string' || value.name.trim() === '') {
        throw new TillConfigError(`${at}.name must be the printer's name as Windows shows it`);
      }
      printers[till] = { type: 'windows', name: value.name.trim() };
    } else {
      throw new TillConfigError(`${at}.type must be "network" (port 9100) or "windows" (a printer installed in Windows)`);
    }
  }
  return printers;
}

/** All three or none. The values themselves are never part of a message: one is a secret. */
export function readSync(raw: unknown, env: Env): TillConfig['sync'] {
  if (raw !== undefined && raw !== null && (typeof raw !== 'object' || Array.isArray(raw))) {
    throw new TillConfigError('sync must be an object like { "url": "https://….supabase.co", "publicKey": "sb_publishable_…", "shopKey": "shop_…" }');
  }
  const file = (raw ?? {}) as Record<string, unknown>;
  const value = (name: string, variable: string) => set(env[variable]) ?? (typeof file[name] === 'string' ? set(file[name]) : undefined);
  const url = value('url', 'TILL_SYNC_URL')?.replace(/\/+$/, '');
  const publicKey = value('publicKey', 'TILL_SYNC_PUBLIC_KEY');
  const shopKey = value('shopKey', 'TILL_SYNC_SHOP_KEY');
  if (!url && !publicKey && !shopKey) return undefined;
  if (!url || !publicKey) {
    const missing = Object.entries({ url, publicKey }).filter(([, v]) => !v).map(([name]) => `sync.${name}`);
    throw new TillConfigError(`to send the shop's records to Supabase, till.config.json also needs ${missing.join(' and ')}`);
  }
  if (!/^https:\/\/[^/?#@]+$/.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(url)) {
    throw new TillConfigError('sync.url must be the address of the Supabase project alone, starting with https://');
  }
  if (opensEverything(publicKey)) {
    throw new TillConfigError('sync.publicKey is a secret key that opens the whole database: take it off this PC and use the publishable key');
  }
  if (shopKey && !/^shop_[0-9a-f]{64}$/.test(shopKey)) {
    throw new TillConfigError('sync.shopKey is not complete: an admin can make a new one in the office pages');
  }
  return { url, publicKey, ...(shopKey ? { shopKey } : {}) };
}

/** The two kinds of service key: `sb_secret_…`, and a token that says service_role. */
function opensEverything(key: string): boolean {
  if (key.startsWith('sb_secret_')) return true;
  try {
    return JSON.parse(Buffer.from(key.split('.')[1] ?? '', 'base64url').toString('utf8')).role !== 'anon';
  } catch {
    return false; // not a token: a publishable key
  }
}

/** Write the config file whole or not at all. */
export function writeConfigFile(path: string, config: TillConfig): void {
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(config, null, 2)}\n`, { flag: 'w' });
  renameSync(temp, path);
}
