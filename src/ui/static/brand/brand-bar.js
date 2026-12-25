/**
 * The brand in the new till look: a banner across the top of the till (menu
 * button, logo, the scan box in the middle, the shift and the user's initials at
 * the right), the brand panel on the login screen, and the logo and receipt lines
 * on the on-screen receipt. It also starts the side menu (side-menu.js).
 *
 * White-label: nothing here names a company. The till serves the active brand
 * pack (src/ui/static/brands/<id>/, chosen by the till's "brand" setting) as
 * /brand/brand.json, its colours as /brand/tokens.css and its logos under
 * /brand-pack/. A missing logo, or one that fails to load, shows a "Your logo"
 * placeholder. Logos are shown as supplied: fixed height, own shape.
 *
 * Reusable: any page that loads brand/brand.css and /brand/tokens.css and calls
 * mountBrand() gets the same banner and logo slot. In the till, ui-switch.js adds
 * these files only when the new look is on.
 */
import { initials, mountMenu } from './side-menu.js';

export const DEFAULT_SHOP_NAME = 'Business Store Till';
const MAX_NAME = 60;
const MAX_SHORT = 24;
const LOGO_URL = /^\/brand-pack\/[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.(?:png|jpe?g|webp)$/;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
const logoUrl = (value) => (typeof value === 'string' && LOGO_URL.test(value) ? value : null);

/** Turn whatever /brand/brand.json holds into a safe name and logo addresses (null = placeholder). */
export function readBrand(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const shopName = text(config.businessName, MAX_NAME) || DEFAULT_SHOP_NAME;
  return { shopName, shortName: text(config.shortName, MAX_SHORT) || shopName.slice(0, MAX_SHORT), logo: logoUrl(config.logoFull), logoMark: logoUrl(config.logoMark) };
}

/** The shop's contact and receipt lines: plain text, trimmed, '' when absent. */
export function readShopDetails(raw) {
  const config = raw && typeof raw === 'object' ? raw : {};
  const phones = Array.isArray(config.phones) ? config.phones.map((p) => text(p, 40)).filter(Boolean).slice(0, 3) : [];
  return {
    tagline: text(config.tagline, 120),
    address: text(config.address, 160),
    phone: phones.join(' / '),
    email: text(config.email, 120),
    receiptHeader: text(config.receiptHeader, 200),
    receiptFooter: text(config.receiptFooter, 200),
  };
}

function placeholder(doc) {
  const box = doc.createElement('span');
  box.className = 'brand-logo-placeholder';
  box.textContent = 'Your logo';
  return box;
}

/** The logo slot: the logo image, or the placeholder if there is none or it fails to load. */
function logoSlot(doc, logo, shopName) {
  if (!logo) return placeholder(doc);
  const img = doc.createElement('img');
  img.className = 'brand-logo';
  img.src = logo;
  img.alt = `${shopName} logo`;
  img.addEventListener('error', () => img.replaceWith(placeholder(doc)), { once: true });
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
export function mountBrand(doc, brand, details = readShopDetails(null)) {
  if (doc.querySelector('.brand-bar')) return;
  const bar = el(doc, 'div', 'brand-bar');
  const menuButton = el(doc, 'button', 'brand-menu-button');
  menuButton.type = 'button';
  menuButton.setAttribute('aria-label', 'Main menu');
  menuButton.setAttribute('aria-controls', 'till-menu');
  menuButton.setAttribute('aria-expanded', 'true');
  menuButton.innerHTML = MENU_ICON;
  const home = el(doc, 'span', 'brand-home');
  // The banner shows the full logo, or the square mark when there is no full logo.
  home.append(logoSlot(doc, brand.logo ?? brand.logoMark, brand.shopName), el(doc, 'span', 'brand-shop-name', brand.shopName));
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
    card.append(logoSlot(doc, brand.logoMark ?? brand.logo, brand.shopName));
    panel.append(card, el(doc, 'span', 'brand-shop-name', brand.shopName));
    if (details.tagline) panel.append(el(doc, 'p', 'brand-login-tagline', details.tagline));
    login.prepend(panel);
  }

  // The on-screen receipt gets the logo too (the printed receipt is unchanged).
  const receipt = doc.getElementById('receipt');
  if (receipt) {
    const head = el(doc, 'div', 'brand-receipt');
    head.append(logoSlot(doc, brand.logo ?? brand.logoMark, brand.shopName), el(doc, 'strong', 'brand-receipt-name', brand.shopName));
    const contact = [details.address, details.phone].filter(Boolean).join(' · ');
    if (contact) head.append(el(doc, 'span', 'brand-receipt-contact', contact));
    if (details.receiptHeader) head.append(el(doc, 'span', 'brand-receipt-header', details.receiptHeader));
    receipt.prepend(head);
    if (details.receiptFooter) {
      const foot = el(doc, 'p', 'brand-receipt-footer', details.receiptFooter);
      const payments = doc.getElementById('receipt-payments');
      if (payments) payments.after(foot);
      else receipt.append(foot);
    }
  }

  // The tab icon: the square mark.
  if (brand.logoMark) {
    const icon = doc.querySelector('link[rel="icon"]') ?? doc.head.appendChild(doc.createElement('link'));
    icon.setAttribute('rel', 'icon');
    icon.setAttribute('href', brand.logoMark);
  }

  // Folded menu: the banner shows the square mark in place of the full logo.
  if (brand.logo && brand.logoMark) {
    const swap = () => {
      const img = home.querySelector('img.brand-logo');
      if (!img) return;
      const want = doc.body.classList.contains('till-menu-folded') ? brand.logoMark : brand.logo;
      if (img.getAttribute('src') !== want) img.setAttribute('src', want);
      img.classList.toggle('brand-logo-mark', want === brand.logoMark);
    };
    new doc.defaultView.MutationObserver(swap).observe(doc.body, { attributes: true, attributeFilter: ['class'] });
    swap();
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
  // The banner and the menu must be there even when the brand file never answers:
  // give up after a short wait. Until then the till shows its original header.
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

async function startWhenReady() {
  if (typeof document === 'undefined' || document.documentElement.dataset.ui !== 'new') return;
  if (document.readyState === 'loading') await new Promise((ready) => document.addEventListener('DOMContentLoaded', ready, { once: true }));
  await start();
}

/** Done once the banner is on the page. A page without the new look never gets one. */
export const mounted = startWhenReady();
