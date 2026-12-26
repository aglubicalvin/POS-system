/**
 * Money on every page: whole pesewas, never fractions. What a person types is turned
 * into pesewas digit by digit, never through floating point.
 */

/** 390000 -> "GHS 3900.00" */
export const money = (minor) =>
  `${minor < 0 ? '-' : ''}GHS ${Math.trunc(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/** "12", "12.5", "12.50" or "3,000.00" -> pesewas; anything else -> null. A comma only counts between thousands. */
export function parseGhs(text) {
  const match = /^\s*(\d+|\d{1,3}(?:,\d{3})+)(?:\.(\d{1,2}))?\s*$/.exec(String(text ?? ''));
  if (!match) return null;
  const minor = Number(match[1].replaceAll(',', '')) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(minor) ? minor : null;
}

export const toGhsText = (minor) => (minor / 100).toFixed(2);

/** 390000 -> "GHS 3,900.00", for the larger amounts on the office pages. */
export const moneyLong = (minor) => money(minor).replace(/\d+(?=\.)/, (cedis) => cedis.replace(/\B(?=(\d{3})+$)/g, ','));
