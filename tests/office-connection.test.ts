import { describe, expect, it } from 'vitest';
import { createConnection, IDLE_MS } from '../src/ui/static/office/connection.js';
import { parsePercent, percent } from '../src/ui/static/office/rate.js';
import { createRequest } from '../src/ui/static/shared/request.js';
import { moneyLong, parseGhs } from '../src/ui/static/shared/money.js';

/**
 * The office pages' line to the database. The answers have the shape Supabase gives;
 * the throwaway Supabase in CI runs the real thing.
 */
type Answer = { status: number; body?: unknown } | 'lost';
type Ask = { path: string; method: string; headers: Record<string, string>; body: any };

function office({ role = 'admin', active = true, timeoutMs = 20_000, callTakes = 0, answer = (_: Ask): Answer | undefined => undefined } = {}) {
  let time = 1_000_000;
  let tokens = 0;
  const kept = new Map<string, string>();
  const asked: Ask[] = [];
  const session = () => {
    tokens += 1;
    return { status: 200, body: { access_token: `token-${tokens}`, refresh_token: `refresh-${tokens}`, expires_in: 3600, user: { id: 'ama-id' } } };
  };
  const usual = ({ path }: Ask): Answer => {
    if (path.startsWith('/auth/v1/token')) return session();
    if (path.startsWith('/rest/v1/profiles')) return { status: 200, body: [{ full_name: 'Ama', role, is_active: active }] };
    return { status: 200, body: 'done' };
  };
  const connection = createConnection({
    url: 'https://shop.test',
    publicKey: 'public',
    now: () => time,
    timeoutMs,
    storage: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    } as unknown as Storage,
    fetch: (async (address: string, init: RequestInit) => {
      const ask: Ask = {
        path: address.replace('https://shop.test', ''),
        method: init.method!,
        headers: init.headers as Record<string, string>,
        body: init.body ? JSON.parse(init.body as string) : undefined,
      };
      asked.push(ask);
      if (callTakes && ask.path.startsWith('/rest/v1/rpc/')) {
        await new Promise((done, tooLate) => {
          setTimeout(done, callTakes);
          init.signal!.addEventListener('abort', tooLate);
        });
      }
      const given = answer(ask) ?? usual(ask);
      if (given === 'lost') throw new TypeError('fetch failed');
      return new Response(given.body === undefined ? null : JSON.stringify(given.body), { status: given.status });
    }) as typeof fetch,
  });
  return {
    connection, kept, asked,
    wait: (ms: number) => { time += ms; },
    signIn: () => connection.signIn(' ama@shop.test ', 'a password'),
    calls: () => asked.filter(({ path }) => path.startsWith('/rest/v1/rpc/')).map(({ path, headers }) => `${path.slice(13)} ${headers.authorization}`),
  };
}

describe('signing in to the office pages', () => {
  it('lets a manager or an admin in, and keeps no password', async () => {
    for (const role of ['admin', 'manager']) {
      const shop = office({ role });
      expect(await shop.signIn()).toEqual({ id: 'ama-id', name: 'Ama', role });
      expect(shop.connection.person()?.role).toBe(role);
      expect(shop.asked[0]!.body).toEqual({ email: 'ama@shop.test', password: 'a password' });
      expect([...shop.kept.values()].join()).not.toContain('a password');
    }
  });

  it('keeps everyone else out, and signs them out again', async () => {
    for (const who of [{ role: 'cashier' }, { active: false }]) {
      const shop = office(who);
      await expect(shop.signIn()).rejects.toThrow('for managers and admins');
      expect(shop.connection.person()).toBeNull();
      expect(shop.kept.size).toBe(0);
      expect(shop.asked.at(-1)!.path).toBe('/auth/v1/logout?scope=local');
    }
  });

  it('says what is wrong in plain words', async () => {
    const told = (status: number) => office({ answer: () => ({ status, body: { code: 'invalid_credentials' } }) }).signIn();
    await expect(told(400)).rejects.toThrow('This e-mail and password do not match.');
    await expect(told(429)).rejects.toThrow('Too many tries.');
    await expect(office({ answer: () => 'lost' }).signIn()).rejects.toThrow('Check the internet connection');
  });

  it('ends after 15 minutes without use, and only signs out this tab', async () => {
    const shop = office();
    await shop.signIn();
    shop.wait(IDLE_MS - 1000);
    shop.connection.used();
    shop.wait(IDLE_MS - 1000);
    expect(shop.connection.person()?.name).toBe('Ama');
    shop.wait(2000);
    expect(shop.connection.person()).toBeNull();
    shop.connection.used();
    await expect(shop.connection.call('office_hp_list')).rejects.toMatchObject({ signedOut: true, message: expect.stringContaining('15 minutes') });
    expect(shop.calls()).toEqual([]);
    expect(shop.kept.size).toBe(0);
    expect(shop.asked.at(-1)!.path).toBe('/auth/v1/logout?scope=local');
  });
});

