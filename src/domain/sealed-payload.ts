import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';

/**
 * Locks what waits in the outbox and nobody at the shop may read: customers and their private
 * details. The key comes from the shop key, which is only in till.config.json, so neither the
 * till's database nor a copy of it on a USB drive gives them away.
 */
export type SealedPayload = {
  /** Base64 of a nonce (12 bytes), the tag that shows a change (16) and the locked text. */
  sealed: string;
};

const NONCE = 12;
const TAG = 16;

export class Sealer {
  readonly #key: Buffer;

  constructor(shopKey: string) {
    this.#key = Buffer.from(hkdfSync('sha256', shopKey, '', 'till outbox: sealed records, version 1', 32));
  }

  seal(value: Record<string, unknown>): SealedPayload {
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv('aes-256-gcm', this.#key, nonce);
    const text = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    return { sealed: Buffer.concat([nonce, cipher.getAuthTag(), text]).toString('base64') };
  }

  /** What was sealed. null when another shop key sealed it, or when it was changed since. */
  open(payload: Record<string, unknown>): Record<string, unknown> | null {
    if (typeof payload.sealed !== 'string') return null;
    const bytes = Buffer.from(payload.sealed, 'base64');
    if (bytes.length <= NONCE + TAG) return null;
    const opener = createDecipheriv('aes-256-gcm', this.#key, bytes.subarray(0, NONCE), { authTagLength: TAG });
    opener.setAuthTag(bytes.subarray(NONCE, NONCE + TAG));
    try {
      return JSON.parse(Buffer.concat([opener.update(bytes.subarray(NONCE + TAG)), opener.final()]).toString('utf8'));
    } catch {
      return null;
    }
  }

  /** The same for the same value and the same shop key, and it says nothing about the value. */
  mark(value: unknown): string {
    return Buffer.from(hkdfSync('sha256', this.#key, '', `mark ${JSON.stringify(value)}`, 16)).toString('hex');
  }
}
