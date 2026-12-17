import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { loadTillConfig } from '../src/config/till-config.ts';

/** A Windows service starts in another folder: paths in till.config.json are relative to the file. */
describe('till.config.json paths', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-config-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('resolves a relative db and backupDir against the config file, not the current folder', () => {
    writeFileSync(join(dir, 'till.config.json'), JSON.stringify({ db: 'data/till.sqlite', backupDir: 'backups' }));
    const config = loadTillConfig({ TILL_CONFIG: join(dir, 'till.config.json') }, tmpdir());
    expect(config.db).toBe(join(dir, 'data', 'till.sqlite'));
    expect(config.backupDir).toBe(join(dir, 'backups'));
  });
});