describe('calling the database from the office pages', () => {
  it('sends everything in the body, as the person who signed in', async () => {
    const shop = office();
    await shop.signIn();
    expect(await shop.connection.call('office_save_private_details', { p_ghana_card: 'GHA-1' })).toBe('done');
    expect(shop.asked.at(-1)).toMatchObject({
      path: '/rest/v1/rpc/office_save_private_details', method: 'POST',
      headers: { apikey: 'public', authorization: 'Bearer token-1' }, body: { p_ghana_card: 'GHA-1' },
    });
  });

  it('gets one new token for several calls at once, before the old one runs out', async () => {
    const shop = office();
    await shop.signIn();
    shop.wait(10 * 60_000);
    shop.connection.used();
    for (let i = 0; i < 5; i += 1) {
      shop.wait(10 * 60_000 - 5_000);
      shop.connection.used();
    }
    await Promise.all(['a', 'b', 'c'].map((name) => shop.connection.call(name)));
    expect(shop.calls()).toEqual(['a Bearer token-2', 'b Bearer token-2', 'c Bearer token-2']);
    expect(shop.asked.filter(({ path }) => path.includes('refresh_token'))).toHaveLength(1);
  });

  it('tries once more with a new token when the old one is refused, then asks to sign in again', async () => {
    const shop = office({ answer: ({ headers }) => (headers.authorization === 'Bearer token-1' && shop.calls().length ? { status: 401 } : undefined) });
    await shop.signIn();
    expect(await shop.connection.call('a')).toBe('done');
    expect(shop.calls()).toEqual(['a Bearer token-1', 'a Bearer token-2']);

    const gone = office({ answer: ({ path }) => (path.includes('rpc') || path.includes('refresh_token') ? { status: 401 } : undefined) });
    await gone.signIn();
    await expect(gone.connection.call('a')).rejects.toMatchObject({ signedOut: true });
    expect(gone.connection.person()).toBeNull();
  });

  it('a click while the sign-in is being renewed signs nobody out', async () => {
    const shop = office({ answer: ({ path }) => void (path.includes('refresh_token') && shop.connection.used()) });
    await shop.signIn();
    for (let i = 0; i < 6; i += 1) {
      shop.wait(10 * 60_000 - 1_500);
      shop.connection.used();
    }
    shop.wait(6_000);
    for (const name of ['a', 'b']) expect(await shop.connection.call(name)).toBe('done');
    expect(shop.calls()).toEqual(['a Bearer token-2', 'b Bearer token-2']);
  });

  it('hands nothing to a page whose person signed out before the answer came', async () => {
    const shop = office({ answer: ({ path }) => void (path.includes('rpc') && shop.connection.signOut()) });
    await shop.signIn();
    await expect(shop.connection.call('admin_create_shop_key')).rejects.toMatchObject({ signedOut: true });
  });

  it('shows what our own functions say, and never the database’s inner messages', async () => {
    const told = async (status: number, body: unknown) => {
      const shop = office({ answer: ({ path }) => (path.includes('rpc') ? { status, body } : undefined) });
      await shop.signIn();
      return shop.connection.call('a').then(() => 'saved', (error: Error) => error.message);
    };
    expect(await told(400, { code: 'P0001', message: 'only GHS 25.00 is still owed' })).toBe('Only GHS 25.00 is still owed.');
    expect(await told(403, { code: '42501', message: 'only an admin may do this' })).toBe('Only an admin may do this.');
    expect(await told(403, { code: '42501', message: 'permission denied for table x' })).toBe('Your account may not do this.');
    expect(await told(409, { code: '23503', message: 'insert on table "x" violates foreign key constraint "y"' })).toBe('The shop\'s database could not do this (23503).');
    expect(await told(404, { code: 'PGRST202', message: 'Could not find the function' })).toBe('The shop\'s database could not do this (PGRST202).');
  });

  it('saves a row by its own ID, so the same row again adds nothing', async () => {
    const shop = office({ answer: ({ path }) => (path.startsWith('/rest/v1/customers') ? 'lost' : undefined) });
    await shop.signIn();
    await expect(shop.connection.save('customers', { customer_id: 'c-1', full_name: 'Esi' })).rejects.toMatchObject({ unsure: true });
    expect(shop.asked.at(-1)).toMatchObject({
      path: '/rest/v1/customers', method: 'POST', headers: { prefer: 'resolution=merge-duplicates,return=minimal' }, body: { customer_id: 'c-1', full_name: 'Esi' },
    });
  });

  it('waits longer for the answer to something big, on a slow line', async () => {
    const shop = office({ timeoutMs: 40, callTakes: 150 });
    await shop.signIn();
    await expect(shop.connection.call('office_hp_list')).rejects.toMatchObject({ unsure: true });
    expect(await shop.connection.call('office_open_form_photo', {}, { waitMs: 10_000 })).toBe('done');
  });

  it('reads long lists to the end', async () => {
    const shop = office({
      answer: ({ path }) => {
        if (!path.startsWith('/rest/v1/customers')) return undefined;
        const from = Number(new URL(path, 'https://shop.test').searchParams.get('offset'));
        return { status: 200, body: Array.from({ length: Math.min(1000, 2300 - from) }, (_, i) => ({ id: from + i })) };
      },
    });
    await shop.signIn();
    const rows = await shop.connection.read('customers', { order: 'full_name,customer_id' });
    expect(rows).toHaveLength(2300);
    expect(new Set(rows.map((row: { id: number }) => row.id)).size).toBe(2300);
  });
});

