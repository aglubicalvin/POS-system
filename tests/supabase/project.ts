import pg from 'pg';
import { newUuid } from '../../src/domain/ids.ts';

/**
 * The throwaway Supabase that `.github/workflows/supabase.yml` starts: Supabase's own sign-in,
 * API and Postgres, with keys that exist for that one run. These tests write whatever they
 * like, so they refuse any project that isn't on this computer.
 */
function need(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing: start a throwaway Supabase first, as .github/workflows/supabase.yml does`);
  return value;
}
export const url = need('API_URL');
export const publicKey = need('PUBLISHABLE_KEY');
const ownerKey = need('SERVICE_ROLE_KEY');
for (const address of [url, need('DB_URL')]) {
  if (!['127.0.0.1', 'localhost'].includes(new URL(address).hostname)) throw new Error('these tests only run against a Supabase on this computer');
}

const pool = new pg.Pool({ connectionString: need('DB_URL'), max: 2, allowExitOnIdle: true });

/** Asks the database directly, as its owner. */
export async function owner(sql: string, ...values: unknown[]): Promise<Array<Record<string, unknown>>> {
  const answer = await pool.query(sql, values.length > 0 ? values : undefined);
  return [answer].flat().at(-1)!.rows as Array<Record<string, unknown>>;
}

/** The same, each row as a list of texts. As objects, columns that share a name (`sum`) would replace each other. */
export async function table(sql: string): Promise<string[][]> {
  const { rows } = await pool.query<unknown[]>({ text: sql, rowMode: 'array' });
  return rows.map((row) => row.map(String));
}

export interface Person {
  id: string;
  name: string;
  email: string;
  password: string;
}

async function auth(path: string, key: string, body: object): Promise<Record<string, unknown>> {
  const answer = await fetch(`${url}/auth/v1/${path}`, {
    method: 'POST', headers: { apikey: key, authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  if (!answer.ok) throw new Error(`${path}: ${answer.status} ${await answer.text()}`);
  return await answer.json() as Record<string, unknown>;
}

/** Somebody with a real account and a row in `profiles`, as SETUP.md says to add them. */
export async function person(name: string, role: 'admin' | 'manager' | 'cashier'): Promise<Person> {
  const email = `${name.toLowerCase().replace(/\W+/g, '.')}@example.com`;
  const password = newUuid();
  const { id } = await auth('admin/users', ownerKey, { email, password, email_confirm: true }) as { id: string };
  await owner('insert into public.profiles (id, full_name, role) values ($1, $2, $3)', id, name, role);
  return { id, name, email, password };
}

const tokens = new Map<string, string>();

/** Calls the API as that person, or with the public key alone. Everybody signs in once: Supabase limits how often. */
export async function api(
  who: Person | null, path: string, body?: object, method = body ? 'POST' : 'GET',
): Promise<{ status: number; body: unknown }> {
  if (who && !tokens.has(who.id)) {
    const { access_token: token } = await auth('token?grant_type=password', publicKey, { email: who.email, password: who.password });
    tokens.set(who.id, String(token));
  }
  const token = who && tokens.get(who.id);
  const answer = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: { apikey: publicKey, ...(token ? { authorization: `Bearer ${token}` } : {}), 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await answer.text();
  return { status: answer.status, body: text ? JSON.parse(text) : null };
}
