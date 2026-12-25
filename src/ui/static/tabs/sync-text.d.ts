/** What GET /api/shop/status answers. Without a connection there is only `connected`. */
export interface ShopStatus {
  connected: boolean;
  lastSyncedAt?: string | null;
  toSend?: number;
  refused?: number;
  problem?: string | null;
  clockAheadMinutes?: number | null;
}

/** `short`: for the menu folded to a strip. `late`: somebody should look at it. */
export function syncText(status: ShopStatus, now: Date): { text: string; short: string; late: boolean };