describe('a button that saves', () => {
  it('saves once when it is pressed twice', async () => {
    const ids: string[] = [];
    let finish = (_: string) => {};
    const request = createRequest((id: string) => { ids.push(id); return new Promise<string>((done) => { finish = done; }); });
    const [first, second] = [request.run({ amount: 1 }), request.run({ amount: 1 })];
    finish('saved');
    expect(await Promise.all([first, second])).toEqual(['saved', 'saved']);
    expect(ids).toHaveLength(1);
  });

  it('sends the same again after a lost answer, whatever the form says by then', async () => {
    const sent: unknown[] = [];
    const request = createRequest(async (id: string, details: { amount: number }) => {
      sent.push([id, details]);
      if (sent.length === 1) throw Object.assign(new Error('no answer'), { unsure: true });
      return 'saved';
    });
    await expect(request.run({ amount: 1 })).rejects.toThrow('no answer');
    expect(request.unsure).toBe(true);
    expect(await request.run({ amount: 999 })).toBe('saved');
    expect(request.unsure).toBe(false);
    expect(sent[1]).toEqual(sent[0]);
  });

  it('asks the same again until the database itself has answered it', async () => {
    const answers: Answer[] = [
      'lost', { status: 429, body: { message: 'Too many requests' } }, { status: 401 },
      { status: 405, body: { code: '25006', message: 'cannot execute INSERT in a read-only transaction' } },
      { status: 403, body: { code: '42501', message: 'only an admin may do this' } },
      { status: 400, body: { code: 'P0001', message: 'only GHS 25.00 is still owed' } },
    ];
    const shop = office({ answer: ({ path }) => (path.includes('rpc') ? answers.shift() : path.includes('refresh_token') ? 'lost' : undefined) });
    await shop.signIn();
    const request = createRequest((id: string, details: object) => shop.connection.call('admin_record_hp_payment', { p_request_id: id, ...details }));
    const sent = () => shop.asked.filter(({ path }) => path.includes('rpc')).map(({ body }) => body);
    while (answers.length > 1) {
      await expect(request.run({ p_amount: answers.length })).rejects.toThrow();
      expect(request.unsure).toBe(true);
    }
    await expect(request.run({ p_amount: 0 })).rejects.toThrow('Only GHS 25.00 is still owed.');
    expect(request.unsure).toBe(false);
    expect(sent()).toEqual(Array(6).fill(sent()[0]));

    await request.run({ p_amount: 0 });
    expect(sent().at(-1).p_request_id).not.toBe(sent()[0].p_request_id);
  });

  it('starts a new request after an answer, a refusal included', async () => {
    const ids: string[] = [];
    const request = createRequest(async (id: string) => { ids.push(id); if (ids.length === 1) throw new Error('refused'); });
    await expect(request.run({})).rejects.toThrow('refused');
    expect(request.unsure).toBe(false);
    await request.run({});
    await request.run({});
    expect(new Set(ids).size).toBe(3);
  });
});

describe('money on the office pages', () => {
  it('takes a rate in percent and keeps it as whole basis points', () => {
    expect(['2.5', '2.50 %', '0', '0.07', '100', '12.3'].map(parsePercent)).toEqual([250, 250, 0, 7, 10_000, 1_230]);
    expect(['', '-1', '100.01', '2,5', '2.555', 'five'].map(parsePercent)).toEqual(Array(6).fill(null));
    expect([250, 7, 10_000, 0].map(percent)).toEqual(['2.5%', '0.07%', '100%', '0%']);
  });

  it('takes commas between thousands and nothing else', () => {
    expect(['3,000.00', '3000', '12.5', '1,234,567.89'].map(parseGhs)).toEqual([300_000, 300_000, 1_250, 123_456_789]);
    expect(['1,50', '1,0000', '.5', '1.234', '-5', '', 'five', '99999999999999999'].map(parseGhs)).toEqual(Array(8).fill(null));
    expect([390_000, 123_456_789, 5, -100_000, 99_999].map(moneyLong)).toEqual(['GHS 3,900.00', 'GHS 1,234,567.89', 'GHS 0.05', '-GHS 1,000.00', 'GHS 999.99']);
  });
});
