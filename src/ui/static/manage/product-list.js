import { el, fill } from '../shared/dom.js';
import { money } from '../shared/money.js';
import { ask as sure, countOf, matches } from '../shared/parts.js';
import { ask } from '../tabs/till.js';
import { row, rowButton } from './rows.js';

/** More than these are found by typing: a shop may have thousands. */
const SHOWN = 20;

/**
 * Every product, for managers and admins: stop selling one, or sell it again.
 * @param {{ holder: HTMLElement, search: HTMLInputElement, act: (work: () => Promise<any>, done: (result: any) => string) => Promise<void>, changed: () => unknown }} options
 *   `act` runs something and says how it ended; `changed`: the Sell page has other products now
 * @returns {{ show: () => Promise<void> }}
 */
export function productList({ holder, search, act, changed }) {
  let products = [];

  function draw() {
    const found = products.filter((p) => matches(search.value.trim(), [p.name, p.sku]));
    fill(holder,
      found.slice(0, SHOWN).map((product) => row({
        name: product.name,
        about: `${product.sku}, ${money(product.unitPrice)}, ${product.onHand} in stock${product.isActive ? '' : ', turned off'}`,
        off: !product.isActive,
        buttons: rowButton(product.isActive ? 'Stop selling' : 'Sell again', product.name, () => turn(product)),
      })),
      found.length === 0 && el('li', null, products.length ? 'No product matches.' : 'No products yet.'),
      found.length > SHOWN && el('li', null, `${SHOWN} of ${found.length} are shown. Type part of a name or code to find the others.`));
  }
  search.addEventListener('input', draw);

  async function show() {
    ({ products } = await ask('/api/products/all'));
    draw();
  }

  async function turn({ productId, name, onHand, isActive }) {
    if (isActive && !(await sure({
      title: `Stop selling ${name}?`,
      lines: [
        'It goes from the Sell page of every till. What was sold can still be refunded, and you can sell it again later.',
        onHand > 0 && `${countOf(onHand, 'piece')} stay in stock.`,
      ].filter(Boolean),
      button: 'Stop selling',
    }))) return;
    await act(() => ask(`/api/products/${productId}`, { isActive: !isActive }), async () => {
      await Promise.allSettled([show(), changed()]);
      return isActive ? `${name} is not sold any more.` : `${name} is on the Sell page again.`;
    });
  }

  return { show };
}
