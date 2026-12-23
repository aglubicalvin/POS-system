/**
 * Brand packs: one folder per company (src/ui/static/brands/<id>/) with a
 * brand.json and its logos. This module checks a pack and turns its colours
 * into the brand-token CSS variables. It has no company details of its own and
 * no dependencies, so the till server, the till page, the admin app and the
 * future Android app can all import it.
 *
 * brand.json:
 *   businessName   required, 1-60 characters
 *   shortName      required, 1-24
 *   tagline        optional, up to 120
 *   address        optional, up to 160
 *   phones         optional, up to 3 numbers of up to 40 characters
 *   email          optional, up to 120, a plain address
 *   receiptHeader  optional, up to 200 (shown on the on-screen receipt)
 *   receiptFooter  optional, up to 200
 *   colours        required: primary, primary-dark, primary-light, background, text (#rrggbb)
 *   logos          optional: full (banner), mark (square: folded menu, login, tab icon);
 *                  plain file names in the pack folder, .png, .jpg, .jpeg or .webp
 */

export const MAX_LOGO_BYTES = 2 * 1024 * 1024;
export const COLOUR_KEYS = ['primary', 'primary-dark', 'primary-light', 'background', 'text'];

const TEXT_FIELDS = {
  businessName: { max: 60, required: true },
  shortName: { max: 24, required: true },
  tagline: { max: 120 },
  address: { max: 160 },
  email: { max: 120 },
  receiptHeader: { max: 200 },
  receiptFooter: { max: 200 },
};
const HEX = /^#[0-9a-fA-F]{6}$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const ASSET = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.(?:png|jpe?g|webp)$/;

/** True for a plain logo file name: no folders, no dots before the ending, PNG, JPG or WebP. */
export function isSafeAssetName(name) {
  return typeof name === 'string' && ASSET.test(name);
}

/** 'png', 'jpeg' or 'webp' from a file's first bytes, or null: the name alone proves nothing. */
export function imageKind(bytes) {
  const b = bytes;
  if (!b || b.length < 4) return null;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return 'png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpeg';
  const ascii = (from, to) => String.fromCharCode(...b.slice(from, to));
  if (b.length >= 12 && ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return 'webp';
  return null;
}

/** Check a pack's brand.json. Returns the cleaned pack (or null) and every problem found. */
export function validateBrandPack(raw) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { pack: null, errors: ['brand.json must be an object'] };
  const pack = {};
  for (const [key, rule] of Object.entries(TEXT_FIELDS)) {
    const value = raw[key];
    if (value === undefined || value === null || value === '') {
      if (rule.required) errors.push(`${key} is required`);
      pack[key] = '';
      continue;
    }
    if (typeof value !== 'string') {
      errors.push(`${key} must be text`);
      pack[key] = '';
      continue;
    }
    const text = value.trim();
    if (rule.required && !text) errors.push(`${key} is required`);
    if (text.length > rule.max) errors.push(`${key} is longer than ${rule.max} characters`);
    pack[key] = text;
  }
  if (pack.email && !EMAIL.test(pack.email)) errors.push('email is not an email address');

  pack.phones = [];
  if (raw.phones !== undefined) {
    if (!Array.isArray(raw.phones) || raw.phones.length > 3 || raw.phones.some((p) => typeof p !== 'string' || !p.trim() || p.length > 40)) {
      errors.push('phones must be up to 3 numbers of up to 40 characters');
    } else pack.phones = raw.phones.map((p) => p.trim());
  }

  pack.colours = {};
  const colours = raw.colours && typeof raw.colours === 'object' ? raw.colours : {};
  if (!raw.colours || typeof raw.colours !== 'object') errors.push('colours is required');
  for (const key of COLOUR_KEYS) {
    const value = colours[key];
    if (typeof value === 'string' && HEX.test(value)) pack.colours[key] = value.toLowerCase();
    else errors.push(`colours.${key} must be a colour like #1a2b3c`);
  }

  // A bad logo name drops that logo (the placeholder shows); it does not reject the pack.
  const logos = raw.logos && typeof raw.logos === 'object' ? raw.logos : {};
  pack.logos = { full: null, mark: null };
  const logoErrors = [];
  for (const key of ['full', 'mark']) {
    const value = logos[key];
    if (value === undefined || value === null || value === '') continue;
    if (isSafeAssetName(value)) pack.logos[key] = value;
    else logoErrors.push(`logos.${key} must be a plain .png, .jpg or .webp file name in the pack folder`);
  }

  if (errors.length) return { pack: null, errors: [...errors, ...logoErrors] };
  return { pack, errors: logoErrors };
}

