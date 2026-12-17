import { mkdirSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { Db } from '../db/db.ts';

/**
 * Daily backups of the till database to a second disk or a USB drive.
 *
 * SQLite's online backup copies a consistent snapshot while the tills keep
 * selling. Each copy is written to a `.partial` file, checked with
 * `PRAGMA integrity_check`, and only then renamed to its final name, so a
 * file named like a backup is always a whole, readable database. Only files
 * named like this service's own backups are ever deleted.
 */
export const BACKUP_FILE = /^till-(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(\d{3})Z\.sqlite$/;
const DAY_MS = 86_400_000;

export interface BackupOptions {
  dir: string;
  keepDays: number;
  /** Another backup is due once the newest is this old. Default 20 hours: daily, with slack. */
  maxAgeMs?: number;
  /** How often the schedule looks. Default hourly. */
  checkEveryMs?: number;
  now?: () => Date;
}

export interface BackupStatus {
  backupDir: string;
  keepDays: number;
  lastBackupAt: string | null;
  lastFile: string | null;
  lastError: string | null;
}

export interface BackupResult {
  file: string;
  at: string;
  bytes: number;
  removed: string[];
}

export class BackupError extends Error {
  override name = 'BackupError';
}

function fileName(at: Date): string {
  return `till-${at.toISOString().replace(/[-:.]/g, '')}`.replace(/Z$/, 'Z.sqlite');
}

function timeOf(name: string): Date | undefined {
  const m = BACKUP_FILE.exec(name);
  return m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!, +m[7]!)) : undefined;
}

/** Open a database file read-only and say whether it is a whole, sound SQLite file. */
export function integrityOf(path: string): string {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all() as Array<{ integrity_check: string }>;
    return rows.map((row) => row.integrity_check).join('; ');
  } catch (error) {
    return (error as Error).message;
  } finally {
    db?.close();
  }
}

export class BackupService {
  readonly dir: string;
  readonly keepDays: number;
  private readonly maxAgeMs: number;
  private readonly checkEveryMs: number;
  private readonly now: () => Date;
  private readonly db: Db;
  private lastError: string | null = null;
  private running: Promise<BackupResult> | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(db: Db, options: BackupOptions) {
    this.db = db;
    this.dir = options.dir;
    this.keepDays = options.keepDays;
    this.maxAgeMs = options.maxAgeMs ?? 20 * 60 * 60 * 1000;
    this.checkEveryMs = options.checkEveryMs ?? 60 * 60 * 1000;
    this.now = options.now ?? (() => new Date());
  }

  /** This service's backups in the folder, newest first (none if the folder can't be read). */
  private ownBackups(): Array<{ name: string; at: Date }> {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .map((name) => ({ name, at: timeOf(name) }))
      .filter((entry): entry is { name: string; at: Date } => entry.at !== undefined)
      .sort((a, b) => b.at.getTime() - a.at.getTime());
  }

  status(): BackupStatus {
    const newest = this.ownBackups()[0];
    return {
      backupDir: this.dir,
      keepDays: this.keepDays,
      lastBackupAt: newest ? newest.at.toISOString() : null,
      lastFile: newest ? newest.name : null,
      lastError: this.lastError,
    };
  }

  /** Back up now. Two calls at once share one backup. */
  backupNow(): Promise<BackupResult> {
    this.running ??= this.run().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  private async run(): Promise<BackupResult> {
    const at = this.now();
    const name = fileName(at);
    const partial = join(this.dir, `${name}.partial`);
    try {
      try {
        mkdirSync(this.dir, { recursive: true });
      } catch (error) {
        throw new BackupError(`the backup folder ${this.dir} can't be used (${(error as NodeJS.ErrnoException).code ?? (error as Error).message}); is the USB drive or second disk plugged in?`);
      }
      try {
        await backup(this.db, partial);
      } catch (error) {
        throw new BackupError(`writing to the backup folder ${this.dir} failed: ${(error as Error).message}`);
      }
      // One self-contained file: no -wal/-shm beside it on the USB drive.
      const copy = new DatabaseSync(partial);
      try {
        copy.exec('PRAGMA journal_mode = DELETE;');
      } finally {
        copy.close();
      }
      const integrity = integrityOf(partial);
      if (integrity !== 'ok') throw new BackupError(`the backup in ${this.dir} failed its integrity check: ${integrity}`);
      const finalPath = join(this.dir, name);
      renameSync(partial, finalPath);
      const removed = this.prune(at);
      this.lastError = null;
      return { file: name, at: at.toISOString(), bytes: statSync(finalPath).size, removed };
    } catch (error) {
      for (const leftover of [partial, `${partial}-wal`, `${partial}-shm`, `${partial}-journal`]) {
        // Best effort: when the folder itself is unusable (ENOTDIR, a drive gone),
        // there is nothing to clean, and the reason below matters more.
        try {
          rmSync(leftover, { force: true });
        } catch {
          // ignore
        }
      }
      this.lastError = (error as Error).message;
      throw error instanceof BackupError ? error : new BackupError(`backup to the backup folder failed: ${(error as Error).message}`);
    }
  }

  /** Delete this service's own backups older than keepDays; never anything else. */
  private prune(at: Date): string[] {
    const cutoff = at.getTime() - this.keepDays * DAY_MS;
    const removed: string[] = [];
    for (const entry of this.ownBackups()) {
      if (entry.at.getTime() < cutoff) {
        rmSync(join(this.dir, entry.name), { force: true });
        removed.push(entry.name);
      }
    }
    return removed.sort();
  }

  /** Back up if the newest backup is old enough. Never throws: a failure is kept in status(). */
  async runIfDue(): Promise<'done' | 'not-due' | 'failed'> {
    const newest = this.ownBackups()[0];
    if (newest && this.now().getTime() - newest.at.getTime() < this.maxAgeMs) return 'not-due';
    try {
      await this.backupNow();
      return 'done';
    } catch {
      return 'failed';
    }
  }

  /** Check now and then every hour; a PC switched off at night still gets its daily backup. */
  start(onResult: (result: 'done' | 'not-due' | 'failed', status: BackupStatus) => void = () => undefined): void {
    const tick = () => void this.runIfDue().then((result) => onResult(result, this.status()));
    tick();
    this.timer = setInterval(tick, this.checkEveryMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
