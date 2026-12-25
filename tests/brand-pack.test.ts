import { describe, expect, it } from 'vitest';
import {
  brandTokensCss,
  contrastRatio,
  imageKind,
  isSafeAssetName,
  MAX_LOGO_BYTES,
  safeColours,
  validateBrandPack,
} from '../src/ui/static/brand/brand-pack.js';

/**
 * A brand pack's brand.json is a file a person edits by hand for each company,
 * so the till checks it before using it (src/ui/static/brand/brand-pack.js,
 * shared by the till server, the till page and the other apps).
 */
const GOOD = {
  businessName: 'Kofi Hardware',
  shortName: 'Kofi',
  tagline: 'Tools and building supplies',
  address: '12 Market Road',
  phones: ['+233 20 000 0000'],
  email: 'shop@example.com',
  receiptHeader: 'Thank you for shopping',
  receiptFooter: 'Goods sold are not returnable after 7 days',
  colours: { primary: '#0f766e', 'primary-dark': '#134e4a', 'primary-light': '#ccfbf1', background: '#ffffff', text: '#111111' },
  logos: { full: 'logo-full.png', mark: 'logo-mark.png' },
};

describe('validateBrandPack', () => {
  it('accepts a complete pack and returns it cleaned', () => {
    const { pack, errors } = validateBrandPack(GOOD);
    expect(errors).toEqual([]);
    expect(pack).toMatchObject({ businessName: 'Kofi Hardware', shortName: 'Kofi', phones: ['+233 20 000 0000'] });
    expect(pack!.colours.primary).toBe('#0f766e');
  });

  it('accepts a pack with only the required fields', () => {
    const { pack, errors } = validateBrandPack({ businessName: 'A', shortName: 'A', colours: GOOD.colours });
    expect(errors).toEqual([]);
    expect(pack).toMatchObject({ tagline: '', address: '', phones: [], email: '', logos: { full: null, mark: null } });
  });

  it('rejects a pack with a missing name, a too-long field or a bad colour, and says which', () => {
    expect(validateBrandPack({ ...GOOD, businessName: '' }).errors.join(' ')).toMatch(/businessName/);
    expect(validateBrandPack({ ...GOOD, shortName: 'x'.repeat(25) }).errors.join(' ')).toMatch(/shortName/);
    expect(validateBrandPack({ ...GOOD, tagline: 'x'.repeat(121) }).errors.join(' ')).toMatch(/tagline/);
    expect(validateBrandPack({ ...GOOD, email: 'not an email' }).errors.join(' ')).toMatch(/email/);
    expect(validateBrandPack({ ...GOOD, phones: ['1', '2', '3', '4'] }).errors.join(' ')).toMatch(/phones/);
    expect(validateBrandPack({ ...GOOD, colours: { ...GOOD.colours, primary: 'red' } }).errors.join(' ')).toMatch(/colours\.primary/);
    expect(validateBrandPack({ ...GOOD, colours: { ...GOOD.colours, text: undefined } }).errors.join(' ')).toMatch(/colours\.text/);
    for (const bad of [null, 'text', 42, []]) expect(validateBrandPack(bad).pack).toBeNull();
  });

  it('drops a logo name that is not a plain PNG, JPG or WebP file name, and says so', () => {
    for (const full of ['logo.svg', '../logo.png', 'a/logo.png', 'a\\logo.png', 'logo.png.svg', '.png', 7]) {
      const { pack, errors } = validateBrandPack({ ...GOOD, logos: { full, mark: 'logo-mark.png' } });
      expect(pack!.logos.full, String(full)).toBeNull();
      expect(pack!.logos.mark).toBe('logo-mark.png');
      expect(errors.join(' ')).toMatch(/logos\.full/);
    }
  });
});

describe('isSafeAssetName', () => {
  it('allows only a plain file name with a PNG, JPG or WebP ending', () => {
    for (const ok of ['logo-full.png', 'logo_mark.webp', 'a.jpg', 'A1.jpeg']) expect(isSafeAssetName(ok), ok).toBe(true);
    for (const bad of ['', 'logo.svg', '../a.png', '..', 'a/b.png', 'a\\b.png', '.hidden.png', 'a.png?x', 'a%2fb.png', 'a.PNG.svg', 'x'.repeat(81) + '.png']) {
      expect(isSafeAssetName(bad), bad).toBe(false);
    }
  });
});