/* ------------------------------------------------------------- contrast */

function channels(hex) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(hex) {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG contrast ratio between two #rrggbb colours (1 to 21). */
export function contrastRatio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

function mix(hex, toward, amount) {
  const from = channels(hex);
  const to = channels(toward);
  return `#${from.map((v, i) => Math.round(v + (to[i] - v) * amount).toString(16).padStart(2, '0')).join('')}`;
}

/** Move a colour toward black (or white) until it reaches the ratio against every partner. */
function adjust(hex, partners, toward) {
  if (partners.every((p) => contrastRatio(hex, p) >= AA)) return hex;
  for (let step = 1; step <= 20; step += 1) {
    const candidate = mix(hex, toward, step / 20);
    if (partners.every((p) => contrastRatio(candidate, p) >= AA)) return candidate;
  }
  return toward;
}

const AA = 4.5;
const WHITE = '#ffffff';
const BLACK = '#000000';
/** The lightest fixed grey the till puts behind text (panels, table heads). */
const PANEL_GREY = '#f6f7f9';
/** Colours that pass against white and the panel grey, for a pack that cannot be fixed. */
const FALLBACK = { primary: '#404040', 'primary-dark': '#262626', text: '#171717' };

/**
 * Make a pack's colours safe to use: white text on the primary colour (buttons,
 * the open tab), the primary colour as text on the background (links, outlined
 * buttons), the dark shade as text on the light shade (the folded menu's open
 * tab) and body text on the background, all at least 4.5:1. A colour that fails
 * is darkened (or, for a dark background, lightened) and a warning says so.
 */
export function safeColours(colours) {
  const out = { ...colours };
  const warnings = [];
  // The till's panels, inputs and greys are light whatever the pack says, so the
  // page background must be light too: dark text has to read on both.
  if (contrastRatio(PANEL_GREY, out.background) > 1.5 || contrastRatio(BLACK, out.background) < 12) {
    warnings.push(`background ${out.background} is too dark for the till's light panels; using ${WHITE}`);
    out.background = WHITE;
  }
  const fix = (key, partners) => {
    const next = adjust(out[key], partners, BLACK);
    if (next !== out[key]) {
      warnings.push(`${key} ${out[key]} is too low in contrast; using ${next}`);
      out[key] = next;
    }
  };
  fix('primary', [WHITE, out.background]);
  fix('primary-dark', [WHITE, out['primary-light']]);
  fix('text', [out.background, PANEL_GREY]);
  // Moving toward black always ends in a pass against light partners; check anyway,
  // so no failing colour is ever returned.
  for (const [key, partners] of [
    ['primary', [WHITE, out.background]],
    ['primary-dark', [WHITE, out['primary-light']]],
    ['text', [out.background, PANEL_GREY]],
  ]) {
    if (!partners.every((p) => contrastRatio(out[key], p) >= AA)) {
      warnings.push(`${key} ${out[key]} still fails; using ${FALLBACK[key]}`);
      out[key] = FALLBACK[key];
    }
  }
  return { colours: out, warnings };
}

/** The brand-token CSS variables for a pack's (already safe) colours. */
export function brandTokensCss(colours) {
  const value = (key) => (HEX.test(colours[key] ?? '') ? colours[key].toLowerCase() : BLACK);
  return `/* The active brand pack's colours (made by the till from brand.json). */
:root[data-ui='new'],
.brand-theme {
  --brand: ${value('primary')};
  --brand-strong: ${value('primary-dark')};
  --brand-tint: ${value('primary-light')};
  --brand-on: ${WHITE};
  --brand-surface: ${value('background')};
  --ink: ${value('text')};
}
`;
}
