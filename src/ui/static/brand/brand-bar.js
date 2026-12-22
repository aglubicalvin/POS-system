/**
 * The shop's brand in the new till look: a banner across the top of the till
 * (menu button, logo slot, the scan box in the middle, the shift and the
 * user's initials at the right), the brand panel on the login screen, and the
 * logo on the on-screen receipt. It also starts the side menu (side-menu.js).
 *
 * Reusable: any page that loads brand/tokens.css and brand/brand.css and calls
 * mountBrand() gets the same banner and logo slot. In the till, ui-switch.js adds
 * these files to the page only when the new look is on, so with the look off
 * nothing here runs and no brand file is fetched.
 *
 * Configuration lives in brand/brand.json, which an admin may edit:
 *   shopName, tagline, address, phone   text (each cut to a safe length)
 *   logo      the full logo, a .svg or .png inside brand/, e.g. "brand/logo-full.png"
 *   logoMark  the S+ mark alone, same rules (not shown yet; kept for small spaces)
 * Empty, invalid or missing logo: a "Your logo" placeholder shows. The logo is
 * shown as supplied: fixed height, its own shape, never recoloured.
 */
import { initials, mountMenu } from './side-menu.js';

export const DEFAULT_SHOP_NAME = 'Business Store';
const MAX_NAME = 48;
const LOGO_PATH = /^brand\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.(?:svg|png)$/;

/** Turn whatever brand.json holds into a safe { shopName, logo } (logo null = placeholder). */
export function readBrand(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const name = typeof config.shopName === 'string' ? config.shopName.trim() : '';
  const logo = typeof config.logo === 'string' && LOGO_PATH.test(config.logo) ? config.logo : null;
  return { shopName: name ? name.slice(0, MAX_NAME) : DEFAULT_SHOP_NAME, logo };
}

/** The shop's contact lines from brand.json: plain text, trimmed, at most 120 characters, '' when absent. */
export function readShopDetails(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const text = (key) => (typeof config[key] === 'string' ? config[key].trim().slice(0, 120) : '');
  return { tagline: text('tagline'), address: text('address'), phone: text('phone') };
}

/** The logo slot: the logo image, or the placeholder if there is none or it fails to load. */
function logoSlot(doc, logo, shopName) {
  const placeholder = () => {
    const box = doc.createElement('span');
    box.className = 'brand-logo-placeholder';
    box.textContent = 'Your logo';
    return box;
  };
  if (!logo) return placeholder();
  const img = doc.createElement('img');
  img.className = 'brand-logo';
  img.src = logo;
  img.alt = `${shopName} logo`;
  img.addEventListener('error', () => img.replaceWith(placeholder()), { once: true });
  return img;
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

const MENU_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg>';

/** Add the banner, the login brand panel, the receipt logo and the side menu (once). */
export function mountBrand(doc, brand, details = { tagline: '', address: '', phone: '' }) {
  if (doc.querySelector('.brand-bar')) return;
  const bar = el(doc, 'div', 'brand-bar');
  const menuButton = el(doc, 'button', 'brand-menu-button');
  menuButton.type = 'button';
  menuButton.setAttribute('aria-label', 'Main menu');
  menuButton.setAttribute('aria-controls', 'till-menu');
  menuButton.setAttribute('aria-expanded', 'true');
  menuButton.innerHTML = MENU_ICON;
  const home = el(doc, 'span', 'brand-home');
  home.append(logoSlot(doc, brand.logo, brand.shopName), el(doc, 'span', 'brand-shop-name', brand.shopName));
  const middle = el(doc, 'div', 'brand-bar-middle');
  const right = el(doc, 'div', 'brand-bar-right');
  const avatar = el(doc, 'span', 'brand-avatar');
  avatar.setAttribute('aria-hidden', 'true');
  bar.append(menuButton, home, middle, right, avatar);
  doc.body.prepend(bar);

  // The till's own controls move into the banner: same elements, same behaviour.
  const search = doc.getElementById('product-search-form');
  if (search) middle.append(search);
  for (const id of ['shift-status', 'open-shift', 'close-shift', 'last-z']) {
    const node = doc.getElementById(id);
    if (node) right.append(node);
  }

  const login = doc.getElementById('login-view');
  if (login) {
    const panel = el(doc, 'div', 'brand-login');
    const card = el(doc, 'div', 'brand-login-card');
    card.append(logoSlot(doc, brand.logo, brand.shopName));
    panel.append(card, el(doc, 'span', 'brand-shop-name', brand.shopName));
    if (details.tagline) panel.append(el(doc, 'p', 'brand-login-tagline', details.tagline));
    login.prepend(panel);
  }

  // The on-screen receipt gets the logo too (the printed receipt is unchanged).
  const receipt = doc.getElementById('receipt');
  if (receipt) {
    const head = el(doc, 'div', 'brand-receipt');
    head.append(logoSlot(doc, brand.logo, brand.shopName));
    receipt.prepend(head);
  }

  mountMenu(doc, {
    menuButton,
    details,
    onUser: (user) => {
      avatar.textContent = user ? initials(user.fullName) : '';
      avatar.title = user ? user.fullName : '';
    },
  });
}

/** How long the banner waits for brand/brand.json before mounting with the defaults. */
const BRAND_WAIT_MS = 3000;

async function start() {
  let raw = null;
  // The original header is hidden in the new look, so the banner must mount even
  // when the brand file never answers: give up after a short wait.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), BRAND_WAIT_MS);
  try {
    const response = await fetch('brand/brand.json', { cache: 'no-cache', signal: controller.signal });
    if (response.ok) raw = await response.json();
  } catch {
    // No config, not JSON or too slow: use the defaults and the placeholder logo.
  } finally {
    clearTimeout(timer);
  }
  mountBrand(document, readBrand(raw), readShopDetails(raw));
}

if (typeof document !== 'undefined' && document.documentElement.dataset.ui === 'new') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
