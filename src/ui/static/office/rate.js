/** 250 -> "2.5%". Rates are whole basis points: a hundredth of a percent. */
export const percent = (basisPoints) => `${basisPoints / 100}%`;

/** "2.5" -> 250; null when it isn't a rate from 0% to 100%, with at most two decimals. */
export function parsePercent(text) {
  const parts = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(text.trim().replace(/\s*%$/, ''));
  if (!parts) return null;
  const basisPoints = Number(parts[1]) * 100 + Number((parts[2] ?? '').padEnd(2, '0'));
  return basisPoints <= 10_000 ? basisPoints : null;
}
