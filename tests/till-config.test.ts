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

describe('till.config.json receipt printers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-config-printers-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const load = (printers: unknown) => {
    writeFileSync(join(dir, 'till.config.json'), JSON.stringify({ printers }));
    return loadTillConfig({ TILL_CONFIG: join(dir, 'till.config.json') }, dir);
  };

  it('reads a network printer and a Windows printer per till; port 9100 by default', () => {
    const config = load({ 'TILL-1': { type: 'network', host: '192.168.1.50' }, 'TILL-2': { type: 'windows', name: 'POS-80' } });
    expect(config.printers).toEqual({
      'TILL-1': { type: 'network', host: '192.168.1.50', port: 9100 },
      'TILL-2': { type: 'windows', name: 'POS-80' },
    });
  });

  it('no printers is fine (receipts on screen only)', () => {
    expect(load(undefined).printers).toEqual({});
  });

  it('refuses a printer it cannot use, naming the till', () => {
    expect(() => load({ 'TILL-1': { type: 'usb', path: 'COM3' } })).toThrow(/printers\["TILL-1"\].*"network".*"windows"/);
    expect(() => load({ 'TILL-1': { type: 'network', host: '' } })).toThrow(/printers\["TILL-1"\]\.host/);
    expect(() => load({ 'TILL-1': { type: 'network', host: '10.0.0.9', port: 99999 } })).toThrow(/printers\["TILL-1"\]\.port/);
    expect(() => load({ 'TILL-1': { type: 'windows' } })).toThrow(/printers\["TILL-1"\]\.name/);
    expect(() => load(['TILL-1'])).toThrow(/printers must be an object/);
  });
});

/** The brand pack a till shows: one setting, read at start-up (a restart switches it). */
describe('till.config.json brand', () => {
  const dir = mkdtempSync(join(tmpdir(), 'till-config-brand-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const load = (file: Record<string, unknown>, env: Record<string, string> = {}) => {
    writeFileSync(join(dir, 'till.config.json'), JSON.stringify(file));
    return loadTillConfig({ TILL_CONFIG: join(dir, 'till.config.json'), ...env }, dir);
  };

  it('reads "brand" from the file, and TILL_BRAND over it', () => {
    expect(load({ brand: 'kofi-hardware' }).brand).toBe('kofi-hardware');
    expect(load({ brand: 'kofi-hardware' }, { TILL_BRAND: 'other-shop' }).brand).toBe('other-shop');
  });

  it('leaves brand unset when neither says (the till then shows the neutral pack)', () => {
    expect(load({}).brand).toBeUndefined();
    expect(load({ brand: '' }, { TILL_BRAND: '  ' }).brand).toBeUndefined();
  });
});
