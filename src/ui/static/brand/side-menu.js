/**
 * The till's side menu in the new look, like a video site's guide menu: the
 * menu button folds it between the full menu and a slim icon strip; sections
 * fold with a chevron; long sections show three tabs and "Show N more"; the
 * open tab is marked with aria-current="page". The fold and section choices
 * are remembered per user on this till (localStorage "till-menu:<userId>").
 * On narrow screens (NARROW) the full menu lies over the page instead of beside
 * it: it starts folded, closes on a tab, a tap outside it or Escape, and opening
 * it there is not remembered.
 *
 * It owns no till behaviour. The till's existing buttons (Find sale, Unconfirmed
 * MoMo, Sales report, Manage, Discount limit, Log out) are moved into the menu
 * as they are, with their ids, listeners and hidden state, so app.js still
 * decides who sees them and the server still refuses what a role may not do.
 * New tabs either open an existing dialog the same way (Manage, then scroll
 * to the right form) or show a page. Pages with the office's data (tabs/) load
 * when somebody opens them. Pages for work the till cannot do yet say so plainly
 * and hold no controls.
 *
 * Layout ideas only, no code copied: 21st.dev "Sidebar Nav Group" and
 * "Collapsible sidebar" (grouped, foldable sections).
 * Motion: the framework-free build of Framer Motion (vendor/motion.js, MIT),
 * used for the fold and button presses; skipped when it is missing or when
 * the device asks for reduced motion.
 */
import { syncText } from '../tabs/sync-text.js';

const ALL = ['cashier', 'manager', 'admin'];
const MANAGERS = ['manager', 'admin'];
const ADMINS = ['admin'];

export const ICONS = {
  sell: '<path d="M3 4h2l2.4 11h11l2-8H6.2"/><circle cx="9" cy="19" r="1.4"/><circle cx="17" cy="19" r="1.4"/>',
  find: '<circle cx="11" cy="11" r="6"/><path d="m20 20-4.2-4.2"/>',
  customers: '<circle cx="9" cy="8" r="3.2"/><path d="M3 20c0-3.3 2.7-6 6-6s6 2.7 6 6"/><path d="M16 4.5a3 3 0 0 1 0 6M21 20c0-2.6-1.6-4.8-4-5.6"/>',
  hire: '<rect x="3" y="5" width="18" height="15" rx="2"/><path d="M3 10h18M8 3v4M16 3v4M8 14h3M8 17h6"/>',
  payroll: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="11" r="2.2"/><path d="M5.5 16.5c.6-1.6 2-2.4 3.5-2.4s2.9.8 3.5 2.4M15 10h3M15 13h3"/>',
  products: '<path d="M12 3 3.5 7.5v9L12 21l8.5-4.5v-9z"/><path d="M3.5 7.5 12 12l8.5-4.5M12 12v9"/>',
  goods: '<path d="M2 6h11v10H2zM13 9h4l3 3.5V16h-7z"/><circle cx="6" cy="18" r="1.6"/><circle cx="16.5" cy="18" r="1.6"/>',
  suppliers: '<path d="M3 21V9l6-4v4l6-4v4l6-4v16z"/><path d="M7 14h2M12 14h2M17 14h1"/>',
  history: '<path d="M3 12a9 9 0 1 0 2.6-6.4L3 8"/><path d="M3 3v5h5M12 7v5l3.5 2"/>',
  cashup: '<rect x="2.5" y="6" width="19" height="12" rx="2"/><circle cx="12" cy="12" r="2.6"/><path d="M6 9.5v5M18 9.5v5"/>',
  momo: '<rect x="6.5" y="2.5" width="11" height="19" rx="2"/><path d="M10.5 18.5h3"/>',
  reports: '<path d="M4 20V10M10 20V4M16 20v-7M21 20H3"/>',
  activity: '<path d="M8 6h13M8 12h13M8 18h13"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/>',
  staff: '<circle cx="8" cy="14" r="4"/><path d="m11 11 9-9M17 5l2.5 2.5M15 7l2 2"/>',
  tills: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5.3 5.3l2.1 2.1M16.6 16.6l2.1 2.1M5.3 18.7l2.1-2.1M16.6 7.4l2.1-2.1"/>',
  discount: '<path d="M19 5 5 19"/><circle cx="7" cy="7" r="2.5"/><circle cx="17" cy="17" r="2.5"/>',
  backups: '<path d="M7 18a5 5 0 1 1 1-9.9A6 6 0 0 1 19.5 10 4 4 0 0 1 18 18z"/><path d="M12 11v6M9.5 13.5 12 11l2.5 2.5"/>',
  import: '<path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z"/><path d="M14 3v6h6M12 18v-6M9 15l3 3 3-3"/>',
  logout: '<path d="M15 4h3a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3M10 16l-4-4 4-4M6 12h11"/>',
  chevron: '<path d="m6 9 6 6 6-6"/>',
  sync: '<path d="M20 11a8 8 0 0 0-14.5-3.6L3 10M4 13a8 8 0 0 0 14.5 3.6L21 14"/><path d="M3 5v5h5M21 19v-5h-5"/>',
};

