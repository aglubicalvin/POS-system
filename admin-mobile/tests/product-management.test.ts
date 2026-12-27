import { describe, expect, it } from 'vitest';
import {
  isPriceChange,
  parsePricePesewas,
  validateProductEdit,
} from '../src/lib/product-management';

describe('parsePricePesewas', () => {
  it('converts decimal GHS strings to integer pesewas', () => {
    expect(parsePricePesewas('12.50')).toBe(1250);
    expect(parsePricePesewas('0.99')).toBe(99);
  });

  it('reads whole cedis as cedis, as the field says', () => {
    expect(parsePricePesewas('15')).toBe(1500);
    expect(parsePricePesewas('15')).toBe(parsePricePesewas('15.00'));
    expect(parsePricePesewas(' 1250 ')).toBe(125_000);
    expect(validateProductEdit({ priceText: '15', category: '', reason: 'repricing' }).newPrice).toBe(1500);
  });

  it('rounds fractional pesewas (no floating point residue)', () => {
    expect(parsePricePesewas('19.999999')).toBe(2000);
  });
});

describe('validateProductEdit', () => {
  it('rejects a price change without a reason (server requires one too)', () => {
    const v = validateProductEdit({ priceText: '12.50', category: 'Audio', reason: '' });
    expect(v.ok).toBe(false);
    expect(v.reasonError).toContain('at least 3 characters');
  });

  it('rejects malformed price text', () => {
    const v = validateProductEdit({ priceText: '12,50', category: '', reason: 'repricing' });
    expect(v.ok).toBe(false);
    expect(v.priceTextError).toBe('Enter the price in GHS, like 15 or 12.50');
  });

  it('allows category-only changes without a price-change reason', () => {
    const v = validateProductEdit({ priceText: '', category: ' Cables ', reason: '' });
    expect(v.ok).toBe(true);
    expect(v.newPrice).toBeNull();
    expect(v.category).toBe('Cables');
    expect(v.reason).toBeUndefined();
  });

  it('parses and clamps the category to 64 characters', () => {
    const long = 'x'.repeat(80);
    const v = validateProductEdit({ priceText: '', category: long, reason: '' });
    expect(v.category?.length).toBe(64);
  });
});

describe('isPriceChange', () => {
  it('is false when the new price is null or identical', () => {
    expect(isPriceChange(1250, null)).toBe(false);
    expect(isPriceChange(1250, 1250)).toBe(false);
    expect(isPriceChange(1250, 1300)).toBe(true);
  });
});
