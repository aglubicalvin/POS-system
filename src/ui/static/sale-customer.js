import { el, fill } from './shared/dom.js';

const WAIT_MS = 200;
const HAS_LETTER = /\p{L}/u;
/** A customer number such as C-0048: to find somebody by, never a name. */
const NUMBER = /^c[\s-]*\d+$/i;

/**
 * The customer of the sale, on the Sell page: chosen from the shop's customers, or somebody
 * new by name. Leaving it empty is always fine.
 *
 * @param {{
 *   holder: HTMLElement,
 *   find: (text: string) => Promise<Array<{ customerId: string, number: string, name: string, phone: string | null }>>,
 *   onChange: () => void,          the sale on the screen is another one now
 * }} options
 */
export function customerBox({ holder, find, onChange }) {
  const name = el('input', { type: 'text', maxlength: 120, autocomplete: 'off', placeholder: 'Name, telephone or customer ID', oninput: typed });
  const phone = el('input', { type: 'tel', maxlength: 40, autocomplete: 'off', oninput: onChange });
  const found = el('div', { 'aria-live': 'polite' });
  let chosen = null;
  let asked = 0;
  let timer;

  const isName = () => HAS_LETTER.test(name.value) && !NUMBER.test(name.value.trim());

  function typed() {
    onChange();
    clearTimeout(timer);
    const mine = (asked += 1);
    suggest([]);
    if (!name.value.trim()) return;
    timer = setTimeout(async () => {
      // Without an answer somebody new can still be typed in.
      let why = '';
      const customers = await find(name.value).catch((error) => {
        if (error.status === 429) why = error.message;
        return [];
      });
      if (mine !== asked) return;
      suggest(customers);
      if (why) fill(found, el('p', null, why));
    }, WAIT_MS);
  }

  function suggest(customers) {
    // Moving the telephone would take the cursor out of it while somebody types there.
    const list = customers.map((each) => el('button', { type: 'button', onclick: () => choose(each) }, [each.name, each.number, each.phone].filter(Boolean).join(' · ')));
    fill(found, list.length > 0 && [el('p', null, 'Been here before? Choose:'), list]);
    if (!isName()) more.remove();
    else if (!more.isConnected) holder.append(more);
  }

  const more = el('div', null,
    el('label', null, 'Telephone (optional)', phone),
    el('p', null, 'New customer: they get an ID when you press Sell.'));

  function choose(customer) {
    chosen = customer;
    asked += 1;
    onChange();
    const off = el('button', { type: 'button', onclick: () => { clear(); onChange(); name.focus(); } }, 'Take the customer off');
    fill(holder, el('p', null, 'Customer: ', el('strong', null, `${customer.name}, ${customer.number}`)), off);
    off.focus();
  }

  function clear() {
    chosen = null;
    asked += 1;
    clearTimeout(timer);
    name.value = phone.value = '';
    fill(found);
    fill(holder, el('label', null, 'Customer (optional)', name), found);
  }
  clear();

  return {
    clear,
    /** For the till server; null when nobody is named. Throws when it can't be told who is meant. */
    value() {
      if (chosen) return { customerId: chosen.customerId };
      if (!name.value.trim()) return null;
      if (!isName()) throw new Error('Choose the customer from the list, type their name, or empty the Customer box.');
      return { fullName: name.value.trim(), phone: phone.value.trim() || null };
    },
  };
}
