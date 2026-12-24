import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * White-label: every company's name, contact details and colours live in its
 * brand pack (src/ui/static/brands/<id>/), never in the code. This test reads
 * each pack and fails if any of its details appear in tracked source outside
 * src/ui/static/brands/. Not checked, on purpose: the background and text
 * colours (plain white and near-black are used all over the stylesheets), and
 * src/ui/static/vendor/ (third-party code, copied unchanged).
 */
const PACKS_DIR = 'src/ui/static/brands';
const SOURCE = /\.(ts|js|mjs|css|html|json)$/;

function packs() {
  if (!existsSync(PACKS_DIR)) return [];
  return readdirSync(PACKS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(PACKS_DIR, entry.name, 'brand.json')))
    .map((entry) => ({ id: entry.name, json: JSON.parse(readFileSync(join(PACKS_DIR, entry.name, 'brand.json'), 'utf8')) }));
}

/** What would give a company away: its name words, phone digits, email, address and brand colours. */
function fingerprints(json: any): { text: string[]; digits: string[] } {
  const text = new Set<string>();
  for (const name of [json.businessName, json.shortName]) {
    for (const word of String(name ?? '').split(/[^A-Za-z0-9]+/)) if (word.length >= 4) text.add(word.toLowerCase());
  }
  if (json.email) text.add(String(json.email).toLowerCase());
  if (json.address) text.add(String(json.address).toLowerCase());
  for (const key of ['primary', 'primary-dark', 'primary-light']) {
    if (json.colours?.[key]) text.add(String(json.colours[key]).toLowerCase());
  }
  const digits = (json.phones ?? []).map((phone: string) => String(phone).replace(/\D/g, '')).filter((d: string) => d.length >= 7);
  return { text: [...text], digits };
}

/** Generic words that a neutral pack may use and that code legitimately contains. */
const GENERIC = new Set(['business', 'store', 'till', 'shop', 'plus']);

describe('no company details in the code', () => {
  const all = packs();

  it('has the neutral pack, the first company pack and a second sample pack to check against', () => {
    expect(all.map((p) => p.id).sort()).toEqual(expect.arrayContaining(['default', 'sample-co', 'stan-prestige-plus']));
  });

  it('keeps every pack\'s name, phone numbers, email, address and brand colours inside its pack', () => {
    const files = execFileSync('git', ['ls-files', 'src', 'scripts'], { encoding: 'utf8' })
      .split('\n')
      .filter((file) => SOURCE.test(file) && !file.startsWith(`${PACKS_DIR}/`) && !file.startsWith('src/ui/static/vendor/'));
    expect(files.length).toBeGreaterThan(20);
    const found: string[] = [];
    for (const { id, json } of all) {
      const { text, digits } = fingerprints(json);
      for (const file of files) {
        if (!existsSync(file)) continue;
        const body = readFileSync(file, 'utf8');
        const lower = body.toLowerCase();
        const bare = body.replace(/\D/g, '');
        for (const needle of text) {
          if (GENERIC.has(needle)) continue;
          const at = needle.startsWith('#') || needle.includes(' ') || needle.includes('@') ? lower.indexOf(needle) : lower.search(new RegExp(`\\b${needle}\\b`));
          if (at >= 0) found.push(`${file}: "${needle}" from ${id}`);
        }
        for (const number of digits) if (bare.includes(number)) found.push(`${file}: phone digits from ${id}`);
      }
    }
    expect(found).toEqual([]);
  });
});