/**
 * The menu, in order. Each tab either shows a page (page), is one of the
 * till's own buttons moved here (button), or opens Manage at a form (manage).
 */
export const SECTIONS = [
  {
    id: 'top',
    title: null,
    items: [
      { key: 'sell', label: 'Sell', short: 'Sell', icon: 'sell', roles: ALL, page: 'sell' },
      { key: 'find', label: 'Find sale & refunds', short: 'Find', icon: 'find', roles: ALL, button: 'find-sale' },
      { key: 'customers', label: 'Customers', short: 'Customers', icon: 'customers', roles: ALL, page: 'customers' },
      { key: 'hire', label: 'Hire purchase', short: 'Hire', icon: 'hire', roles: MANAGERS, page: 'hire' },
      { key: 'payroll', label: 'Payroll deductions', short: 'Payroll', icon: 'payroll', roles: MANAGERS, page: 'payroll' },
    ],
  },
  {
    id: 'stock',
    title: 'Stock',
    items: [
      { key: 'products', label: 'Products', icon: 'products', roles: MANAGERS, button: 'manage', target: 'product-form' },
      { key: 'goods', label: 'Goods received', icon: 'goods', roles: MANAGERS, manage: 'stock-form' },
      { key: 'suppliers', label: 'Suppliers', icon: 'suppliers', roles: MANAGERS, page: 'suppliers' },
    ],
  },
  {
    id: 'records',
    title: 'Records',
    items: [
      { key: 'history', label: 'Sales history', icon: 'history', roles: ALL, page: 'history' },
      { key: 'cashup', label: 'Cash-up & Z-reports', icon: 'cashup', roles: ALL, page: 'cashup' },
      { key: 'momo', label: 'Unconfirmed MoMo', icon: 'momo', roles: ALL, button: 'momo-pending', badge: 'momo' },
      { key: 'reports', label: 'Reports', icon: 'reports', roles: MANAGERS, button: 'sales-report' },
      { key: 'activity', label: 'Activity log', icon: 'activity', roles: MANAGERS, page: 'activity' },
    ],
  },
  {
    id: 'admin',
    title: 'Admin',
    items: [
      { key: 'staff', label: 'Staff & PINs', icon: 'staff', roles: ADMINS, manage: 'staff-form', badge: 'staff' },
      { key: 'tills', label: 'Tills & devices', icon: 'tills', roles: ADMINS, page: 'tills' },
      // Managers keep the two limits they can change today.
      { key: 'settings', label: 'Settings', icon: 'settings', roles: MANAGERS, page: 'settings' },
      { key: 'discount', label: 'Discount limit', icon: 'discount', roles: MANAGERS, button: 'discount-limit' },
      { key: 'backups', label: 'Backups', icon: 'backups', roles: ADMINS, manage: 'backup-section' },
      { key: 'import', label: 'Data import', icon: 'import', roles: ADMINS, manage: 'import-section' },
    ],
  },
];

const SHOWN_BEFORE_MORE = 3;

/** Too narrow for the open menu to stand beside the page. The styles follow the class set here. */
const NARROW = '(max-width: 767.98px)';

