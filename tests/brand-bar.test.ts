import { describe, expect, it } from 'vitest';
import { DEFAULT_SHOP_NAME, readBrand, readShopDetails } from '../src/ui/static/brand/brand-bar.js';

/**
 * The page gets the active brand from the till (/brand/brand.json). Whatever it
 * holds must end up as a safe name and logo addresses the till itself serves
 * (/brand-pack/<file>.png|jpg|webp), or no logo at all (the placeholder).
 */
describe('readBrand', () => {
  it('keeps a valid name and the pack\'s logo addresses', () => {
    expect(readBrand({ businessName: '  Kofi Stores  ', shortName: 'Kofi', logoFull: '/brand-pack/logo-full.png', logoMark: '/brand-pack/logo-mark.webp' })).toEqual({
      shopName: 'Kofi Stores',
      shortName: 'Kofi',
      logo: '/brand-pack/logo-full.png',
      logoMark: '/brand-pack/logo-mark.webp',
    });
  });

  it('falls back to the neutral name when the name is missing, blank or not text', () => {
    expect(DEFAULT_SHOP_NAME).toBe('Business Store Till');
    expect(readBrand({}).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand({ businessName: '   ' }).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand({ businessName: 42 }).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand(null).shopName).toBe(DEFAULT_SHOP_NAME);
    expect(readBrand('nonsense').shopName).toBe(DEFAULT_SHOP_NAME);
  });

  it('cuts a very long name so the banner cannot overflow', () => {
    expect(readBrand({ businessName: 'x'.repeat(200) }).shopName).toHaveLength(60);
  });

  it('refuses any logo the till does not serve itself, and any SVG', () => {
    for (const logo of [
      'https://example.com/logo.png',
      '//example.com/logo.png',
      'brand/logo.png',
      '/brand-pack/../app.js',
      '/brand-pack/sub/logo.png',
      '/brand-pack/logo.svg',
      '/brand-pack/logo.gif',
      '/brand-pack/logo.png?x=1',
      'javascript:alert(1)',
      '/brand-pack/',
      '',
      7,
    ]) {
      expect(readBrand({ logoFull: logo }).logo, String(logo)).toBeNull();
      expect(readBrand({ logoMark: logo }).logoMark, String(logo)).toBeNull();
    }
  });
});

describe('readShopDetails', () => {
  it('joins the phone numbers and keeps the receipt lines', () => {
    expect(readShopDetails({ tagline: ' T ', address: 'A', phones: ['1', ' 2 '], email: 'e@x.com', receiptHeader: 'H', receiptFooter: 'F' })).toEqual({
      tagline: 'T',
      address: 'A',
      phone: '1 / 2',
      email: 'e@x.com',
      receiptHeader: 'H',
      receiptFooter: 'F',
    });
    expect(readShopDetails(null)).toEqual({ tagline: '', address: '', phone: '', email: '', receiptHeader: '', receiptFooter: '' });
  });
});
