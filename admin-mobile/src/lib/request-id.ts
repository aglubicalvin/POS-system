/**
 * A new ID for one request, kept while it is retried, so that sending it twice does
 * nothing more. The phone has no secure random numbers without another package, and this
 * ID needs none: it protects nothing, it only has to differ from the others.
 */
export function newRequestId(): string {
  const hex = Array.from({ length: 32 }, (_, place) => {
    if (place === 12) return '4'; // the version of the UUID
    const digit = Math.floor(Math.random() * 16);
    return (place === 16 ? (digit & 3) | 8 : digit).toString(16); // 8, 9, a or b: the variant
  }).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
