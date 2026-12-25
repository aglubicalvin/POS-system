import { describe, expect, it } from 'vitest';
import { initials, menuFor, readMenuState } from '../src/ui/static/brand/side-menu.js';

/**
 * The side menu's rules, apart from the page: which tabs each role sees, in what
 * order, how many show before "Show N more", and how a saved state is read back.
 * The server still refuses anything a role may not do; this only hides it.
 */
const labelsOf = (sections: ReturnType<typeof menuFor>) => sections.map((s) => [s.id, s.items.map((i) => i.label)]);

describe('menuFor', () => {
  it('gives a cashier the top section without hire purchase and payroll, and records without reports or the activity log', () => {
    expect(labelsOf(menuFor('cashier', {}))).toEqual([
      ['top', ['Sell', 'Find sale & refunds', 'Customers']],
      ['records', ['Sales history', 'Cash-up & Z-reports', 'Unconfirmed MoMo']],
    ]);
  });

  it('lets a manager keep the settings managers already have, without the admin-only tabs', () => {
    const sections = menuFor('manager', {});
    expect(sections.map((s) => s.id)).toEqual(['top', 'stock', 'records', 'admin']);
    expect(sections.at(-1)!.items.map((i) => i.label)).toEqual(['Settings', 'Discount limit']);
  });

  it('gives an admin every section and tab', () => {
    expect(menuFor('admin', {}).flatMap((s) => s.items).length).toBe(19);
  });

  it('shows the first three tabs of a long section until "Show more" is chosen', () => {
    const records = menuFor('admin', {}).find((s) => s.id === 'records')!;
    expect(records.shown.map((i) => i.label)).toEqual(['Sales history', 'Cash-up & Z-reports', 'Unconfirmed MoMo']);
    expect(records.hiddenCount).toBe(2);
    const all = menuFor('admin', { more: { records: true } }).find((s) => s.id === 'records')!;
    expect(all.shown).toHaveLength(5);
  });

  it('gives an unknown role nothing beyond the cashier tabs', () => {
    expect(labelsOf(menuFor('owner' as never, {}))).toEqual(labelsOf(menuFor('cashier', {})));
  });
});

describe('readMenuState', () => {
  it('keeps only known keys with true or false values', () => {
    expect(readMenuState('{"folded":true,"closed":{"stock":true},"more":{"records":true,"x":"y"},"evil":1}')).toEqual({
      folded: true,
      closed: { stock: true },
      more: { records: true },
    });
  });

  it('falls back to an empty state for missing or broken text', () => {
    for (const raw of [null, '', 'not json', '[]', '42']) expect(readMenuState(raw)).toEqual({ folded: false, closed: {}, more: {} });
  });
});

describe('initials', () => {
  it('takes the first letters of the first two names', () => {
    expect(initials('Ama Cashier')).toBe('AC');
    expect(initials('  esi  ')).toBe('E');
    expect(initials('Kofi Owusu Mensah')).toBe('KO');
    expect(initials('')).toBe('');
  });
});
