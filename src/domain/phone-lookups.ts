/**
 * How many different telephones each person has looked up lately. The screen only shows the end of
 * a telephone, so without a limit the hidden digits could be tried out. The same telephone counts
 * once: searching for a customer again, or turning a page, is ordinary work.
 */
export class PhoneLookups {
  readonly #seen = new Map<string, Map<string, number>>();
  readonly #limit: number;
  readonly #windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.#limit = limit;
    this.#windowMs = windowMs;
  }

  /** Whether this person may look up this telephone now. If so, it is counted. */
  allow(person: string, phone: string, now = Date.now()): boolean {
    const recent = new Map([...(this.#seen.get(person) ?? [])].filter(([, at]) => now - at < this.#windowMs));
    this.#seen.set(person, recent);
    if (recent.has(phone)) return true;
    if (recent.size >= this.#limit) return false;
    recent.set(phone, now);
    return true;
  }
}