/** The sections and tabs a role sees, with what shows before "Show N more". */
export function menuFor(role, state) {
  const who = ALL.includes(role) ? role : 'cashier';
  const more = (state && state.more) || {};
  const closed = (state && state.closed) || {};
  const out = [];
  for (const section of SECTIONS) {
    const items = section.items.filter((item) => item.roles.includes(who));
    if (items.length === 0) continue;
    const limit = section.title && !more[section.id] ? SHOWN_BEFORE_MORE : items.length;
    const shown = items.slice(0, limit);
    out.push({ id: section.id, title: section.title, items, shown, hiddenCount: items.length - shown.length, open: !closed[section.id] });
  }
  return out;
}

/** Read a saved menu state, keeping only known keys and true/false values. */
export function readMenuState(raw) {
  const empty = { folded: false, closed: {}, more: {} };
  if (typeof raw !== 'string' || raw === '') return empty;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return empty;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return empty;
  const ids = new Set(SECTIONS.map((s) => s.id));
  const flags = (value) => {
    const result = {};
    if (value && typeof value === 'object') for (const [key, on] of Object.entries(value)) if (ids.has(key) && typeof on === 'boolean') result[key] = on;
    return result;
  };
  return { folded: parsed.folded === true, closed: flags(parsed.closed), more: flags(parsed.more) };
}

