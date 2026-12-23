import { afterEach, describe, expect, it, vi } from 'vitest';
import { newId } from '../src/ui/static/shared/ids.js';

describe('newId (src/ui/static/shared/ids.js)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('makes standard version 4 UUIDs and does not repeat itself', () => {
    const ids = Array.from({ length: 20_000 }, () => newId());
    expect(ids.filter((id) => !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id))).toEqual([]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('needs only getRandomValues, the part of crypto that plain http pages have', () => {
    const only = (value: number) => vi.stubGlobal('crypto', { getRandomValues: (bytes: Uint8Array) => bytes.fill(value) });
    only(0x00);
    expect(newId()).toBe('00000000-0000-4000-8000-000000000000');
    only(0xff);
    expect(newId()).toBe('ffffffff-ffff-4fff-bfff-ffffffffffff');
  });
});
