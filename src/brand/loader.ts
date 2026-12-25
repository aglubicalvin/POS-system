/**
 * Picks the till's brand pack at start-up (src/ui/static/brands/<id>/). It never
 * stops the till: a missing or broken pack falls back to the neutral pack
 * ("default"), and a bad logo is dropped so the "Your logo" placeholder shows.
 * Every problem is logged. The packs folder is an argument, so a later admin
 * screen can keep edited packs somewhere else (e.g. beside the database).
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  imageKind,
  MAX_LOGO_BYTES,
  safeColours,
  validateBrandPack,
  type BrandColours,
  type BrandPack,
} from '../ui/static/brand/brand-pack.js';

export const DEFAULT_BRAND_ID = 'default';
const PACK_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Used only if even the neutral pack cannot be read. */
const BUILT_IN: BrandPack = {
  businessName: 'Business Store Till',
  shortName: 'Till',
  tagline: '',
  address: '',
  phones: [],
  email: '',
  receiptHeader: '',
  receiptFooter: '',
  colours: { primary: '#404040', 'primary-dark': '#262626', 'primary-light': '#ededed', background: '#ffffff', text: '#171717' },
  logos: { full: null, mark: null },
};

export interface LoadedBrand {
  id: string;
  pack: BrandPack;
  colours: BrandColours;
  /** Absolute paths of the logos that passed every check; null shows the placeholder. */
  logos: { full: string | null; mark: string | null };
  /** True when the chosen pack could not be used and the neutral one was. */
  fellBack: boolean;
  problems: string[];
}

interface Log {
  warn(message: string): void;
  error(message: string): void;
}

function readPack(packsDir: string, id: string): { pack: BrandPack | null; errors: string[] } {
  const file = join(packsDir, id, 'brand.json');
  if (!existsSync(file)) return { pack: null, errors: [`brand pack "${id}" not found (${file})`] };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    return { pack: null, errors: [`brand pack "${id}": brand.json is not valid JSON (${(error as Error).message})`] };
  }
  const { pack, errors } = validateBrandPack(raw);
  return { pack, errors: errors.map((e) => `brand pack "${id}": ${e}`) };
}

function checkLogo(packsDir: string, id: string, name: string | null, problems: string[]): string | null {
  if (!name) return null;
  const file = join(packsDir, id, name);
  try {
    const size = statSync(file).size;
    if (size > MAX_LOGO_BYTES) {
      problems.push(`brand pack "${id}": ${name} is ${size} bytes, over the ${MAX_LOGO_BYTES}-byte limit`);
      return null;
    }
    if (!imageKind(readFileSync(file).subarray(0, 16))) {
      problems.push(`brand pack "${id}": ${name} is not a PNG, JPEG or WebP image`);
      return null;
    }
    return file;
  } catch {
    problems.push(`brand pack "${id}": ${name} is missing`);
    return null;
  }
}

/** Load the chosen brand pack, or the neutral one, and log everything that was wrong. */
export function loadBrand({ packsDir, id, log = console }: { packsDir: string; id: string | undefined; log?: Log }): LoadedBrand {
  const problems: string[] = [];
  const wanted = id === undefined || id === '' ? DEFAULT_BRAND_ID : id;
  let chosen = wanted;
  let fellBack = false;
  let read: { pack: BrandPack | null; errors: string[] };

  if (!PACK_ID.test(wanted)) read = { pack: null, errors: [`brand "${wanted}" is not a valid pack name (lower-case letters, digits and dashes)`] };
  else read = readPack(packsDir, wanted);

  if (!read.pack) {
    for (const e of read.errors) log.error(e);
    problems.push(...read.errors);
    if (wanted !== DEFAULT_BRAND_ID) {
      log.error(`using the neutral brand pack "${DEFAULT_BRAND_ID}" instead of "${wanted}"`);
      fellBack = true;
    }
    chosen = DEFAULT_BRAND_ID;
    read = wanted === DEFAULT_BRAND_ID ? { pack: null, errors: [] } : readPack(packsDir, DEFAULT_BRAND_ID);
    if (!read.pack) {
      for (const e of read.errors) log.error(e);
      log.error('the neutral brand pack is unusable too; using the built-in neutral brand');
      read = { pack: BUILT_IN, errors: [] };
    }
  }
  const pack = read.pack!;
  const logoProblems = [...read.errors];
  const logos = {
    full: pack === BUILT_IN ? null : checkLogo(packsDir, chosen, pack.logos.full, logoProblems),
    mark: pack === BUILT_IN ? null : checkLogo(packsDir, chosen, pack.logos.mark, logoProblems),
  };
  for (const e of logoProblems) log.error(e.startsWith('brand pack') ? e : `brand pack "${chosen}": ${e}`);
  problems.push(...logoProblems);

  const { colours, warnings } = safeColours(pack.colours);
  for (const w of warnings) log.warn(`brand pack "${chosen}": ${w}`);
  problems.push(...warnings);
  return { id: chosen, pack, colours, logos, fellBack, problems };
}