/** First letters of the first two names, upper case. */
export function initials(name) {
  return String(name ?? '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((word) => word[0].toUpperCase())
    .join('');
}

/* ------------------------------------------------------------------ pages */

/** Pages with the office's data, in tabs/. "sync" opens from the "Last synced" line at the foot of the menu. */
const OFFICE_PAGES = new Set(['customers', 'hire', 'payroll', 'sync']);
const SYNC_ASKED_EVERY_MS = 60_000;

const NOT_YET = 'Not available in the till yet';
const PAGES = {
  suppliers: { title: 'Suppliers', text: 'Supplier details are kept on paper for now.' },
  history: { title: 'Sales history', text: 'To look up one sale, use Find sale & refunds. Managers can list sales in Reports.' },
  activity: { title: 'Activity log', text: 'The till records changes, but there is no screen to read them here yet.' },
  tills: { title: 'Tills & devices', text: 'A new till is paired once from its own login screen by an admin.' },
};

function escapeText(text) {
  return String(text).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function pageHtml(key) {
  if (key === 'cashup') {
    return `<h1>Cash-up & Z-reports</h1>
      <p>Open and close the shift with the buttons in the banner at the top right. Closing the shift asks for the cash count, then shows the Z-report.</p>
      <div class="till-page-actions">
        <button type="button" data-proxy="close-shift">Close shift and count cash</button>
        <button type="button" data-proxy="last-z">Last Z-report</button>
      </div>`;
  }
  if (key === 'settings') {
    return `<h1>Settings</h1>
      <p>Limits that managers and admins can change. The till checks each change on the server.</p>
      <div class="till-page-actions">
        <button type="button" data-manage="cash-limit-form">Cash-up limit</button>
        <button type="button" data-proxy="discount-limit">Discount limit</button>
      </div>`;
  }
  const page = PAGES[key];
  let html = `<h1>${escapeText(page.title)}</h1>
    <div class="till-notice" role="status"><strong>${NOT_YET}</strong> — keep using the paper forms.</div>`;
  if (page.text) html += `<p class="till-muted">${escapeText(page.text)}</p>`;
  return html;
}

/* ------------------------------------------------------------------ motion */

function motion(doc) {
  const M = doc.defaultView && doc.defaultView.Motion;
  const reduce = doc.defaultView && doc.defaultView.matchMedia && doc.defaultView.matchMedia('(prefers-reduced-motion: reduce)').matches;
  return M && !reduce ? M : null;
}

const PRESSABLE = '.till-tab, .till-section-head, .till-more, .brand-menu-button, .till-page-actions button, #checkout, .product:not(.out-of-stock), #cart button';

/** Press feedback (like Framer Motion's whileTap): a quick scale down, a spring back. */
function wirePress(doc) {
  const pressed = new Set();
  doc.addEventListener('pointerdown', (event) => {
    const M = motion(doc);
    const target = event.target instanceof doc.defaultView.Element ? event.target.closest(PRESSABLE) : null;
    if (!M || !target || target.disabled) return;
    pressed.add(target);
    M.animate(target, { scale: 0.97 }, { duration: 0.08, ease: 'easeOut' });
  });
  const release = () => {
    const M = motion(doc);
    for (const target of pressed) {
      if (M) {
        M.animate(target, { scale: 1 }, { type: 'spring', stiffness: 500, damping: 25 }).then(() => (target.style.transform = ''));
      } else target.style.transform = '';
    }
    pressed.clear();
  };
  for (const type of ['pointerup', 'pointercancel', 'pointerleave', 'dragstart']) doc.addEventListener(type, release, true);
}

/* -------------------------------------------------------------------- mount */

function readUser(win) {
  try {
    const user = JSON.parse(win.sessionStorage.getItem('till-user') ?? 'null');
    return user && typeof user.fullName === 'string' ? user : null;
  } catch {
    return null;
  }
}

/** Build the menu around the till's own buttons and keep it in step with the logged-in user. */
export function mountMenu(doc, { menuButton, details, onUser }) {
  const win = doc.defaultView;
  const tillView = doc.getElementById('till-view');
  const main = tillView && tillView.querySelector('main');
  if (!tillView || !main || doc.querySelector('nav.till-menu')) return;

  const nav = doc.createElement('nav');
  nav.className = 'till-menu';
  nav.id = 'till-menu';
  nav.setAttribute('aria-label', 'Main menu');
  doc.body.append(nav);
  const page = doc.createElement('section');
  page.className = 'till-page';
  page.hidden = true;
  tillView.append(page);

  const svg = (name) =>
    `<svg class="till-icon" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</svg>`;
  // The short label (folded strip) is drawn by CSS from data-short, so a tab's text
  // and accessible name stay its full label in both states.
  const tabInner = (item, labelClass = 'till-tab-label') =>
    `${svg(item.icon)}<span class="${labelClass}" data-short="${escapeText(item.short ?? item.label)}">${escapeText(item.label)}</span>`;

  // The till's own buttons, moved here once and re-attached on every render.
  const moved = {};
  for (const section of SECTIONS) {
    for (const item of section.items) {
      if (!item.button) continue;
      const button = doc.getElementById(item.button);
      if (!button) continue;
      button.classList.add('till-tab');
      button.innerHTML = tabInner(item);
      button.setAttribute('aria-label', item.label);
      moved[item.key] = button;
    }
  }
  const logout = doc.getElementById('logout');
  if (logout) {
    logout.classList.add('till-tab', 'till-logout');
    logout.innerHTML = tabInner({ icon: 'logout', label: 'Log out' }, 'till-foot-label');
    logout.setAttribute('aria-label', 'Log out');
  }
  const cashierName = doc.getElementById('cashier-name');

  // A tab that opens Manage scrolls it to its form once the dialog is open.
  const openManageAt = (formId) => {
    const manage = doc.getElementById('manage');
    if (!manage) return;
    if (!doc.getElementById('manage-dialog')?.open) manage.click();
    win.requestAnimationFrame(() => doc.getElementById(formId)?.scrollIntoView({ block: 'start' }));
  };
  moved.products?.addEventListener('click', () => win.requestAnimationFrame(() => doc.getElementById('product-form')?.scrollIntoView({ block: 'start' })));

  let user = null;
  let state = readMenuState(null);
  let current = 'sell';
  // On a narrow screen `openOver` says whether the menu is open; `state.folded` stays the wide screen's choice.
  const narrow = win.matchMedia(NARROW);
  let openOver = false;
  const isFolded = () => (narrow.matches ? !openOver : state.folded);
  const badges = {};
  let syncStatus = null;
  let syncLine = null;

  const storageKey = () => `till-menu:${user ? user.userId : '*'}`;
  const loadState = () => {
    const own = win.localStorage.getItem(storageKey());
    const raw = own ?? win.localStorage.getItem('till-menu:*');
    state = readMenuState(raw);
    // No saved choice yet: fold on narrow screens, as the guide menu does.
    if (own === null && !(raw && raw.includes('"folded"'))) state.folded = win.innerWidth < 1200;
  };
  const saveState = () => {
    try {
      win.localStorage.setItem(storageKey(), JSON.stringify(state));
    } catch {
      // Storage full or blocked: the menu still works, it just will not remember.
    }
  };

  const badgeHtml = (item) => {
    const count = item.badge ? badges[item.badge] : 0;
    return count ? `<span class="till-badge" aria-hidden="true">${count}</span>` : '';
  };

  /** A stable name for a menu control, so focus can return to its replacement. */
  const focusKey = (el) => {
    if (!el || !nav.contains(el)) return null;
    for (const attr of ['section', 'more', 'page', 'manage']) {
      if (el.dataset?.[attr]) return `[data-${attr}="${el.dataset[attr]}"]`;
    }
    return el.id ? `#${el.id}` : null;
  };

  // Original till buttons a closed, folded or hidden section leaves out stay in
  // the page (hidden), so code that finds them by id, such as Manage, still works.
  const spare = doc.createElement('div');
  spare.hidden = true;
  spare.className = 'till-menu-spare';

  function render() {
    const refocus = focusKey(doc.activeElement);
    const folded = isFolded();
    const sections = menuFor(user ? user.role : 'cashier', state);
    const listItem = (item) => {
      const li = doc.createElement('li');
      const isCurrent = item.page && item.page === current;
      let button = moved[item.key];
      if (!button) {
        button = doc.createElement('button');
        button.type = 'button';
        button.className = 'till-tab';
        if (item.page) button.dataset.page = item.page;
        if (item.manage) button.dataset.manage = item.manage;
        button.innerHTML = tabInner(item);
        button.setAttribute('aria-label', item.label);
      }
      button.querySelector('.till-badge')?.remove();
      button.insertAdjacentHTML('beforeend', badgeHtml(item));
      button.classList.toggle('is-current', Boolean(isCurrent));
      if (isCurrent) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
      li.append(button);
      return li;
    };

    const scroll = doc.createElement('div');
    scroll.className = 'till-menu-scroll';
    for (const section of sections) {
      // Folded to icons: the top section only.
      if (folded && section.title) continue;
      if (!section.title) {
        const ul = doc.createElement('ul');
        ul.className = 'till-section till-section-top';
        for (const item of section.items) ul.append(listItem(item));
        scroll.append(ul);
        continue;
      }
      const wrap = doc.createElement('section');
      wrap.className = 'till-section';
      const heading = doc.createElement('h2');
      heading.innerHTML = `<button type="button" class="till-section-head" aria-expanded="${section.open}" data-section="${section.id}">${escapeText(section.title)}${svg('chevron')}</button>`;
      wrap.append(heading);
      if (section.open) {
        const ul = doc.createElement('ul');
        for (const item of section.items) {
          const li = listItem(item);
          if (!section.shown.includes(item)) li.hidden = true;
          ul.append(li);
        }
        const extra = section.items.length - SHOWN_BEFORE_MORE;
        if (extra > 0) {
          const li = doc.createElement('li');
          const more = Boolean(state.more[section.id]);
          li.innerHTML = `<button type="button" class="till-more" data-more="${section.id}" aria-expanded="${more}">${svg('chevron')}<span>${more ? 'Show less' : `Show ${extra} more`}</span></button>`;
          ul.append(li);
        }
        wrap.append(ul);
      }
      scroll.append(wrap);
    }

    const foot = doc.createElement('div');
    foot.className = 'till-menu-foot';
    const who = doc.createElement('div');
    who.className = 'till-menu-who';
    const avatar = doc.createElement('span');
    avatar.className = 'brand-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = user ? initials(user.fullName) : '';
    const text = doc.createElement('span');
    const strong = doc.createElement('strong');
    if (cashierName) strong.append(cashierName);
    const role = doc.createElement('span');
    role.className = 'till-menu-role';
    role.textContent = user ? { cashier: 'Cashier', manager: 'Manager', admin: 'Admin' }[user.role] ?? '' : '';
    text.append(strong, role);
    who.append(avatar, text);
    foot.append(who);
    // Managers can open what the office hasn't got yet; everybody else only reads the line.
    syncLine = doc.createElement(user && MANAGERS.includes(user.role) ? 'button' : 'p');
    syncLine.className = `till-tab till-sync${current === 'sync' ? ' is-current' : ''}`;
    if (syncLine.localName === 'button') {
      syncLine.type = 'button';
      syncLine.dataset.page = 'sync';
    }
    foot.append(syncLine);
    showSync();
    if (logout) foot.append(logout);
    if (details && (details.address || details.phone)) {
      const address = doc.createElement('p');
      address.className = 'till-menu-address';
      address.textContent = [details.address, details.phone].filter(Boolean).join(' · ');
      foot.append(address);
    }
    scroll.append(foot);

    const placed = new Set(scroll.querySelectorAll('button'));
    for (const button of Object.values(moved)) {
      if (!placed.has(button)) spare.append(button);
    }
    nav.replaceChildren(scroll, spare);
    if (refocus) {
      nav.querySelector(refocus)?.focus();
      // Folded away with its section: the menu button brings it back.
      if (!nav.contains(doc.activeElement)) menuButton.focus();
    }
    doc.body.classList.toggle('till-menu-folded', folded);
    doc.body.classList.toggle('till-menu-over', openOver);
    // The page under the open menu takes no taps and no keyboard focus.
    tillView.inert = openOver;
    menuButton.setAttribute('aria-expanded', String(!folded));
    showPage();
  }

  // The page with the office's data that is open now, and how often one was opened: an
  // answer that comes when somebody has left the page, or logged out, is dropped.
  let openPage = null;
  let opened = 0;
  function closePage() {
    openPage = null;
    opened += 1;
    page.replaceChildren();
  }

  function showPage() {
    doc.body.dataset.tillPage = current;
    const onSale = current === 'sell';
    const isOffice = OFFICE_PAGES.has(current);
    main.hidden = !onSale;
    page.hidden = onSale;
    page.classList.toggle('office-parts', isOffice);
    page.setAttribute('aria-live', isOffice ? 'off' : 'polite');
    // The menu draws itself again often. What somebody is typing on a page has to stay.
    if (isOffice && openPage === current) return;
    closePage();
    if (onSale) return;
    if (isOffice) return openOfficePage();
    page.innerHTML = pageHtml(current);
    // A page's real buttons show only when the button they stand for is usable.
    for (const proxy of page.querySelectorAll('[data-proxy]')) {
      const original = doc.getElementById(proxy.dataset.proxy);
      proxy.hidden = !original || original.hidden;
    }
  }

  async function openOfficePage() {
    openPage = current;
    const mine = opened;
    const isOpen = () => mine === opened;
    try {
      const { openTab } = await import('../tabs/tabs.js');
      if (isOpen()) await openTab(openPage, page, { user, isOpen, showSync });
    } catch {
      if (isOpen()) page.textContent = 'The till server does not answer. Try again in a moment.';
    }
  }

  /** The line that says when the shop's records last reached the office. */
  function showSync(status = syncStatus) {
    syncStatus = status;
    if (!syncLine) return;
    syncLine.hidden = !status;
    if (!status) return;
    const { text, short, late } = syncText(status, new Date());
    syncLine.innerHTML = `${svg('sync')}<span class="till-tab-label" data-short="${escapeText(short)}">${escapeText(text)}</span>`;
    syncLine.classList.toggle('is-late', late);
  }

  async function refreshSync() {
    if (!user) return;
    // Without an answer the last known time stays, and gets old by itself.
    showSync(await ask('/api/shop/status').catch(() => syncStatus));
  }

  /** Fold or unfold, with a spring when motion is allowed (Framer Motion's spring, stiffness 400, damping 40). */
  // Pressed again mid-fold: stop the running animation and start from where it is.
  let folding = [];
  let foldRun = 0;
  function setFolded(folded) {
    const from = nav.getBoundingClientRect().width;
    for (const animation of folding) animation.stop?.();
    folding = [];
    nav.style.width = '';
    tillView.style.paddingLeft = '';
    if (narrow.matches) openOver = !folded;
    else {
      state.folded = folded;
      saveState();
    }
    render();
    const M = motion(doc);
    if (!M) return;
    // Measured with no inline width left over, so this is the width the CSS asks for.
    const to = nav.getBoundingClientRect().width;
    const run = (foldRun += 1);
    const spring = { type: 'spring', stiffness: 400, damping: 40 };
    const clear = () => {
      if (run !== foldRun) return;
      nav.style.width = '';
      tillView.style.paddingLeft = '';
    };
    nav.style.width = `${from}px`;
    folding = [M.animate(nav, { width: `${to}px` }, spring)];
    if (!narrow.matches) {
      tillView.style.paddingLeft = `${from}px`;
      folding.push(M.animate(tillView, { paddingLeft: `${to}px` }, spring));
    }
    Promise.all(folding).then(clear, clear);
  }

  /** Asks the till server something, as this till and whoever is logged in. */
  async function ask(path) {
    const headers = {};
    const token = win.sessionStorage.getItem('till-token');
    const device = win.localStorage.getItem('till-device');
    if (token) headers.authorization = `Bearer ${token}`;
    if (device) headers['x-till-device'] = device;
    const response = await win.fetch(path, { headers });
    if (!response.ok) throw new Error(`${path}: ${response.status}`);
    return response.json();
  }

  async function refreshBadges() {
    if (!user) return;
    if (user.role === 'admin') {
      try {
        const users = await (await win.fetch('/api/users')).json();
        badges.staff = Array.isArray(users) ? users.length : 0;
      } catch {
        badges.staff = 0;
      }
    }
    const rows = await ask('/api/payments/unconfirmed').catch(() => []);
    badges.momo = Array.isArray(rows) ? rows.length : 0;
    render();
  }

  menuButton.addEventListener('click', () => setFolded(!isFolded()));
  // Over the page, a tab or a tap outside also puts the menu away. In the capture
  // phase, so it is folded before a tab opens its dialog: closing the dialog then
  // returns the focus to something still on the screen.
  doc.addEventListener(
    'click',
    (event) => {
      if (!openOver || menuButton.contains(event.target)) return;
      if (!nav.contains(event.target) || event.target.closest('.till-tab')) setFolded(true);
    },
    true,
  );
  doc.addEventListener(
    'keydown',
    (event) => {
      if (!openOver || event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      setFolded(true);
      menuButton.focus();
    },
    true,
  );
  narrow.addEventListener('change', () => {
    openOver = false;
    if (user) render();
  });
  nav.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.section) {
      state.closed[target.dataset.section] = target.getAttribute('aria-expanded') === 'true';
      saveState();
      render();
      return;
    }
    if (target.dataset.more) {
      state.more[target.dataset.more] = !state.more[target.dataset.more];
      saveState();
      render();
      return;
    }
    if (target.dataset.manage) openManageAt(target.dataset.manage);
    if (target.dataset.page) {
      current = target.dataset.page;
      closePage(); // The open tab pressed again: ask again.
      render();
      if (current === 'sell') doc.getElementById('product-search')?.focus();
    }
  });
  page.addEventListener('click', (event) => {
    const target = event.target.closest('button');
    if (!target) return;
    if (target.dataset.proxy) doc.getElementById(target.dataset.proxy)?.click();
    if (target.dataset.manage) openManageAt(target.dataset.manage);
  });
  for (const id of ['momo-dialog', 'receipt']) doc.getElementById(id)?.addEventListener('close', () => refreshBadges());

  // Follow log in and log out: the till view shows only for a logged-in user.
  const sync = () => {
    const visible = !tillView.hidden;
    user = visible ? readUser(win) : null;
    onUser(user);
    if (visible) {
      loadState();
      openOver = false;
      current = 'sell';
      render();
      refreshBadges();
      refreshSync();
    } else closePage();
  };
  new win.MutationObserver(sync).observe(tillView, { attributes: true, attributeFilter: ['hidden'] });
  win.setInterval(refreshSync, SYNC_ASKED_EVERY_MS);
  wirePress(doc);
  sync();
}
