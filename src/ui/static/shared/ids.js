/**
 * New IDs made in the browser, such as the key that stops one sale being made
 * twice. The shop's other tills open the till over plain http, where browsers
 * leave out their own UUID function (it exists on secure pages only), so the ID
 * is built here from random bytes, which every page can get.
 */

/** A new random ID in the standard UUID form (version 4, RFC 9562). */
export function newId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // the version: 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // the variant: 10xx
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
}
