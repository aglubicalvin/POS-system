/**
 * What makes two staff numbers the same one, however they were typed: spaces, small letters
 * and zeros in front don't count. Like `staff_key` in the database (migration 0012).
 *
 * @param {string | null | undefined} number
 * @returns {string | null}
 */
export function staffKey(number) {
  return number?.replace(/\s/g, '').toUpperCase().replace(/^0+/, '') || null;
}
