/**
 * The office pages' line to the shop's database (Supabase): signing in with the same
 * e-mail and password as the phone app, and calling the functions that check who asks.
 *
 * The sign-in belongs to this browser tab and ends after 15 minutes without use.
 * Nothing here decides what a person may do: the database does.
 */

export const IDLE_MS = 15 * 60_000;
const SAVED = 'office-sign-in';
const NO_ANSWER = "No answer from the shop's database. Check the internet connection and try again.";

/**
 * Something to tell the person. `signedOut`: they have to sign in again. `unsure`: the
 * answer got lost, so it isn't known whether this was saved. `answered`: the database looked
 * at it and refused it.
 */
export class OfficeError extends Error {
  constructor(message, { signedOut = false, unsure = false, answered = false } = {}) {
    super(message);
    this.name = 'OfficeError';
    this.signedOut = signedOut;
    this.unsure = unsure;
    this.answered = answered;
  }
}

/** The database functions explain a refusal in plain words. PostgreSQL's own messages are not for the page. */
function explain(status, body) {
  const code = String(body?.code ?? '');
  const said = String(body?.message ?? '').trim();
  const ours = ['P0001', '42501', '23503'].includes(code) && said && !/^permission denied|violates|row-level security/i.test(said);
  if (ours) return `${said[0].toUpperCase()}${said.slice(1)}${/[.!?]$/.test(said) ? '' : '.'}`;
  if (code === '42501' || status === 403) return 'Your account may not do this.';
  return `The shop's database could not do this (${code || status}).`;
}

/**
 * @param {{ url: string, publicKey: string, fetch?: typeof fetch, storage?: Storage, now?: () => number, timeoutMs?: number }} options
 */
