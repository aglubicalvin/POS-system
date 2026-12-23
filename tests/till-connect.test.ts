import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadTillConfig } from '../src/config/till-config.ts';
import { FakeSupabase, PUBLIC_KEY } from './helpers/fake-supabase.ts';

/** `npm run till:connect`: three answers, tried first and saved only when they work. */
const CONNECT = fileURLToPath(new URL('../scripts/till-connect.ts', import.meta.url));
const SHOP_KEY = `shop_${'5a'.repeat(32)}`;
const TILL = { shopName: 'Test Shop', db: 'data/till.sqlite', host: '0.0.0.0', port: 8790, brand: 'something a later version knows' };

let supabase: FakeSupabase;
let dir: string;
let path: string;

beforeEach(async () => {
  supabase = new FakeSupabase();
  supabase.shopKey = SHOP_KEY;
  await supabase.start();
  dir = mkdtempSync(join(tmpdir(), 'till-connect-'));
  path = join(dir, 'till.config.json');
  writeFileSync(path, JSON.stringify(TILL));
});

afterEach(async () => {
  await supabase.stop();
  rmSync(dir, { recursive: true, force: true });
});

async function connect(url: string, publicKey: string, shopKey: string): Promise<{ status: number | null; output: string }> {
  const child = spawn(process.execPath, [CONNECT], { cwd: dir, env: { ...process.env, TILL_CONFIG: path } });
  let output = '';
  child.stdout.on('data', (part) => (output += part));
  child.stderr.on('data', (part) => (output += part));
  child.stdin.end(`${url}\n${publicKey}\n${shopKey}\n`);
  const status = await new Promise<number | null>((done) => child.on('close', done));
  expect(output).not.toContain(shopKey || 'no key');
  return { status, output };
}

const saved = () => JSON.parse(readFileSync(path, 'utf8'));

describe('npm run till:connect', () => {
  it('tries the answers, then saves them next to the settings that are there', async () => {
    const { status, output } = await connect(`${supabase.url}/`, PUBLIC_KEY, SHOP_KEY);
    expect(output).toContain(`Connected to ${supabase.url}`);
    expect(output).toContain('restart the till server');
    expect(status).toBe(0);
    const sync = { url: supabase.url, publicKey: PUBLIC_KEY, shopKey: SHOP_KEY };
    expect(saved()).toEqual({ ...TILL, sync });
    expect(loadTillConfig({ TILL_CONFIG: path }).sync).toEqual(sync);
  });

  it('saves nothing when Supabase refuses them, and says why', async () => {
    const { status, output } = await connect(supabase.url, PUBLIC_KEY, `shop_${'00'.repeat(32)}`);
    expect(status).toBe(1);
    expect(output).toContain('this shop is not connected: an admin can make a new key in the office pages');
    expect(output).toContain('Nothing was changed.');
    expect(saved()).toEqual(TILL);
  });

  it('saves nothing without internet', async () => {
    await supabase.stop();
    const { status, output } = await connect(supabase.url, PUBLIC_KEY, SHOP_KEY);
    expect([status, output]).toEqual([1, expect.stringContaining('no internet')]);
    expect(saved()).toEqual(TILL);
  });

  it('never sends a key that opens the whole database', async () => {
    const { status, output } = await connect(supabase.url, 'sb_secret_something', SHOP_KEY);
    expect([status, output]).toEqual([1, expect.stringContaining('opens the whole database')]);
    expect(supabase.bodies).toEqual([]);
    expect(saved()).toEqual(TILL);
  });

  it('needs all three answers, and a till that is set up', async () => {
    expect((await connect(supabase.url, PUBLIC_KEY, '')).output).toContain('All three are needed.');
    rmSync(path);
    expect((await connect(supabase.url, PUBLIC_KEY, SHOP_KEY)).output).toContain('npm run till:setup');
    expect(existsSync(path)).toBe(false);
    expect(supabase.bodies).toEqual([]);
  });
});
