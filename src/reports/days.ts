import { DomainError } from '../domain/errors.ts';

/** Which days a list is about. A day is the shop's: UTC, which is Ghana time. */

export class ListQueryError extends DomainError {
  override name = 'ListQueryError';
}

/** The day that the query names, as 2027-01-31, or undefined without one. */
export function dayOf(query: URLSearchParams, name: 'from' | 'to'): string | undefined {
  const day = query.get(name);
  if (!day) return undefined;
  const at = /^\d{4}-\d{2}-\d{2}$/.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  // 30 February would otherwise count as a day in March.
  if (Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== day) throw new ListQueryError(`${name} must be a date like 2027-01-31`);
  return day;
}

/** The days that the query names; today for one that it leaves out. */
export function daysOf(query: URLSearchParams, now: Date): { today: string; from: string; to: string } {
  const today = now.toISOString().slice(0, 10);
  const from = dayOf(query, 'from') ?? today;
  const to = dayOf(query, 'to') ?? today;
  if (from > to) throw new ListQueryError('The first day is after the last day.');
  return { today, from, to };
}

export const startOf = (day: string): string => `${day}T00:00:00.000Z`;
/** The next midnight: the whole day is before it. */
export const endOf = (day: string): string => new Date(Date.parse(startOf(day)) + 86_400_000).toISOString();
