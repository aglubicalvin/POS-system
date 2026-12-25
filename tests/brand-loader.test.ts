import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_BRAND_ID, loadBrand } from '../src/brand/loader.ts';

/**
 * The till picks one brand pack at start-up. A missing or broken pack, a missing
 * or unsafe logo, or a low-contrast colour must never stop the till: it logs
 * what is wrong and carries on with the neutral pack (or without the logo).
 */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const COLOURS = { primary: '#0f766e', 'primary-dark': '#134e4a', 'primary-light': '#ccfbf1', background: '#ffffff', text: '#111111' };
const NEUTRAL = { primary: '#404040', 'primary-dark': '#262626', 'primary-light': '#ededed', background: '#ffffff', text: '#171717' };

let root: string;
let logged: string[];
const log = { warn: (m: string) => logged.push(`warn ${m}`), error: (m: string) => logged.push(`error ${m}`) };

function pack(id: string, json: unknown, files: Record<string, Buffer | string> = {}) {
  mkdirSync(join(root, id), { recursive: true });
  writeFileSync(join(root, id, 'brand.json'), typeof json === 'string' ? json : JSON.stringify(json));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, id, name), body);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'brands-'));
  logged = [];
  pack('default', { businessName: 'Business Store Till', shortName: 'Till', colours: NEUTRAL });
  pack('kofi', { businessName: 'Kofi Hardware', shortName: 'Kofi', colours: COLOURS, logos: { full: 'logo-full.png', mark: 'logo-mark.png' } }, { 'logo-full.png': PNG, 'logo-mark.png': PNG });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('loadBrand', () => {
  it('loads the chosen pack with its logos', () => {
    const brand = loadBrand({ packsDir: root, id: 'kofi', log });
    expect(brand).toMatchObject({ id: 'kofi', fellBack: false, problems: [] });
    expect(brand.pack.businessName).toBe('Kofi Hardware');
    expect(brand.logos.full).toBe(join(root, 'kofi', 'logo-full.png'));
    expect(brand.logos.mark).toBe(join(root, 'kofi', 'logo-mark.png'));
    expect(logged).toEqual([]);
  });

  it('uses the neutral pack when no brand is set', () => {
    const brand = loadBrand({ packsDir: root, id: undefined, log });
    expect(DEFAULT_BRAND_ID).toBe('default');
    expect(brand).toMatchObject({ id: 'default', fellBack: false });
    expect(brand.pack.businessName).toBe('Business Store Till');
  });

  it('falls back to the neutral pack, and logs why, when the pack is missing, broken or its name unsafe', () => {
    pack('broken', '{ "businessName": ');
    pack('invalid', { businessName: '', shortName: 'x', colours: COLOURS });
    for (const id of ['nowhere', 'broken', 'invalid', '../kofi', 'kofi/..', 'a\\b', '']) {
      logged = [];
      const brand = loadBrand({ packsDir: root, id, log });
      expect(brand.id, id).toBe('default');
      expect(brand.fellBack, id).toBe(id !== '');
      if (id !== '') expect(logged.some((line) => line.startsWith('error')), id).toBe(true);
    }
  });

  it('keeps the pack but drops a logo that is missing, too big, or not really an image', () => {
    pack('missing', { businessName: 'M', shortName: 'M', colours: COLOURS, logos: { full: 'logo-full.png' } });
    pack('big', { businessName: 'B', shortName: 'B', colours: COLOURS, logos: { full: 'logo-full.png' } }, { 'logo-full.png': Buffer.concat([PNG, Buffer.alloc(2 * 1024 * 1024)]) });
    pack('fake', { businessName: 'F', shortName: 'F', colours: COLOURS, logos: { full: 'logo-full.png' } }, { 'logo-full.png': '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' });
    pack('svg', { businessName: 'S', shortName: 'S', colours: COLOURS, logos: { full: 'logo.svg' } }, { 'logo.svg': '<svg/>' });
    for (const id of ['missing', 'big', 'fake', 'svg']) {
      logged = [];
      const brand = loadBrand({ packsDir: root, id, log });
      expect(brand.id, id).toBe(id);
      expect(brand.logos.full, id).toBeNull();
      expect(brand.problems.length, id).toBeGreaterThan(0);
      expect(logged.length, id).toBeGreaterThan(0);
    }
  });

  it('swaps a low-contrast colour for a safe shade and warns', () => {
    pack('pale', { businessName: 'P', shortName: 'P', colours: { ...COLOURS, primary: '#ffe066' } });
    const brand = loadBrand({ packsDir: root, id: 'pale', log });
    expect(brand.colours.primary).not.toBe('#ffe066');
    expect(logged.some((line) => line.startsWith('warn') && line.includes('primary'))).toBe(true);
  });

  it('still starts with built-in neutral values when even the neutral pack is broken', () => {
    writeFileSync(join(root, 'default', 'brand.json'), 'not json');
    const brand = loadBrand({ packsDir: root, id: 'nowhere', log });
    expect(brand.id).toBe('default');
    expect(brand.pack.businessName).toBe('Business Store Till');
    expect(brand.logos).toEqual({ full: null, mark: null });
  });
});