describe('imageKind', () => {
  it('knows a PNG, JPEG or WebP by its first bytes, whatever the file is called', () => {
    expect(imageKind(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('png');
    expect(imageKind(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0]))).toBe('jpeg');
    expect(imageKind(new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 '))).toBe('webp');
    expect(imageKind(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'))).toBeNull();
    expect(imageKind(new Uint8Array(0))).toBeNull();
  });

  it('limits a logo to 2 MB', () => {
    expect(MAX_LOGO_BYTES).toBe(2 * 1024 * 1024);
  });
});

describe('contrastRatio and safeColours', () => {
  it('measures contrast as WCAG does', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 1);
    expect(contrastRatio('#ffffff', '#ffffff')).toBeCloseTo(1, 5);
  });

  it('keeps colours that already pass AA', () => {
    const { colours, warnings } = safeColours(GOOD.colours);
    expect(colours).toEqual(GOOD.colours);
    expect(warnings).toEqual([]);
  });

  it('darkens a primary colour too light for white button text, and warns', () => {
    const { colours, warnings } = safeColours({ ...GOOD.colours, primary: '#ffd400' });
    expect(colours.primary).not.toBe('#ffd400');
    expect(contrastRatio('#ffffff', colours.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colours.primary, colours.background)).toBeGreaterThanOrEqual(4.5);
    expect(warnings.join(' ')).toMatch(/primary/);
  });

  it('never returns a primary colour that still fails, even on a black background', () => {
    const { colours, warnings } = safeColours({ ...GOOD.colours, primary: '#000000', background: '#000000' });
    expect(contrastRatio('#ffffff', colours.primary)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colours.primary, colours.background)).toBeGreaterThanOrEqual(4.5);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("turns a dark page background light, because the till's panels and greys are light", () => {
    const { colours, warnings } = safeColours({ ...GOOD.colours, background: '#000000', text: '#ffffff' });
    expect(colours.background).toBe('#ffffff');
    expect(contrastRatio(colours.text, '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(colours.text, '#f6f7f9')).toBeGreaterThanOrEqual(4.5);
    expect(warnings.join(' ')).toMatch(/background/);
  });

  it('fixes the open tab when its text would not stand out on the light tint', () => {
    const { colours, warnings } = safeColours({ ...GOOD.colours, 'primary-dark': '#5eead4' });
    expect(contrastRatio(colours['primary-dark'], colours['primary-light'])).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio('#ffffff', colours['primary-dark'])).toBeGreaterThanOrEqual(4.5);
    expect(warnings.join(' ')).toMatch(/primary-dark/);
  });

  it('lightens a light shade that is really a dark one, and keeps the dark shade', () => {
    const { colours, warnings } = safeColours({
      primary: '#b45309', 'primary-dark': '#78350f', 'primary-light': '#000000', background: '#ffffff', text: '#1c1917',
    });
    expect(contrastRatio(colours['primary-dark'], colours['primary-light'])).toBeGreaterThanOrEqual(4.5);
    expect(colours['primary-dark']).toBe('#78350f');
    expect(warnings).toEqual([expect.stringMatching(/^primary-light #000000 is too low in contrast; using #/)]);
  });

  it('returns only colours that pass, whatever the pack says', () => {
    // Black, white, greys and strong colours: each as text on each.
    const some = ['#000000', '#ffffff', '#404040', '#747474', '#767676', '#c0c0c0', '#ff0000', '#00ff00', '#0000ff', '#78350f', '#fde68a'];
    const failing: string[] = [];
    for (const front of some) {
      for (const behind of some) {
        const { colours: c } = safeColours({ primary: front, 'primary-dark': front, 'primary-light': behind, background: behind, text: front });
        const pairs: [string, string][] = [
          ['#ffffff', c.primary], [c.primary, c.background],
          ['#ffffff', c['primary-dark']], [c['primary-dark'], c['primary-light']],
          [c.text, c.background], [c.text, '#f6f7f9'],
        ];
        for (const [a, b] of pairs) if (contrastRatio(a, b) < 4.5) failing.push(`${front} on ${behind}: ${a} on ${b}`);
      }
    }
    expect(failing).toEqual([]);
  });

  it('fixes body text too light for the background', () => {
    const { colours } = safeColours({ ...GOOD.colours, text: '#bbbbbb' });
    expect(contrastRatio(colours.text, colours.background)).toBeGreaterThanOrEqual(4.5);
  });
});

describe('brandTokensCss', () => {
  it('turns a pack\'s colours into the brand-token CSS variables, and nothing else', () => {
    const css = brandTokensCss(GOOD.colours);
    expect(css).toContain('--brand: #0f766e;');
    expect(css).toContain('--brand-strong: #134e4a;');
    expect(css).toContain('--brand-tint: #ccfbf1;');
    expect(css).toContain('--brand-surface: #ffffff;');
    expect(css).toContain('--ink: #111111;');
    expect(css).not.toMatch(/url\(|@import|expression/i);
  });
});
