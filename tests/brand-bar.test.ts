import { describe, expect, it } from 'vitest';
import { DEFAULT_SHOP_NAME, readBrand } from '../src/ui/static/brand/brand-bar.js';

/**
 * The brand config (src/ui/static/brand/brand.json) is a file an admin edits by
 * hand, so whatever it holds must end up as a safe shop name and either a logo
 * inside the till's own brand/ folder or no logo at all (the placeholder).
 */
describe('readBrand', () => {
  it('keeps a valid shop name and a logo inside brand/', () => {
    expect(readBrand({ shopName: '  Kofi Stores  ', logo: 'brand/logo.png' })).toEqual({ shopName: 'Kofi Stores', logo: 'brand/logo.png' });
    expect(readBrand({ shopName: 'A', logo: 'brand/shop-logo_2.svg' }).logo).toBe('brand/shop-logo_2.svg');
  });

  it('falls back to the default name when the name is missing, blank or not text', () => {
    expect(readBrand({}).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand({ shopName: '   ' }).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand({ shopName: 42 }).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand(null).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand('nonsense').shopName).toBe(DEFAULT_SHOP_NAME);
  });

  it('cuts a very long shop name so the banner cannot overflow', () => {
    expect(readBrand({ shopName: 'x'.repeat(200) }).shopName).toHaveLength(48);
  });

  it('refuses any logo outside brand/ or of another type, so the till never loads a file from elsewhere', () => {
    for (const logo of [
      'https://example.com/logo.png',
      '//example.com/logo.png',
      '/brand/logo.png',
      'brand/../app.js',
      'brand/sub/logo.png',
      'brand/logo.gif',
      'brand/logo.svg?x=1',
      'javascript:alert(1)',
      'brand/',
      '',
      7,
    ]) {
      expect(readBrand({ logo }).logo, String(logo)).toBeNull();
    }
  });
});