export function createConnection({
  url, publicKey, fetch: ask = (...request) => fetch(...request), storage = globalThis.sessionStorage, now = Date.now, timeoutMs = 20_000,
}) {
  let saved = null;
  let refreshing = null;
  try {
    saved = JSON.parse(storage.getItem(SAVED) ?? 'null');
  } catch {
    // Something else wrote there: sign in again.
  }

  function keep(next) {
    saved = next;
    if (next) storage.setItem(SAVED, JSON.stringify(next));
    else storage.removeItem(SAVED);
  }

  async function send(path, { method = 'POST', token, body, prefer, waitMs = timeoutMs } = {}) {
    try {
      const response = await ask(`${url}${path}`, {
        method,
        cache: 'no-store',
        credentials: 'omit',
        headers: {
          apikey: publicKey,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(prefer ? { prefer } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(waitMs),
      });
      const text = await response.text();
      if (response.status < 500) return { status: response.status, body: text ? JSON.parse(text) : null };
    } catch {
      // No connection, too slow, or a page that isn't the database's: the same as no answer.
    }
    throw new OfficeError(NO_ANSWER, { unsure: true });
  }

  const signedIn = (session) => ({
    token: session.access_token,
    refreshToken: session.refresh_token,
    // Counted on this PC's clock, which may differ from Supabase's.
    until: now() + session.expires_in * 1000,
  });

  /** An answer is only for the person who asked: they may have signed out since, and somebody else in. */
  function sameAs(who) {
    if (saved?.person !== who) throw new OfficeError('You are signed out.', { signedOut: true });
  }

  /** One new token at a time: Supabase takes each refresh token once. */
  function refresh() {
    refreshing ??= (async () => {
      const mine = saved;
      let answer;
      try {
        answer = await send('/auth/v1/token?grant_type=refresh_token', { body: { refresh_token: mine.refreshToken } });
      } catch (error) {
        throw new OfficeError(error.message); // nothing of the request itself was sent
      }
      sameAs(mine.person);
      if (answer.status !== 200) {
        keep(null);
        throw new OfficeError('Please sign in again.', { signedOut: true });
      }
      keep({ ...saved, ...signedIn(answer.body) }); // a click may have started the 15 minutes again
    })().finally(() => {
      refreshing = null;
    });
    return refreshing;
  }

  async function authorised(path, options) {
    if (idle()) {
      await signOut();
      throw new OfficeError('You were signed out after 15 minutes without use.', { signedOut: true });
    }
    if (!saved) throw new OfficeError('Please sign in.', { signedOut: true });
    const who = saved.person;
    async function sendAsThem() {
      const answer = await send(path, { ...options, token: saved.token });
      sameAs(who);
      return answer;
    }
    if (saved.until - now() < 60_000) await refresh();
    let answer = await sendAsThem();
    if (answer.status === 401) {
      await refresh();
      answer = await sendAsThem();
    }
    if (answer.status === 401) {
      keep(null);
      throw new OfficeError('Please sign in again.', { signedOut: true });
    }
    if (answer.status >= 400) {
      // Our functions' own refusals, and details that can't be stored. Others may come before the function was asked.
      throw new OfficeError(explain(answer.status, answer.body), { answered: /^(P0001|2[23]\w{3})$/.test(answer.body?.code) });
    }
    return answer.body;
  }

  const idle = () => saved !== null && now() - saved.usedAt > IDLE_MS;

  async function signOut() {
    const token = saved?.token;
    keep(null);
    // Only this tab's sign-in: the phone app stays signed in. Without internet the token runs out by itself.
    if (token) await send('/auth/v1/logout?scope=local', { token }).catch(() => undefined);
  }

  return {
    /** `{ id, name, role }` of who is signed in here, or null. */
    person: () => (saved && !idle() ? saved.person : null),

    /** True once when the time without use is over. */
    idle,

    /** Call this on a click or a key: it starts the 15 minutes again. */
    used() {
      if (saved && !idle() && now() - saved.usedAt > 5_000) keep({ ...saved, usedAt: now() });
    },

    async signIn(email, password) {
      const answer = await send('/auth/v1/token?grant_type=password', { body: { email: email.trim(), password } });
      if (answer.status === 429) throw new OfficeError('Too many tries. Wait a few minutes, then try again.');
      if (answer.status !== 200) throw new OfficeError('This e-mail and password do not match.');
      const { user } = answer.body;
      keep({ ...signedIn(answer.body), usedAt: now(), person: null });
      const profile = await authorised(
        `/rest/v1/profiles?${new URLSearchParams({ select: 'full_name,role,is_active', id: `eq.${user.id}` })}`, { method: 'GET' },
      ).then(([own]) => own, async (error) => {
        await signOut();
        throw error;
      });
      if (!profile?.is_active || !['admin', 'manager'].includes(profile.role)) {
        await signOut();
        throw new OfficeError('The office pages are for managers and admins.');
      }
      keep({ ...saved, person: { id: user.id, name: profile.full_name, role: profile.role } });
      return saved.person;
    },

    signOut,

    /**
     * Calls a database function. Everything goes in the body, so no name or number ends up in an address.
     * `waitMs`: how long the answer may take, for something big.
     */
    call: (name, args = {}, { waitMs } = {}) => authorised(`/rest/v1/rpc/${name}`, { body: args, waitMs }),

    /**
     * Adds a row, or changes the one that has its ID already. The page makes the ID, so
     * saving again after a lost answer adds nothing.
     */
    save: (name, row) => authorised(`/rest/v1/${name}`, { body: row, prefer: 'resolution=merge-duplicates,return=minimal' }),

    /** Every row of a view or table that this person may read, 1,000 at a time. `order` must name a unique column last. */
    async read(name, { select = '*', order, where = {} }) {
      const rows = [];
      for (;;) {
        const query = new URLSearchParams({ select, order, ...where, limit: '1000', offset: String(rows.length) });
        const page = await authorised(`/rest/v1/${name}?${query}`, { method: 'GET' });
        rows.push(...page);
        if (page.length < 1000) return rows;
      }
    },
  };
}
