import { ICONS } from '../brand/side-menu.js';
import { el } from '../shared/dom.js';

/** The office's tabs, in order. The database refuses what a role may not do; the menu only leaves it out. */
const TABS = [
  { hash: 'contracts', label: 'Hire purchase', short: 'Hire', icon: 'hire', also: ['contract', 'new'] },
  { hash: 'payroll', label: 'Payroll deductions', short: 'Payroll', icon: 'payroll' },
  { hash: 'customers', label: 'Customers', short: 'Customers', icon: 'customers', also: ['customer'] },
  { hash: 'settings', label: 'Settings', short: 'Settings', icon: 'settings', admin: true },
];

function icon(name) {
  const box = document.createElement('template');
  box.innerHTML = `<svg class="till-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  return box.content.firstChild;
}

const label = (text, short) => el('span', { class: 'till-tab-label', 'data-short': short }, text);

/**
 * The side menu: the till's look, the office's tabs. The banner's button folds it to a
 * strip of icons; on a phone it opens over the page.
 * @param {{ person: { name: string, role: string }, current: string, signOut: () => void }} now
 */
export function showMenu(nav, { person, current, signOut }) {
  const tabs = TABS.filter((tab) => !tab.admin || person.role === 'admin');
  const isCurrent = (tab) => tab.hash === current || tab.also?.includes(current);
  nav.replaceChildren(el('div', { class: 'till-menu-scroll' },
    el('ul', null, tabs.map((tab) => el('li', null,
      el('a', { class: `till-tab${isCurrent(tab) ? ' is-current' : ''}`, href: `#${tab.hash}`, 'aria-current': isCurrent(tab) && 'page' },
        icon(tab.icon), label(tab.label, tab.short))))),
    el('div', { class: 'till-menu-foot' },
      el('div', { class: 'till-menu-who' }, el('span', null, el('strong', null, person.name), person.role === 'admin' ? 'Admin' : 'Manager')),
      el('a', { class: 'till-tab', href: '/' }, icon('sell'), label('Back to the till', 'Till')),
      el('button', { type: 'button', class: 'till-tab till-logout', onclick: signOut }, icon('logout'), label('Sign out', 'Sign out')))));
}

/** The menu button in the banner. On a phone the menu starts closed, and closes after a choice. */
export function startMenuButton(button, nav) {
  const phone = matchMedia('(max-width: 640px)');
  const set = (folded) => {
    document.body.classList.toggle('till-menu-folded', folded);
    button.setAttribute('aria-expanded', String(!folded));
  };
  button.addEventListener('click', () => set(!document.body.classList.contains('till-menu-folded')));
  nav.addEventListener('click', () => phone.matches && set(true));
  document.addEventListener('keydown', (event) => event.key === 'Escape' && phone.matches && set(true));
  phone.addEventListener('change', () => set(phone.matches));
  set(phone.matches);
}
