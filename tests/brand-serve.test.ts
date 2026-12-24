import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startTillUi, type TillUiHandle } from '../src/ui/server.ts';
import { seedStore } from './helpers.ts';

/**
 * The till serves the active brand pack only, and only its own logo files. The
 * requests here are raw HTTP, because a browser tidies "..", "%2e%2e" and
 * backslashes in a path before sending it, which would hide the check.
 */
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const COLOURS = { primary: '#0f766e', 'primary-dark': '#134e4a', 'primary-light': '#ccfbf1', background: '#ffffff', text: '#111111' };

let root: string;
let till: TillUiHandle;

function get(path: string): Promise<{ status: number; type: string; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: till.port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, type: String(res.headers['content-type'] ?? ''), body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'brands-serve-'));
  for (const [id, name, logos] of [
    ['default', 'Business Store Till', {}],
    ['kofi', 'Kofi Hardware', { full: 'logo-full.png', mark: 'logo-mark.png' }],
    ['other', 'Other Shop', { full: 'logo-full.png' }],
  ] as const) {
    mkdirSync(join(root, id));
    writeFileSync(join(root, id, 'brand.json'), JSON.stringify({ businessName: name, shortName: name.slice(0, 10), colours: COLOURS, logos }));
    writeFileSync(join(root, id, 'logo-full.png'), PNG);
    writeFileSync(join(root, id, 'logo-mark.png'), PNG);
    writeFileSync(join(root, id, 'notes.png'), PNG);
  }
  const store = seedStore();
  till = await startTillUi(store.db, { port: 0, deviceId: store.deviceId, brand: 'kofi', brandsDir: root });
});
afterAll(async () => {
  await till.close();
  rmSync(root, { recursive: true, force: true });
});

describe('serving the active brand pack', () => {
  it('gives the page the active pack, with logo addresses the till serves', async () => {
    const res = await get('/brand/brand.json');
    expect(res.status).toBe(200);
    expect(res.type).toMatch(/application\/json/);
    const body = JSON.parse(res.body.toString());
    expect(body).toMatchObject({ brand: 'kofi', businessName: 'Kofi Hardware', logoFull: '/brand-pack/logo-full.png', logoMark: '/brand-pack/logo-mark.png' });
  });

  it('gives the page the pack\'s colours as CSS variables', async () => {
    const res = await get('/brand/tokens.css');
    expect(res.status).toBe(200);
    expect(res.type).toMatch(/text\/css/);
    expect(res.body.toString()).toContain('--brand: #0f766e;');
  });

  it('serves the active pack\'s logos as images', async () => {
    const res = await get('/brand-pack/logo-full.png');
    expect(res.status).toBe(200);
    expect(res.type).toBe('image/png');
    expect(res.body.equals(PNG)).toBe(true);
  });

  it('refuses any other file, another pack, and any path with .., / or \\ in it', async () => {
    for (const path of [
      '/brand-pack/notes.png',
      '/brand-pack/brand.json',
      '/brand-pack/../server.ts',
      '/brand-pack/..%2F..%2Fserver.ts',
      '/brand-pack/%2e%2e/other/logo-full.png',
      '/brand-pack/..\\other\\logo-full.png',
      '/brand-pack/..%5cother%5clogo-full.png',
      '/brand-pack/sub/logo-full.png',
      '/brand-pack/logo.svg',
      '/brand-pack/%E0%A4%A',
      '/brands/other/brand.json',
      '/brands/other/logo-full.png',
      '/brands/kofi/brand.json',
    ]) {
      const res = await get(path);
      expect(res.status, path).toBeGreaterThanOrEqual(400);
      expect(res.body.equals(PNG), path).toBe(false);
    }
  });
});

/**
 * The real packs folder (src/ui/static/brands/) sits inside the till's static
 * files, so no tidied-up path may reach another pack through the ordinary file
 * handler: "..", ".", backslashes and upper case all resolve to the same folder.
 * So does "::$INDEX_ALLOCATION" on Windows, where the till runs.
 */
describe('the ordinary file handler never serves a brand pack', () => {
  let real: TillUiHandle;
  beforeAll(async () => {
    const store = seedStore();
    real = await startTillUi(store.db, { port: 0, deviceId: store.deviceId, brand: 'stan-prestige-plus' });
  });
  afterAll(async () => real.close());

  it('refuses every spelling of a path into brands/', async () => {
    const sample = JSON.parse((await import('node:fs')).readFileSync('src/ui/static/brands/sample-co/brand.json', 'utf8'));
    for (const path of [
      '/brands/sample-co/brand.json',
      '/BRANDS/sample-co/brand.json',
      '/brand/../brands/sample-co/brand.json',
      '/./brands/sample-co/brand.json',
      '/x/../Brands/sample-co/brand.json',
      '/brand\\..\\brands\\sample-co\\brand.json',
      '/brand/%2e%2e/brands/sample-co/brand.json',
      '/brands/sample-co/logo-full.png',
      '/brands::$INDEX_ALLOCATION/sample-co/brand.json',
      '/brand/../brands:$I30:$INDEX_ALLOCATION/sample-co/brand.json',
    ]) {
      const res: { status: number; body: string } = await new Promise((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port: real.port, path, method: 'GET' }, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode ?? 0, body }));
        });
        req.on('error', reject);
        req.end();
      });
      expect(res.status, path).toBeGreaterThanOrEqual(400);
      expect(res.body.includes(sample.businessName), path).toBe(false);
    }
  });
});
