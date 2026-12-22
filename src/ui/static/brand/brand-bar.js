/**
 * The shop's brand in the new till look: a banner across the top of every
 * screen (logo slot and shop name) and the logo on the login screen.
 *
 * Reusable: any page that loads brand/tokens.css and brand/brand.css and calls
 * mountBrand() gets the same banner and logo slot. In the till, ui-switch.js adds
 * those files to the page only when the new look is on, so with the look off
 * nothing here runs and no brand file is fetched.
 *
 * Configuration lives in brand/brand.json, which an admin may edit:
 *   shopName  the name shown in the banner (cut to 48 characters)
 *   logo      a file in the brand/ folder, .svg or .png, e.g. "brand/logo.svg".
 *             Empty, invalid or missing: a "Your logo" placeholder shows.
 *
 * Layout reference (idea only, no code copied): 21st.dev "Login Card" by
 * Mohammad Shehadeh, MIT licence (github.com/MohammadShehadeh/hirael), for the
 * logo-over-title login heading.
 */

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

function shopName(doc, text) {
  const el = doc.createElement('span');
  el.className = 'brand-shop-name';
  el.textContent = text;
  return el;
}

/** Add the banner and the login logo to the page (once). */
export function mountBrand(doc, brand) {
  if (doc.querySelector('.brand-bar')) return;
  const bar = doc.createElement('div');
  bar.className = 'brand-bar';
  bar.append(logoSlot(doc, brand.logo, brand.shopName), shopName(doc, brand.shopName));
  doc.body.prepend(bar);

  const login = doc.getElementById('login-view');
  if (login) {
    const panel = doc.createElement('div');
    panel.className = 'brand-login';
    panel.append(logoSlot(doc, brand.logo, brand.shopName), shopName(doc, brand.shopName));
    login.prepend(panel);
  }

  // The on-screen receipt gets the logo too (the printed receipt is unchanged).
  const receipt = doc.getElementById('receipt');
  if (receipt) {
    const head = doc.createElement('div');
    head.className = 'brand-receipt';
    head.append(logoSlot(doc, brand.logo, brand.shopName));
    receipt.prepend(head);
  }
}

async function start() {
  let raw = null;
  try {
    const response = await fetch('brand/brand.json', { cache: 'no-cache' });
    if (response.ok) raw = await response.json();
  } catch {
    // No config or not JSON: use the defaults and the placeholder logo.
  }
  mountBrand(document, readBrand(raw));
}

if (typeof document !== 'undefined' && document.documentElement.dataset.ui === 'new') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
}
