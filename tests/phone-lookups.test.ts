import { expect, it } from 'vitest';
import { PhoneLookups } from '../src/domain/phone-lookups.ts';

it('counts different telephones per person, and forgets them after the time is over', () => {
  const lookups = new PhoneLookups(2, 1_000);
  expect([lookups.allow('ama', '1', 0), lookups.allow('ama', '2', 500), lookups.allow('ama', '3', 600)]).toEqual([true, true, false]);
  expect(lookups.allow('ama', '1', 700), 'one that was counted already').toBe(true);
  expect(lookups.allow('kofi', '3', 700), 'another person').toBe(true);
  expect(lookups.allow('ama', '3', 1_100), 'the first one is over').toBe(true);
  expect(lookups.allow('ama', '4', 1_200)).toBe(false);
});
