/**
 * Pages built from elements instead of HTML strings: text is always only text, so nothing
 * that somebody typed can turn into markup.
 */

/**
 * An element. In `attributes`, `on…` adds a listener, true and false switch an attribute.
 * Children are elements or text; null and false are left out.
 */
export function el(tag, attributes, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else if (value === true) node.setAttribute(name, '');
    else if (value !== false && value !== null && value !== undefined) node.setAttribute(name, value);
  }
  node.append(...shown(children));
  return node;
}

const shown = (children) => children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false);

/** Puts these children, given as for el(), in place of what a node holds now. */
export const fill = (node, ...children) => node.replaceChildren(...shown(children));

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** '2026-01-31' -> '31 Jan 2026'. The day itself: no time zone comes into it. */
export const dayText = (iso) => (iso ? `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}` : '');

/** '2026-01' -> 'Jan 2026' */
export const monthText = (month) => dayText(`${month}-01`).slice(2);

/** Today in the shop. Ghana's clock is UTC all year. */
export const today = () => new Date().toISOString().slice(0, 10);

/** '2026-01-31T09:05:00Z' -> '31 Jan 2026, 09:05', on the shop's clock. */
export const timeText = (iso) => {
  const at = iso ? new Date(iso).toISOString() : '';
  return at && `${dayText(at.slice(0, 10))}, ${at.slice(11, 16)}`;
};
