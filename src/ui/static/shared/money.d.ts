/** 390000 -> "GHS 3900.00" */
export function money(minor: number): string;
/** What a person typed, in pesewas; null when it isn't an amount. */
export function parseGhs(text: string): number | null;
export function toGhsText(minor: number): string;
/** 390000 -> "GHS 3,900.00" */
export function moneyLong(minor: number): string;
