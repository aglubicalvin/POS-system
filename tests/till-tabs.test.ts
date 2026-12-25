import { describe, expect, it } from 'vitest';
import { syncText } from '../src/ui/static/tabs/sync-text.js';

/** The line at the foot of the menu that says when the shop's records last reached the office. */
describe('"Last synced"', () => {
  const now = new Date('2026-12-23T10:40:00Z');
  const status = (more: object) => ({ connected: true, lastSyncedAt: '2026-12-23T10:32:10.000Z', toSend: 0, refused: 0, problem: null, clockAheadMinutes: null, ...more });

  it('shows the time today, and the day as well when it is longer ago', () => {
    expect(syncText(status({}), now)).toEqual({ text: 'Last synced 10:32', short: '10:32', late: false });
    expect(syncText(status({ lastSyncedAt: '2026-12-22T18:02:00.000Z' }), now)).toEqual({ text: 'Last synced 22 Dec, 18:02', short: '22 Dec', late: true });
  });

  it('stands out after an hour without a sync, and when the office refused something', () => {
    expect(syncText(status({ lastSyncedAt: '2026-12-23T09:41:00.000Z' }), now).late).toBe(false);
    expect(syncText(status({ lastSyncedAt: '2026-12-23T09:39:00.000Z', problem: 'no internet' }), now)).toMatchObject({ text: 'Last synced 09:39', late: true });
    expect(syncText(status({ refused: 2, toSend: 2 }), now)).toEqual({ text: 'Last synced 10:32 · 2 to check', short: '10:32', late: true });
  });

  it('says when there was no sync yet, and when there is none', () => {
    expect(syncText(status({ lastSyncedAt: null }), now)).toEqual({ text: 'Not synced yet', short: 'No sync', late: true });
    expect(syncText({ connected: false }, now)).toEqual({ text: 'Not connected to the office', short: 'No sync', late: false });
  });
});
