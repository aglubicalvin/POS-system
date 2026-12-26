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

describe('till.config.json connection to Supabase', () => {
  const good = { url: 'https://abcdefghijklmnopqrst.supabase.co', publicKey: 'sb_publishable_x', shopKey: `shop_${'0'.repeat(64)}` };
  const load = (sync: unknown, env: Record<string, string> = {}) => {
    const file = join(mkdtempSync(join(tmpdir(), 'till-sync-config-')), 'till.config.json');
    writeFileSync(file, JSON.stringify({ db: 'till.sqlite', sync }));
    return loadTillConfig({ TILL_CONFIG: file, ...env }).sync;
  };
  const token = (role: string) => `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(JSON.stringify({ role })).toString('base64url')}.x`;

  it('reads all three; without a shop key the office pages still know the project', () => {
    expect(load(good)).toEqual(good);
    expect(load({ ...good, url: `${good.url}/` })).toEqual(good);
    expect(load(undefined)).toBeUndefined();
    expect(load({ ...good, shopKey: '' }, { TILL_SYNC_SHOP_KEY: good.shopKey })).toEqual(good);
    expect(() => load({ url: good.url })).toThrow('sync.publicKey');
    // Enough for the office pages, where an admin then makes the shop key.
    expect(load({ url: good.url, publicKey: good.publicKey })).toEqual({ url: good.url, publicKey: good.publicKey });
  });

  it('refuses a service key, which would open the whole database', () => {
    for (const key of ['sb_secret_abc', token('service_role')]) {
      expect(() => load({ ...good, publicKey: key })).toThrow('opens the whole database');
    }
    expect(load({ ...good, publicKey: token('anon') })?.publicKey).toBe(token('anon'));
  });

  it('refuses an address without https and a key that was not copied whole, and never repeats a key', () => {
    expect(() => load({ ...good, url: 'http://abc.supabase.co' })).toThrow('https://');
    expect(() => load({ ...good, url: `${good.url}/rest/v1` })).toThrow('address of the Supabase project alone');
    let message = '';
    try {
      load({ ...good, shopKey: 'shop_0123' });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('not complete');
    expect(message).not.toContain('0123');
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
