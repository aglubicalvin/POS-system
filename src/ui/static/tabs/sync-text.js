import { dayText } from '../shared/dom.js';

/** Longer than this without a sync, and the line stands out. */
const LATE_AFTER_MS = 60 * 60_000;

/** The line at the foot of the menu, on the shop's clock: Ghana's, which is UTC all year. */
export function syncText(status, now) {
  if (!status.connected) return { text: 'Not connected to the office', short: 'No sync', late: false };
  if (!status.lastSyncedAt) return { text: 'Not synced yet', short: 'No sync', late: true };
  const at = new Date(status.lastSyncedAt).toISOString();
  const time = at.slice(11, 16);
  const day = dayText(at.slice(0, 10)).slice(0, -5);
  const isToday = at.slice(0, 10) === now.toISOString().slice(0, 10);
  return {
    text: `Last synced ${isToday ? time : `${day}, ${time}`}${status.refused > 0 ? ` · ${status.refused} to check` : ''}`,
    short: isToday ? time : day,
    late: status.refused > 0 || now.getTime() - Date.parse(at) > LATE_AFTER_MS,
  };
}
