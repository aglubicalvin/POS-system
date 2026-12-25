import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/db.ts';
import { startTillUi, type TillUiHandle } from '../src/ui/server.ts';
import { canCall, sqlFunctions } from './helpers/sql-functions.ts';

let till: TillUiHandle | undefined;
afterEach(async () => {
  till?.server.closeAllConnections();
  await till?.close();
});

async function get(path: string, office?: { url: string; publicKey: string }): Promise<Response> {
  // Not the server PC and not paired: the office pages ask nothing of a till.
  till = await startTillUi(openDb(':memory:'), { loopbackAddresses: [], office });
  return fetch(`http://127.0.0.1:${till.port}${path}`, { redirect: 'manual' });
}

const DATABASE = { url: 'https://shop.supabase.test/', publicKey: 'sb_publishable_1' };

describe('the office pages on the till server', () => {
  it('lets the page run only this server\'s scripts and talk only to the shop\'s database', async () => {
    const page = await get('/office', DATABASE);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toBe(
      "default-src 'self'; connect-src 'self' https://shop.supabase.test; img-src 'self' data: blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    );
    expect(page.headers.get('cache-control')).toBe('no-store');
    // The policy would stop anything written into the page itself.
    expect(await page.text()).not.toMatch(/<script(?![^>]*\ssrc=)|<style|\sstyle=|\son\w+=/i);
  });

  it('has one address, so the page never opens without its policy', async () => {
    for (const path of ['/office/', '/office/index.html']) {
      const answer = await get(path, DATABASE);
      expect([answer.status, answer.headers.get('location')]).toEqual([308, '/office']);
      till!.server.closeAllConnections();
      await till!.close();
    }
    // Other ways to write the same file. Windows takes capitals for the same name.
    for (const path of ['/office//index.html', '/office/Index.html', '/office/index.html::$DATA', '/office/INDEX~1.HTM']) {
      expect((await get(path, DATABASE)).status, path).toBe(404);
      till!.server.closeAllConnections();
      await till!.close();
    }
  });

  it('gives a browser the address and the public key, and nothing else of the settings', async () => {
    const answer = await get('/office/connection.json', { ...DATABASE, shopKey: 'shop_secret' } as typeof DATABASE);
    expect(await answer.json()).toEqual(DATABASE);
  });

  it('says how to connect a till that has no database yet', async () => {
    const answer = await get('/office/connection.json');
    expect(answer.status).toBe(404);
    expect(((await answer.json()) as { error: string }).error).toContain('npm run till:connect');
  });
});

describe('the check of calls against the migrations', () => {
  it('knows which arguments a function takes, and which may be left out', () => {
    const functions = sqlFunctions();
    expect(canCall(functions, 'hp_refresh_status', {})).toBe(true);
    expect(canCall(functions, 'admin_set_hp_rate', { p_monthly_rate_bp: 250 })).toBe(true);
    expect(canCall(functions, 'admin_set_hp_rate', {})).toBe(false);
    expect(canCall(functions, 'admin_set_hp_rate', { p_rate: 250 })).toBe(false);
    expect(canCall(functions, 'no_such_function', {})).toBe(false);
  });
});
