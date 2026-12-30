/**
 * Till UI client. Thin by design: it shows the cart and asks the server to
 * price it (`/api/quote`); every rule that protects money (price changes,
 * discounts, approvals, stock, payments adding up) is enforced by the server.
 * All amounts are integer pesewas; text the cashier types is converted with
 * `parseGhs`, never through floating point.
 */
import { productList } from './manage/product-list.js';
import { staffList } from './manage/staff-list.js';
import { customerBox } from './sale-customer.js';
import { newId } from './shared/ids.js';

const money = (minor) =>
  `${minor < 0 ? '-' : ''}GHS ${Math.trunc(Math.abs(minor) / 100)}.${String(Math.abs(minor) % 100).padStart(2, '0')}`;

/** "12", "12.5" or "12.50" → 1250 pesewas; anything else → null. */
function parseGhs(text) {
  const match = /^\s*(\d+)(?:\.(\d{1,2}))?\s*$/.exec(String(text ?? ''));
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
}
const toGhsText = (minor) => (minor / 100).toFixed(2);

const PAYMENT_METHODS = [
  ['cash', 'Cash'],
  ['card', 'Card'],
  ['bank_transfer', 'Bank transfer'],
  ['momo_mtn', 'MTN MoMo'],
  ['momo_telecel', 'Telecel Cash'],
  ['momo_at', 'AT Money'],
];
const NEEDS_REFERENCE = new Set(['card', 'bank_transfer', 'momo_mtn', 'momo_telecel', 'momo_at']);
/** What the reference is, in the words on the slip or the customer's phone. */
const REFERENCE_HINT = {
  card: 'Approval code on the card slip',
  bank_transfer: "Bank's transaction reference",
  momo_mtn: 'Transaction ID from the MoMo message',
  momo_telecel: 'Transaction ID from the Telecel Cash message',
  momo_at: 'Transaction ID from the AT Money message',
};

const state = {
  token: sessionStorage.getItem('till-token'),
  user: JSON.parse(sessionStorage.getItem('till-user') ?? 'null'),
  users: [],
  /** The only form that Manage shows. Undefined: it shows all of them. */
  manageForm: undefined,
  products: [],
  /** productId -> { product, quantity, discount, overridePrice, overrideReason } (pesewas) */
  cart: new Map(),
  quote: null,
  /** [{ method, amount (text), reference, tendered (text, cash only) }] */
  payments: [],
  pendingApproval: null,
  /** The id of the delivery the till has not answered yet. */
  deliveryId: null,
  /** One idempotency key per cart: reused when the same cart is resent, new when it changes. */
  checkoutKey: null,
  checkoutFingerprint: null,
  checkoutInFlight: false,
  /** Key of a sale without an answer whose cart is on the screen, untouched. */
  openSaleOnScreen: null,
  /** The refund being filled in: { sale, kind, lines, total }. Null when there is none. */
  refund: null,
  refundInFlight: false,
  /** Counts the sales opened in Find sale: only the last one opened may be shown. */
  saleTurn: 0,
};

const $ = (id) => document.getElementById(id);
const escapeHtml = (text) =>
  String(text ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** This PC's till credential, given once when an admin paired it. */
const DEVICE_KEY = 'till-device';

const NO_ANSWER = 'The till server does not answer. Check that the server PC is on and connected.';

export async function api(path, options = {}) {
  const headers = { 'content-type': 'application/json' };
  if (state.token) headers.authorization = `Bearer ${state.token}`;
  const device = localStorage.getItem(DEVICE_KEY);
  if (device) headers['x-till-device'] = device;
  const response = await fetch(path, { ...options, headers }).catch((error) => {
    // The browser's own words for this are "Failed to fetch". A call given up on keeps its reason.
    throw error instanceof TypeError ? new Error(NO_ANSWER, { cause: error }) : error;
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    if (body.code === 'device_not_paired') showPairing();
    if (body.code === 'login_ended' && state.token) showLoginEnded(body.error);
    throw Object.assign(new Error(body.error ?? 'request failed'), { status: response.status, body });
  }
  return body;
}

/* ------------------------------------------------------------------ pairing */

function showPairing() {
  $('login-view').hidden = true;
  $('till-view').hidden = true;
  $('pair-view').hidden = false;
  api('/api/pair/admins')
    .then((admins) => {
      $('pair-admin').innerHTML = admins
        .map((a) => `<option value="${escapeHtml(a.userId)}">${escapeHtml(a.fullName)}</option>`)
        .join('');
      if (admins.length === 0) $('pair-error').textContent = 'No admin with a PIN exists yet: run the till setup first.';
    })
    .catch(() => {
      $('pair-error').textContent = 'Till server unreachable.';
    });
}

async function pairTill(event) {
  event.preventDefault();
  $('pair-error').textContent = '';
  try {
    const pairing = await api('/api/pair', {
      method: 'POST',
      body: JSON.stringify({ name: $('pair-name').value, adminId: $('pair-admin').value, pin: $('pair-pin').value }),
    });
    localStorage.setItem(DEVICE_KEY, pairing.credential);
    $('pair-pin').value = '';
    $('pair-view').hidden = true;
    showLogin();
  } catch (error) {
    $('pair-error').textContent = error.status === 429 ? 'Too many wrong PINs. Wait a few minutes.' : error.message;
  }
}

/* ------------------------------------------------------------- login/logout */

async function initSession() {
  if (!state.token || !state.user) return showLogin();
  try {
    await api('/api/products');
    await showTill();
  } catch {
    showLogin();
  }
}

/** An admin has ended this login. A window left open would lie over the login page. */
function showLoginEnded(why) {
  showLogin();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('login-error').textContent = why;
}

function showLogin() {
  state.token = null;
  state.user = null;
  sessionStorage.clear();
  $('login-view').hidden = false;
  $('pair-view').hidden = true;
  $('till-view').hidden = true;
  $('login-user').selectedIndex = 0;
  api('/api/users')
    .then((users) => {
      state.users = users;
      const picked = $('login-user').value;
      $('login-user').innerHTML = users
        .map((u) => `<option value="${escapeHtml(u.userId)}">${escapeHtml(u.fullName)} (${escapeHtml(u.role)})</option>`)
        .join('');
      // Somebody who has picked their name already keeps it. Their PIN would count as wrong for the first one.
      if (users.some((u) => u.userId === picked)) $('login-user').value = picked;
    })
    .catch((error) => {
      if (error.body?.code !== 'device_not_paired') $('login-error').textContent = 'Till server unreachable.';
    });
}

async function login(event) {
  event.preventDefault();
  $('login-error').textContent = '';
  try {
    const result = await api('/api/login', {
      method: 'POST',
      body: JSON.stringify({ userId: $('login-user').value, pin: $('login-pin').value }),
    });
    state.token = result.token;
    state.user = result.user;
    sessionStorage.setItem('till-token', result.token);
    sessionStorage.setItem('till-user', JSON.stringify(result.user));
    $('login-pin').value = '';
    await showTill();
  } catch (error) {
    const reason = error.body?.reason;
    $('login-error').textContent =
      reason === 'bad-pin'
        ? 'Wrong PIN.'
        : reason === 'locked'
          ? 'Locked — wait 15 minutes.'
          : reason === 'inactive'
            ? 'This person is turned off. An admin can turn them on under Staff & PINs.'
          : error.status === 429
            ? 'Too many wrong PINs on this till. Wait a few minutes.'
            : error.message;
  }
}

async function showTill() {
  $('login-view').hidden = true;
  $('till-view').hidden = false;
  $('cashier-name').textContent = state.user.fullName;
  renderManagementButtons();
  state.cart.clear();
  resetPayments();
  buyer.clear();
  renderCart();
  api('/api/shop/status').then(({ connected }) => ($('sale-customer').hidden = !connected)).catch(() => undefined);
  if (state.users.length === 0) state.users = await api('/api/users');
  await refreshProducts();
  await refreshShift();
  focusScan();
  // Still silent, or Sell is asking already: nothing to do here.
  if (!state.checkoutInFlight) settleOpenSales().catch(() => undefined);
}

/** Only buttons that work, and only for roles the server allows (it re-checks). */
function renderManagementButtons() {
  const role = state.user?.role;
  $('sales-report').hidden = !(role === 'manager' || role === 'admin');
  $('discount-limit').hidden = !(role === 'manager' || role === 'admin');
  $('manage').hidden = !(role === 'manager' || role === 'admin');
  $('momo-pending').hidden = false;
}

async function refreshShift() {
  const shift = await api('/api/shift');
  $('shift-status').textContent = shift.shiftId
    ? `Shift open ${new Date(shift.openedAt).toLocaleTimeString()}`
    : 'No open shift';
  $('open-shift').hidden = Boolean(shift.shiftId);
  $('close-shift').hidden = !shift.shiftId;
  state.lastClosedShiftId = shift.lastClosedShiftId;
  $('last-z').hidden = !shift.lastClosedShiftId;
}

/** Ghana cedi notes and coins, in pesewas. GHS 1 and 2 exist as notes and coins: count both together. */
const DENOMINATIONS = [
  [20000, 'GHS 200 note'],
  [10000, 'GHS 100 note'],
  [5000, 'GHS 50 note'],
  [2000, 'GHS 20 note'],
  [1000, 'GHS 10 note'],
  [500, 'GHS 5 note'],
  [200, 'GHS 2 (note or coin)'],
  [100, 'GHS 1 (note or coin)'],
  [50, '50 pesewas'],
  [20, '20 pesewas'],
  [10, '10 pesewas'],
  [5, '5 pesewas'],
  [1, '1 pesewa'],
];

/** Cash-up: the cashier counts the drawer by note and coin, blind; a big difference needs a manager. */
function closeShiftFlow() {
  $('cashup-rows').innerHTML = DENOMINATIONS.map(
    ([value, label]) =>
      `<tr data-value="${value}"><td>${label}</td><td><input class="cashup-count" type="number" min="0" step="1" value="" aria-label="How many ${label}" /></td><td class="cashup-amount"></td></tr>`,
  ).join('');
  $('cashup-note').value = '';
  $('cashup-approval').hidden = true;
  $('cashup-error').textContent = '';
  updateCashupTotal();
  $('cashup-dialog').showModal();
}

/** { "2000": 3, ... } from the inputs, or null when a count is not a whole number. */
function cashupCounts() {
  const counts = {};
  for (const row of document.querySelectorAll('#cashup-rows tr')) {
    const text = row.querySelector('.cashup-count').value.trim();
    if (text === '') continue;
    if (!/^\d+$/.test(text)) return null;
    if (Number(text) > 0) counts[row.dataset.value] = Number(text);
  }
  return counts;
}

function updateCashupTotal() {
  let total = 0;
  for (const row of document.querySelectorAll('#cashup-rows tr')) {
    const text = row.querySelector('.cashup-count').value.trim();
    const amount = /^\d+$/.test(text) ? Number(text) * Number(row.dataset.value) : 0;
    row.querySelector('.cashup-amount').textContent = amount ? money(amount) : '';
    total += amount;
  }
  $('cashup-total').textContent = money(total);
}

async function submitCashup(event) {
  event.preventDefault();
  const denominations = cashupCounts();
  if (denominations === null) {
    $('cashup-error').textContent = 'Each count must be a whole number.';
    return;
  }
  const approval = $('cashup-approval').hidden
    ? undefined
    : { approverId: $('cashup-manager').value, pin: $('cashup-pin').value, reason: $('cashup-reason').value };
  const note = $('cashup-note').value.trim();
  try {
    const result = await api('/api/shift/close', {
      method: 'POST',
      body: JSON.stringify({ denominations, ...(note ? { note } : {}), ...(approval ? { approval } : {}) }),
    });
    $('cashup-dialog').close();
    await refreshShift();
    await showZReport(result.shiftId);
  } catch (error) {
    if (error.body?.code === 'approval_required') {
      $('cashup-manager').innerHTML = managerOptions();
      $('cashup-pin').value = '';
      $('cashup-reason').value = note;
      $('cashup-approval').hidden = false;
      $('cashup-error').textContent = 'The count does not match. Recount, or ask a manager to check it and approve.';
      return;
    }
    $('cashup-error').textContent = error.body?.code === 'approval_rejected' ? 'Manager PIN not accepted.' : error.message;
  }
}

async function showZReport(shiftId) {
  const z = await api(`/api/shifts/${encodeURIComponent(shiftId)}/z-report`);
  state.zShiftId = shiftId;
  const row = (label, value, strong = false) =>
    `<tr><th scope="row">${escapeHtml(label)}</th><td>${strong ? `<strong>${escapeHtml(value)}</strong>` : escapeHtml(value)}</td></tr>`;
  const rows = [
    row('Till', z.tillName),
    row('Cashier', z.cashierName),
    row('Opened', new Date(z.openedAt).toLocaleString()),
    row('Closed', z.closedAt ? new Date(z.closedAt).toLocaleString() : '-'),
    row(`Sales (${z.sales.count})`, money(z.sales.total), true),
    ...z.received.map((r) => row(`${r.label} received`, money(r.amount))),
    row(`Unconfirmed MoMo (${z.unconfirmedMomo.count})`, money(z.unconfirmedMomo.amount)),
    ...(z.notReceived.count ? [row(`MoMo not received (${z.notReceived.count})`, money(z.notReceived.amount))] : []),
    row(`Refunds (${z.refunds.count})`, money(-z.refunds.total)),
    ...z.refunds.paidOut.map((r) => row(`${r.label} paid back`, money(r.amount))),
    row('Opening float', money(z.openingFloat)),
    row('Expected cash', money(z.expectedCash), true),
    row('Counted', z.counted === null ? '-' : money(z.counted), true),
    row('Variance', z.variance === null ? '-' : money(z.variance), true),
    ...(z.approvedBy ? [row('Approved by', z.approvedBy)] : []),
    ...(z.note ? [row('Note', z.note)] : []),
  ];
  $('zreport-rows').innerHTML = rows.join('');
  $('zreport-print-status').textContent = '';
  $('zreport-print-status').className = '';
  $('zreport-dialog').showModal();
}

async function printZReport() {
  const status = $('zreport-print-status');
  status.className = '';
  status.textContent = 'Printing...';
  try {
    await api(`/api/shifts/${encodeURIComponent(state.zShiftId)}/z-report/print`, { method: 'POST' });
    status.textContent = 'Z-report printed.';
  } catch (error) {
    status.className = 'print-problem';
    status.textContent = `Not printed: ${sentence(error.message)} Press Print to try again.`;
  }
}

async function saveCashLimit(event) {
  event.preventDefault();
  $('manage-message').textContent = '';
  const limit = parseGhs($('cash-limit').value);
  if (limit === null) {
    $('manage-error').textContent = 'Enter the limit like 5 or 5.00';
    return;
  }
  manageAction(
    () => api('/api/settings/cash-variance-limit', { method: 'POST', body: JSON.stringify({ limit }) }),
    (result) => `Cash-up limit is now ${money(result.cashVarianceLimit)}.`,
  );
}

async function openShift() {
  const input = prompt('Opening float (GHS, e.g. 50.00):', '0.00');
  if (input === null) return;
  const openingFloat = parseGhs(input);
  if (openingFloat === null) return alert('Enter an amount like 50 or 50.00');
  try {
    await api('/api/shift', { method: 'POST', body: JSON.stringify({ openingFloat }) });
    await refreshShift();
    focusScan();
  } catch (error) {
    alert(error.message);
  }
}

/* ------------------------------------------------------------------ catalog */

async function refreshProducts() {
  state.products = await api('/api/products');
  $('catalog').innerHTML = state.products
    .map((p) => {
      const out = p.onHand <= 0;
      return `
      <button class="product ${out ? 'out-of-stock' : ''}" data-product="${escapeHtml(p.productId)}" data-sku="${escapeHtml(p.sku)}">
        <h3>${escapeHtml(p.name)}</h3>
        <p class="price">${money(p.unitPrice)}${p.isTaxed ? ` +${p.taxRateBp / 100}% VAT` : ''}</p>
        <p>${escapeHtml(p.sku)} &middot; ${out ? 'out of stock' : `${p.onHand} in stock`}</p>
      </button>`;
    })
    .join('');
  filterCatalog();
}

/* ------------------------------------------------- search and barcode scan */

/** Show only the products whose name, SKU or barcode contains the text typed. */
function filterCatalog() {
  const text = $('product-search').value.trim().toLowerCase();
  for (const card of document.querySelectorAll('#catalog .product')) {
    const product = state.products.find((p) => p.productId === card.dataset.product);
    const haystack = `${product?.name ?? ''} ${product?.sku ?? ''} ${product?.barcode ?? ''}`.toLowerCase();
    card.hidden = text !== '' && !haystack.includes(text);
  }
}

/**
 * A barcode scanner types the code and presses Enter. Enter adds the product
 * whose barcode, or SKU, is exactly what was typed: quantity 1, or +1 if it is
 * already in the cart.
 */
function scanSubmit(event) {
  event.preventDefault();
  const code = $('product-search').value.trim();
  if (!code) return;
  const product =
    state.products.find((p) => p.barcode && p.barcode === code) ??
    state.products.find((p) => p.sku.toLowerCase() === code.toLowerCase());
  if (!product) {
    return scanProblem(
      /^\d+$/.test(code)
        ? `No product has barcode ${code}. Check the number, or ask a manager to add the product.`
        : `No product has the SKU or barcode "${code}". Pick it from the list, or ask a manager to add it.`,
    );
  }
  if (product.onHand <= 0) return scanProblem(`${product.name} is out of stock.`);
  $('scan-message').textContent = '';
  addToCart(product.productId);
  $('product-search').value = '';
  filterCatalog();
  focusScan();
}

/** Say what was wrong with a scan where it can be seen: a phone may be scrolled down to the cart. */
function scanProblem(text) {
  $('scan-message').textContent = text;
  $('product-search').select();
  $('scan-message').scrollIntoView({ block: 'nearest' });
}

/**
 * Put the cursor in the scan box so the next scan needs no click. Never while
 * a dialog (PIN, cash-up, payment check, receipt, ...) is open: a PIN or a
 * reference typed there must not land in the search box.
 */
function focusScan() {
  if ($('till-view').hidden || document.querySelector('dialog[open]')) return;
  $('product-search').focus();
}

/* --------------------------------------------------------------------- cart */

function addToCart(productId) {
  const product = state.products.find((p) => p.productId === productId);
  if (!product) return;
  const line = state.cart.get(productId) ?? { product, quantity: 0, discount: 0, overridePrice: null, overrideReason: '' };
  line.quantity += 1;
  state.cart.set(productId, line);
  renderCart();
}

function cartLines() {
  return [...state.cart.values()].map((line) => ({
    productId: line.product.productId,
    quantity: line.quantity,
    discount: line.discount,
    ...(line.overridePrice === null ? {} : { overrideUnitPrice: line.overridePrice, overrideReason: line.overrideReason }),
  }));
}

function renderCart() {
  state.openSaleOnScreen = null;
  const lines = [...state.cart.values()];
  $('cart-lines').innerHTML = lines
    .map(({ product, quantity, discount, overridePrice }) => {
      const unit = overridePrice ?? product.unitPrice;
      const notes = [
        overridePrice === null ? '' : `price ${money(unit)} (was ${money(product.unitPrice)})`,
        discount ? `discount ${money(discount)}` : '',
      ].filter(Boolean);
      return `
    <li data-product="${escapeHtml(product.productId)}">
      <span class="name">${escapeHtml(product.name)}</span>
      <span class="line-total">${money(unit * quantity - discount)}</span>
      <span class="controls">
        <button data-cart="dec" aria-label="One less">&minus;</button>
        <strong class="qty">${quantity}</strong>
        <button data-cart="inc" aria-label="One more">+</button>
        <button data-cart="price" title="Change price (a manager must approve)">Price</button>
        <button data-cart="discount" title="Discount (above 5% a manager must approve)">Discount</button>
        <button data-cart="del" aria-label="Remove">&times;</button>
      </span>
      ${notes.length ? `<small class="notes">${notes.join(' · ')}</small>` : ''}
    </li>`;
    })
    .join('');
  $('cart-empty').hidden = lines.length > 0;
  $('void-cart').hidden = lines.length === 0;
  refreshQuote();
}

let quoteSeq = 0;
async function refreshQuote() {
  const seq = (quoteSeq += 1);
  $('checkout-error').textContent = '';
  if (state.cart.size === 0) {
    state.quote = null;
    $('cart-total').textContent = '';
    renderPayments();
    return;
  }
  try {
    const quote = await api('/api/quote', { method: 'POST', body: JSON.stringify({ lines: cartLines() }) });
    if (seq !== quoteSeq) return;
    state.quote = quote;
    const parts = [];
    if (quote.discountTotal > 0) parts.push(`discount ${money(quote.discountTotal)}`);
    if (quote.taxTotal > 0) parts.push(`VAT ${money(quote.taxTotal)}`);
    $('cart-total').textContent = `Total ${money(quote.total)}${parts.length ? ` (${parts.join(', ')})` : ''}`;
    if (state.payments.length === 1) state.payments[0].amount = toGhsText(quote.total);
  } catch (error) {
    if (seq !== quoteSeq) return;
    state.quote = null;
    $('cart-total').textContent = '';
    $('checkout-error').textContent = error.message;
  }
  renderPayments();
}

function changePrice(line) {
  const input = prompt(`New price for ${line.product.name} (GHS):`, toGhsText(line.overridePrice ?? line.product.unitPrice));
  if (input === null) return;
  const price = parseGhs(input);
  if (price === null) return alert('Enter a price like 12 or 12.50');
  if (price === line.product.unitPrice) {
    line.overridePrice = null;
    line.overrideReason = '';
    return renderCart();
  }
  const reason = prompt('Reason for the price change:', line.overrideReason);
  if (!reason || !reason.trim()) return alert('A price change needs a reason.');
  line.overridePrice = price;
  line.overrideReason = reason.trim();
  renderCart();
}

function changeDiscount(line) {
  const input = prompt(`Discount on ${line.product.name} (GHS off the line):`, toGhsText(line.discount));
  if (input === null) return;
  const discount = parseGhs(input);
  if (discount === null) return alert('Enter an amount like 1 or 1.50');
  line.discount = discount;
  renderCart();
}

/* ----------------------------------------------------------------- customer */

const buyer = customerBox({
  holder: $('sale-customer'),
  find: async (text) => (await api('/api/shop/customers/find', { method: 'POST', body: JSON.stringify({ text }) })).customers.filter((each) => each.name),
  onChange: () => (state.openSaleOnScreen = null),
});

/* ----------------------------------------------------------------- payments */

function resetPayments() {
  state.payments = [{ method: 'cash', amount: '', reference: '', tendered: '' }];
  renderPayments();
}

function paymentsTotal() {
  let total = 0;
  for (const p of state.payments) {
    const amount = parseGhs(p.amount);
    if (amount === null) return null;
    total += amount;
  }
  return total;
}

function renderPayments() {
  state.openSaleOnScreen = null;
  $('payment-lines').innerHTML = state.payments
    .map(
      (p, index) => `
    <li class="payment-line" data-index="${index}">
      <select class="pay-method" aria-label="Payment method">
        ${PAYMENT_METHODS.map(([value, label]) => `<option value="${value}" ${value === p.method ? 'selected' : ''}>${label}</option>`).join('')}
      </select>
      <input class="pay-amount" inputmode="decimal" placeholder="Amount (GHS)" aria-label="Amount" value="${escapeHtml(p.amount)}" />
      <input class="pay-ref" placeholder="${escapeHtml(REFERENCE_HINT[p.method] ?? 'Reference')}" aria-label="Reference" value="${escapeHtml(p.reference)}" ${NEEDS_REFERENCE.has(p.method) ? '' : 'hidden'} />
      <input class="pay-tendered" inputmode="decimal" placeholder="Cash given (GHS)" aria-label="Cash given" value="${escapeHtml(p.tendered ?? '')}" ${p.method === 'cash' ? '' : 'hidden'} />
      ${index > 0 ? '<button type="button" class="pay-remove" aria-label="Remove payment">&times;</button>' : ''}
    </li>`,
    )
    .join('');
  updateRemaining();
}

function updateRemaining() {
  const total = state.quote?.total ?? null;
  const paid = paymentsTotal();
  let text = '';
  let ready = total !== null && state.cart.size > 0;
  if (total !== null && paid !== null) {
    const remaining = total - paid;
    text = remaining === 0 ? 'Payments match the total.' : remaining > 0 ? `Still to pay: ${money(remaining)}` : `Over by ${money(-remaining)}`;
    ready = ready && remaining === 0;
    const change = changeDue();
    if (change === null) {
      text += ' Cash given must be at least the cash amount.';
      ready = false;
    } else if (change > 0) {
      text += ` Change: ${money(change)}`;
    }
  } else if (total !== null) {
    text = 'Enter each payment amount, e.g. 12.50';
    ready = false;
  }
  $('pay-remaining').textContent = text;
  $('checkout').disabled = !ready || state.checkoutInFlight;
}

/** Change to give back for cash handed over; 0 when none was typed; null when it is short or not a number. */
function changeDue() {
  let change = 0;
  for (const p of state.payments) {
    if (p.method !== 'cash' || !String(p.tendered ?? '').trim()) continue;
    const tendered = parseGhs(p.tendered);
    const amount = parseGhs(p.amount);
    if (tendered === null || amount === null || tendered < amount) return null;
    change += tendered - amount;
  }
  return change;
}

function paymentPayload() {
  return state.payments.map((p) => {
    const tendered = p.method === 'cash' && String(p.tendered ?? '').trim() ? parseGhs(p.tendered) : null;
    return {
      method: p.method,
      amount: parseGhs(p.amount),
      ...(NEEDS_REFERENCE.has(p.method) ? { reference: p.reference.trim() } : {}),
      ...(tendered !== null ? { tendered } : {}),
    };
  });
}

/* ----------------------------------------------------------------- checkout */

/** Waits between tries when the server is busy (503, retryable): 3 tries in all. */
const BUSY_RETRY_DELAYS_MS = [400, 1200];

/**
 * POST the checkout; when the server answers "busy, retryable", send the very
 * same body (same checkout key) again after a short wait. The server either
 * makes the sale once or returns the sale it already made.
 */
async function sendCheckout(body) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await apiWithin(CHECKOUT_WAIT_MS, '/api/checkout', { method: 'POST', body: JSON.stringify(body) });
    } catch (error) {
      if (!(error.status === 503 && error.body?.retryable) || attempt >= BUSY_RETRY_DELAYS_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * Say why a sale was refused. On a narrow screen only the first lines of the cart
 * may show, and the reason would lie over Sell: then scroll until it stands above.
 * Twice, because a Sell that was cut off by the screen's edge moves up at first.
 */
function showRefused(text) {
  $('checkout-error').textContent = text;
  for (let round = 0; round < 2; round += 1) {
    const [why, sell] = [$('checkout-error'), $('checkout')].map((element) => element.getBoundingClientRect());
    if (why.bottom <= sell.top || why.top >= sell.bottom) return;
    window.scrollBy(0, why.bottom - sell.top + 8);
  }
}

/* ------------------------------------------------- sales without an answer */

/**
 * The sales this till has sent and not heard about: { key, what, total }. Written before a sale is
 * sent, and in localStorage, so neither F5 nor a new login forgets one. While there is one, no other
 * sale is sent: first the till server says what became of it. A sale that it says is not saved is
 * refused if it arrives later, so whatever is sold next can't be the same sale again.
 * A window also remembers its own: another window of this till may have settled one meanwhile, or the
 * browser may not be able to keep notes.
 */
const OPEN_SALES_KEY = 'till-open-sales';
const CHECKOUT_WAIT_MS = 20_000;
const SETTLE_WAIT_MS = 8_000;
let ownOpenSales = [];

function keptOpenSales() {
  try {
    return JSON.parse(localStorage.getItem(OPEN_SALES_KEY) ?? '[]').filter((sale) => typeof sale?.key === 'string' && /^[A-Za-z0-9_.:-]{8,128}$/.test(sale.key));
  } catch {
    return []; // Not readable: each window has its own still.
  }
}

function openSales() {
  const kept = keptOpenSales();
  return [...kept, ...ownOpenSales.filter((own) => !kept.some((sale) => sale.key === own.key))];
}

function setOpenSales(sales) {
  try {
    localStorage.setItem(OPEN_SALES_KEY, JSON.stringify(sales));
  } catch {
    // No room: the sale goes on, and only F5 would forget it.
  }
}

function noteOpenSale(sale) {
  ownOpenSales.push(sale);
  setOpenSales([...keptOpenSales(), sale]);
  sale.kept = keptOpenSales().some((kept) => kept.key === sale.key);
}

/** Its note is gone: another window of this till has settled it, so the cart here may be the next customer's by now. */
const settledElsewhere = (key) => ownOpenSales.some((own) => own.key === key && own.kept) && !keptOpenSales().some((kept) => kept.key === key);

/** It is known what became of the sale. */
function closeOpenSale(key) {
  ownOpenSales = ownOpenSales.filter((sale) => sale.key !== key);
  // Only what is kept still: a note that another window has removed must not come back.
  setOpenSales(keptOpenSales().filter((sale) => sale.key !== key));
}

/** A key is used again only for a sale that the till server has refused. */
const dropCheckoutKey = () => (state.checkoutKey = state.checkoutFingerprint = null);

/** The till server looked at the sale and refused it, or was too busy to save it: it is not saved. */
const saleRefused = ({ status, body }) => (status >= 400 && status < 500) || (status === 503 && Boolean(body?.retryable));

/**
 * Asks what became of the sales without an answer. True: nothing is open, and Sell may go on.
 * False: the cashier was shown something and decides. Throws when the till server doesn't say, and
 * names the button to press again.
 */
async function settleOpenSales(button = 'Sell') {
  for (const sale of openSales()) {
    let answer;
    try {
      answer = await apiWithin(SETTLE_WAIT_MS, '/api/checkout/settle', { method: 'POST', body: JSON.stringify({ checkoutKey: sale.key }) });
      if (typeof answer.saved !== 'boolean') throw new Error('The answer broke off.');
    } catch (error) {
      throw new Error(
        error.status === 401
          ? "It isn't known yet whether the last sale was saved. Log out and in again: the till then says."
          : `The till server does not answer, so it isn't known whether the last sale was saved. When it answers, press ${button} again: the till looks first, so nothing is sold twice.`,
      );
    }
    // Dealt with while this answer was on its way. The cashier may still have to change the cart: Sell waits for them.
    if (!openSales().some((open) => open.key === sale.key)) return false;
    if (sale.key !== state.openSaleOnScreen || answer.givenBack > 0 || settledElsewhere(sale.key)) {
      askAboutOpenSale(sale, answer);
      return false;
    }
    closeOpenSale(sale.key);
    if (answer.saved) {
      finishSale(answer.receipt);
      return false;
    }
  }
  return true;
}

let askedAbout = null;

/** The cart on the screen is another one than the open sale's, or has been changed: only the cashier knows whose it is. */
function askAboutOpenSale(sale, answer) {
  if ($('open-sale').open) return;
  askedAbout = { sale, answer };
  const hasCart = state.cart.size > 0;
  $('open-sale-title').textContent = answer.saved ? 'The last sale was saved' : 'The last sale was not saved';
  $('open-sale-what').textContent = answer.saved
    ? `Receipt ${answer.receipt.receiptNumber}, ${money(answer.receipt.total)}, sold by ${answer.soldBy} at ${new Date(answer.soldAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}: ${whatIsSold(answer.receipt.items)}. Payment: ${(answer.receipt.payments ?? []).map((p) => `${paymentLabel(p)} ${money(p.amount)}${p.status === 'pending' ? ', unconfirmed' : ''}`).join('; ')}.${answer.givenBack > 0 ? ` ${money(answer.givenBack)} has been given back since.` : ''}`
    : `${sale.what}, ${money(sale.total)}.`;
  const undone = answer.saved && answer.givenBack >= answer.receipt.total;
  const next = !answer.saved
    ? [hasCart ? 'If its goods are not in the cart now and the customer has them, sell them again.' : 'If the customer has the goods, sell them again.']
    : undone
      ? ['That sale is undone. Whatever the customer takes now is a new sale.']
      : !hasCart
        ? ["Don't sell it again."]
        : [
            'Same customer, with the same goods, prices and payment: show its receipt. That empties the cart.',
            'Next customer: keep the cart, and press Sell.',
            'Same customer, with more goods: keep the cart, and take out what is on this receipt.',
            `Same customer, with fewer goods, another price or another payment: ${
              (answer.receipt.payments ?? []).some((p) => p.status === 'pending')
                ? "call a manager before you sell. A sale with unconfirmed MoMo can't be voided."
                : 'show its receipt, have it voided under Find sale, and sell it again.'
            }`,
          ];
  $('open-sale-next').innerHTML = next.map((line) => `<li>${escapeHtml(line)}</li>`).join('');
  $('open-sale-same').hidden = !answer.saved || undone;
  $('open-sale-keep').hidden = !answer.saved;
  $('open-sale-keep').textContent = hasCart ? 'Keep the cart' : 'Close';
  $('open-sale-close').hidden = answer.saved;
  $('open-sale').showModal();
}

/** What the cashier chose. Esc chooses nothing, and it is asked again. */
function answerOpenSale(showIt) {
  const { sale, answer } = askedAbout;
  $('open-sale').close();
  closeOpenSale(sale.key);
  if (showIt) finishSale(answer.receipt);
  else focusScan();
}

const whatIsSold = (items) => items.map((item) => `${item.quantity} × ${item.name}`).join(', ');

/** The sale of the cart on the screen is saved. */
function finishSale(receipt) {
  if ($('approval-dialog').open) $('approval-dialog').close();
  state.cart.clear();
  resetPayments();
  buyer.clear();
  renderCart();
  showReceipt(receipt);
  refreshProducts();
  refreshShift();
}

/** What a sale is made of, and who sells it. */
const SALE_PARTS = ['product-search-form', 'catalog', 'cart-lines', 'sale-customer', 'payment-lines', 'add-payment', 'void-cart', 'logout'];

/** While a sale is on its way nothing of it can be changed: what is added now would vanish with the cart. */
function setCheckoutInFlight(inFlight) {
  state.checkoutInFlight = inFlight;
  for (const part of SALE_PARTS) $(part).inert = inFlight;
  updateRemaining();
}

async function checkout(approval) {
  if (state.checkoutInFlight) return;
  $('checkout-error').textContent = '';
  setCheckoutInFlight(true);
  // Preparing the sale is inside the try too: if it fails, the cashier sees why.
  try {
    if (!(await settleOpenSales())) return;
    const customer = buyer.value();
    const cart = { lines: cartLines(), payments: paymentPayload(), ...(customer ? { customer } : {}) };
    // The same cart resent (a retry, or with a manager's approval) keeps its key,
    // so the server returns the sale it already made instead of a second one.
    const fingerprint = JSON.stringify(cart);
    if (fingerprint !== state.checkoutFingerprint) {
      state.checkoutKey = newId();
      state.checkoutFingerprint = fingerprint;
    }
    const body = { checkoutKey: state.checkoutKey, ...cart, ...(approval ? { approval } : {}) };
    const key = state.checkoutKey;
    const sold = [...state.cart.values()].map((line) => ({ quantity: line.quantity, name: line.product.name }));
    noteOpenSale({ key, what: whatIsSold(sold), total: state.quote?.total ?? 0 });
    let receipt;
    try {
      receipt = await sendCheckout(body);
      if (!receipt.saleId) throw new Error('The answer broke off.');
    } catch (error) {
      if (saleRefused(error)) {
        closeOpenSale(key);
        if (error.body?.code === 'given_up') dropCheckoutKey();
        throw error;
      }
      dropCheckoutKey();
      if ($('approval-dialog').open) $('approval-dialog').close();
      state.openSaleOnScreen = key;
      if (!(await settleOpenSales())) return;
      throw new Error(`The sale was not saved${error.status ? `: ${error.message}` : ''}. Press Sell again.`);
    }
    dropCheckoutKey();
    closeOpenSale(key);
    finishSale(receipt);
  } catch (error) {
    if (error.body?.code === 'approval_required') return askApproval(error.message);
    if (error.body?.code === 'approval_rejected') {
      $('approval-error').textContent = 'Manager PIN not accepted.';
      return;
    }
    if ($('approval-dialog').open) $('approval-dialog').close();
    // Closed in another window of this till: show the button that opens one.
    if (error.body?.code === 'no_shift') refreshShift().catch(() => undefined);
    showRefused(
      error.body?.retryable
        ? 'The till server is busy and the sale did not go through yet. Press Sell again: it will not be sold twice.'
        : error.message,
    );
  } finally {
    setCheckoutInFlight(false);
  }
}

const managerOptions = () =>
  state.users
    .filter((u) => u.role === 'manager' || u.role === 'admin')
    .map((u) => `<option value="${escapeHtml(u.userId)}">${escapeHtml(u.fullName)} (${escapeHtml(u.role)})</option>`)
    .join('');

let approvalHandler = (approval) => checkout(approval);
const priceReason = () => [...state.cart.values()].map((l) => l.overrideReason).find(Boolean) ?? '';

/** Asks for a manager's PIN. The handler gets who approved, the PIN and the reason. */
export function askApproval(message, handler = (approval) => checkout(approval), reason = priceReason()) {
  approvalHandler = handler;
  $('approval-user').innerHTML = managerOptions();
  $('approval-message').textContent = message;
  $('approval-error').textContent = '';
  $('approval-pin').value = '';
  $('approval-reason').value = reason;
  $('approval-dialog').showModal();
}

function submitApproval(event) {
  event.preventDefault();
  approvalHandler({ approverId: $('approval-user').value, pin: $('approval-pin').value, reason: $('approval-reason').value });
}

function paymentLabel(p) {
  if (p.method === 'mobile_money') return `${(p.network ?? 'MoMo').toUpperCase()} MoMo`;
  return PAYMENT_METHODS.find(([value]) => value === p.method)?.[1] ?? p.method;
}

function showReceipt(receipt) {
  state.lastSaleId = receipt.saleId;
  $('receipt-number').textContent = `Receipt ${receipt.receiptNumber}`;
  $('receipt-customer').hidden = !receipt.customer;
  $('receipt-customer').textContent = receipt.customer ? `Customer ${receipt.customer.number}` : '';
  $('receipt-lines').innerHTML = receipt.items
    .map((item) => `<li><span>${item.quantity} × ${escapeHtml(item.name)}</span><span>${money(item.lineTotal)}</span></li>`)
    .join('');
  const parts = [];
  if (receipt.discountTotal > 0) parts.push(`Discount &minus;${money(receipt.discountTotal)}`);
  if (receipt.taxTotal > 0) parts.push(`VAT ${money(receipt.taxTotal)}`);
  parts.push(`<strong>Total ${money(receipt.total)}</strong>`);
  if (receipt.change > 0) parts.push(`Cash given ${money(receipt.tendered)} &middot; <strong>Change ${money(receipt.change)}</strong>`);
  $('receipt-totals').innerHTML = parts.join(' &middot; ');
  $('receipt-payments').innerHTML = (receipt.payments ?? [])
    .map(
      (p) =>
        `<li>${escapeHtml(paymentLabel(p))} ${money(p.amount)}${p.reference ? ` (ref ${escapeHtml(p.reference)})` : ''}${
          p.status === 'pending' ? ' — <strong>unconfirmed</strong>' : ''
        }</li>`,
    )
    .join('');
  $('receipt').showModal();
  printReceipt(receipt.saleId);
}

/**
 * Print on this till's printer. The sale is already saved: a printer problem
 * only shows here, with a Retry, and never touches the sale.
 */
async function printReceipt(saleId, statusId = 'receipt-print-status', retryId = 'receipt-print-retry') {
  const status = $(statusId);
  const retry = $(retryId);
  retry.hidden = true;
  status.className = '';
  status.textContent = 'Printing receipt...';
  try {
    const result = await api(`/api/sales/${encodeURIComponent(saleId)}/print`, { method: 'POST' });
    status.textContent = result.copy ? 'Printed (marked COPY).' : 'Receipt printed.';
  } catch (error) {
    status.className = 'print-problem';
    if (error.body?.code === 'no_printer') {
      status.textContent = 'No receipt printer is set up for this till. The sale is saved.';
      return;
    }
    status.textContent = `Receipt NOT printed: ${sentence(error.message)} The sale is saved.`;
    retry.hidden = false;
  }
}

/* ------------------------------------------------------------ manage the shop */

/** "12.5" percent → 1250 basis points; blank → 0; anything else → null. */
function parsePercentBp(text) {
  if (String(text ?? '').trim() === '') return 0;
  const match = /^\s*(\d{1,3})(?:\.(\d{1,2}))?\s*$/.exec(String(text));
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : null;
}

function wholeNumber(text, blank) {
  if (String(text ?? '').trim() === '') return blank;
  return /^\s*\d+\s*$/.test(String(text)) ? Number(text) : null;
}

/** Opens every form the user may use, or only the one a tab of the menu names in the button's data-form. */
function openManage() {
  const isAdmin = state.user?.role === 'admin';
  const only = $('manage').dataset.form;
  state.manageForm = only;
  for (const form of document.querySelectorAll('#manage-dialog > form, #manage-dialog > section')) {
    form.hidden = Boolean(only && form.id !== only && form.dataset.with !== only) || ('adminOnly' in form.dataset && !isAdmin);
  }
  $('manage-dialog').querySelector('h3').hidden = Boolean(only);
  $('manage-message').textContent = '';
  $('manage-error').textContent = '';
  fillStockProducts();
  if (!$('backup-section').hidden) refreshBackupStatus();
  for (const [section, list] of Object.entries(lists)) if (!$(section).hidden) showList(list);
  $('cash-limit').value = '';
  api('/api/settings')
    .then((settings) => ($('cash-limit').value = toGhsText(settings.cashVarianceLimit)))
    .catch((error) => {
      // Not over what another form has said meanwhile.
      if (!$('cash-limit-form').hidden && !$('manage-error').textContent) $('manage-error').textContent = `Cash-up limit: ${error.message}`;
    });
  $('manage-dialog').showModal();
}

const lists = {
  'staff-list': staffList({ holder: $('staff-rows'), myId: () => state.user?.userId, act: manageAction, changed: refreshUsers }),
  'product-list': productList({
    holder: $('product-rows'),
    search: $('product-list-search'),
    act: manageAction,
    changed: () => refreshProducts().then(fillStockProducts),
  }),
};

const showList = (list) => list.show().catch((error) => ($('manage-error').textContent = error.message));

async function refreshUsers() {
  state.users = await api('/api/users');
}

function fillStockProducts() {
  const chosen = $('stock-product').value;
  $('stock-product').innerHTML = state.products
    .map((p) => `<option value="${escapeHtml(p.productId)}">${escapeHtml(p.name)} (${escapeHtml(p.sku)}, ${p.onHand} in stock)</option>`)
    .join('');
  if (state.products.some((p) => p.productId === chosen)) $('stock-product').value = chosen;
}

async function manageAction(work, done) {
  $('manage-message').textContent = '';
  $('manage-error').textContent = '';
  const form = state.manageForm;
  // Somebody may have opened another form by the time the answer is here.
  const from = (text) => (form === state.manageForm ? text : `${$(form).querySelector('h4').textContent}: ${text}`);
  try {
    const result = await work();
    const text = await done(result);
    $('manage-message').textContent = from(text);
    $('manage-message').scrollIntoView({ block: 'nearest' });
  } catch (error) {
    $('manage-error').textContent = from(error.message);
    $('manage-error').scrollIntoView({ block: 'nearest' });
  }
}

function addStaff(event) {
  event.preventDefault();
  manageAction(
    () =>
      api('/api/users', {
        method: 'POST',
        body: JSON.stringify({ fullName: $('staff-name').value, role: $('staff-role').value, pin: $('staff-pin').value }),
      }),
    (user) => {
      $('staff-form').reset();
      // Not waited for: somebody who doesn't hear that it is saved adds the person twice.
      refreshUsers().catch(() => undefined);
      showList(lists['staff-list']);
      return `${user.fullName} added as ${user.role}.`;
    },
  );
}

function addProduct(event) {
  event.preventDefault();
  $('manage-message').textContent = '';
  const unitPrice = parseGhs($('product-price').value);
  const costPrice = $('product-cost').value.trim() === '' ? 0 : parseGhs($('product-cost').value);
  const taxRateBp = parsePercentBp($('product-vat').value);
  const lowStockThreshold = wholeNumber($('product-low').value, 0);
  if (unitPrice === null || costPrice === null) return ($('manage-error').textContent = 'Enter prices like 12 or 12.50');
  if (taxRateBp === null || taxRateBp > 10_000) return ($('manage-error').textContent = 'Enter VAT in percent, like 0 or 12.5, and at most 100');
  if (lowStockThreshold === null) return ($('manage-error').textContent = 'Low stock must be a whole number');
  manageAction(
    () =>
      api('/api/products', {
        method: 'POST',
        body: JSON.stringify({ sku: $('product-sku').value, name: $('product-name').value, unitPrice, costPrice, taxRateBp, lowStockThreshold }),
      }),
    async (product) => {
      $('product-form').reset();
      showList(lists['product-list']);
      await refreshProducts();
      fillStockProducts();
      return `${product.name} added. ${$('stock-form').hidden ? 'Add its stock under Goods received.' : 'Receive stock for it below.'}`;
    },
  );
}

/** Where the browser keeps `state.deliveryId`, for after F5 or a new login. */
const DELIVERY_KEY = 'till-delivery';

/**
 * Send a delivery, so that it is recorded once however often it is sent. Until the
 * till has answered, whatever is sent goes with the same id: if the first one got
 * through, nothing is added and the till says what it has recorded.
 */
async function sendDelivery(delivery) {
  const kept = localStorage.getItem(DELIVERY_KEY);
  const deliveryId = (state.deliveryId ??= kept ?? newId());
  if (!kept) localStorage.setItem(DELIVERY_KEY, deliveryId);
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(), 20_000);
  let answer;
  try {
    answer = await api('/api/stock/receive', {
      method: 'POST',
      body: JSON.stringify({ deliveryId, ...delivery }),
      signal: giveUp.signal,
    });
  } catch (error) {
    if (error.status && error.body?.code !== 'delivery_recorded') throw error; // refused: nothing was added
    answer = error.body;
  } finally {
    clearTimeout(timer);
  }
  if (!answer?.grnId) throw new Error('No answer from the till server. Press Receive again on this till: the delivery is recorded only once.');
  state.deliveryId = null;
  // Another window of this till may keep the id of its own delivery there.
  if (localStorage.getItem(DELIVERY_KEY) === deliveryId) localStorage.removeItem(DELIVERY_KEY);
  return answer;
}

function receiveStock(event) {
  event.preventDefault();
  $('manage-message').textContent = '';
  const quantity = wholeNumber($('stock-qty').value, null);
  const unitCost = parseGhs($('stock-cost').value);
  if (!quantity) return ($('manage-error').textContent = 'Quantity must be a whole number above 0');
  if (unitCost === null) return ($('manage-error').textContent = 'Enter the unit cost like 12 or 12.50');
  const button = $('stock-form').querySelector('button');
  button.disabled = true;
  manageAction(
    () =>
      sendDelivery({
        productId: $('stock-product').value,
        quantity,
        unitCost,
        supplierName: $('stock-supplier').value,
        reference: $('stock-ref').value,
      }),
    ({ onHand, recorded }) => {
      $('stock-qty').value = '';
      $('stock-ref').value = '';
      // Not waited for: the delivery is recorded, and that is said even if the list never comes.
      refreshProducts().then(fillStockProducts, () => undefined);
      if (!recorded) return `Received. ${onHand} now in stock.`;
      return `Already recorded: ${recorded.quantity} × ${recorded.productName} from ${recorded.supplierName} (${recorded.reference}), ${onHand} now in stock. Nothing was added now. If you meant another delivery, enter it again.`;
    },
  ).finally(() => (button.disabled = false));
}

async function refreshBackupStatus() {
  try {
    const status = await api('/api/backup');
    $('backup-status').textContent = !status.backupDir
      ? 'No backup folder is set up for this till.'
      : status.lastError
        ? `Last backup FAILED: ${status.lastError}`
        : status.lastBackupAt
          ? `Last backup ${new Date(status.lastBackupAt).toLocaleString()} to ${status.backupDir}`
          : `No backup yet. Backups go to ${status.backupDir}`;
  } catch (error) {
    $('backup-status').textContent = error.message;
  }
}

function backupNow() {
  manageAction(
    () => api('/api/backup', { method: 'POST', body: '{}' }),
    (result) => {
      refreshBackupStatus();
      return `Backed up to ${result.file}.`;
    },
  );
}

/* ------------------------------------------------------------ manager tools */

async function openReport() {
  $('report-cashier').innerHTML = ['<option value="">All cashiers</option>']
    .concat(state.users.map((u) => `<option value="${escapeHtml(u.userId)}">${escapeHtml(u.fullName)}</option>`))
    .join('');
  $('report-dialog').showModal();
  await runReport();
}

const REPORT_TOTALS = ['total', 'refunds', 'net', 'received', 'unconfirmed', 'outstanding'];

let reportSeq = 0;

async function runReport() {
  const seq = (reportSeq += 1);
  $('report-error').textContent = '';
  // If this one fails, figures from the report before must not pass for its answer.
  $('report-rows').innerHTML = '';
  for (const total of REPORT_TOTALS) $(`report-${total}`).textContent = '–';
  const query = new URLSearchParams();
  if ($('report-from').value) query.set('from', $('report-from').value);
  if ($('report-to').value) query.set('to', $('report-to').value);
  if ($('report-cashier').value) query.set('cashier', $('report-cashier').value);
  try {
    const report = await api(`/api/reports/sales?${query}`);
    if (seq !== reportSeq) return;
    $('report-rows').innerHTML = report.sales
      .map(
        (s) => `<tr class="${s.kind === 'refund' ? 'refund-row' : ''}"><td>${escapeHtml(s.receiptNumber)}</td><td>${
          s.kind === 'refund' ? `Refund of ${escapeHtml(s.refundOf ?? '')}` : 'Sale'
        }</td><td>${new Date(s.date).toLocaleString()}</td><td>${escapeHtml(
          s.cashierName,
        )}</td><td>${money(s.total)}</td><td>${money(s.received)}</td><td>${money(s.unconfirmed)}</td><td>${
          s.outstanding > 0 ? `<strong>${money(s.outstanding)}</strong>` : money(0)
        }</td></tr>`,
      )
      .join('');
    $('report-total').textContent = money(report.totals.sales);
    $('report-refunds').textContent = money(report.totals.refunds);
    $('report-net').textContent = money(report.totals.net);
    $('report-received').textContent = money(report.totals.received);
    $('report-unconfirmed').textContent = money(report.totals.unconfirmed);
    $('report-outstanding').textContent = money(report.totals.outstanding);
  } catch (error) {
    if (seq !== reportSeq) return;
    $('report-error').textContent = error.message;
  }
}

async function openMomo() {
  $('momo-dialog').showModal();
  await loadMomo();
}

async function loadMomo() {
  $('momo-error').textContent = '';
  try {
    const rows = await api('/api/payments/unconfirmed');
    $('momo-rows').innerHTML = rows
      .map(
        (r) => `<tr data-payment="${escapeHtml(r.paymentId)}"><td>${escapeHtml(r.receiptNumber)}</td><td>${escapeHtml(
          r.network.toUpperCase(),
        )}</td><td>${escapeHtml(r.reference)}</td><td>${money(r.amount)}</td><td>${
          canReconcile()
            ? '<button type="button" class="momo-confirm">Mark confirmed</button> <button type="button" class="momo-not-received">Not received</button>'
            : ''
        }</td></tr>`,
      )
      .join('');
  } catch (error) {
    $('momo-error').textContent = error.message;
  }
}

/** Managers and admins act on unconfirmed MoMo; cashiers only see the list (the server re-checks). */
const canReconcile = () => state.user?.role === 'manager' || state.user?.role === 'admin';

/** action: 'confirm' or 'not-received'. Either needs a manager's PIN and a reason. */
function askMomoApproval(row, action) {
  const form = $('momo-approval-form');
  form.dataset.payment = row.dataset.payment;
  form.dataset.action = action;
  const what = `${row.cells[2].textContent} (${row.cells[3].textContent})`;
  $('momo-approval-message').textContent =
    action === 'confirm'
      ? `Confirm ${what} arrived on the shop's MoMo account? A manager's PIN and a reason are needed.`
      : `Mark ${what} as never received? A manager's PIN and a reason are needed.`;
  $('momo-approval-submit').textContent = action === 'confirm' ? 'Mark confirmed' : 'Mark not received';
  $('momo-approval-user').innerHTML = managerOptions();
  $('momo-approval-pin').value = '';
  $('momo-approval-reason').value = '';
  form.hidden = false;
}

async function submitMomoApproval(event) {
  event.preventDefault();
  $('momo-error').textContent = '';
  const form = $('momo-approval-form');
  const approval = { approverId: $('momo-approval-user').value, pin: $('momo-approval-pin').value, reason: $('momo-approval-reason').value };
  try {
    await api(`/api/payments/${encodeURIComponent(form.dataset.payment)}/${form.dataset.action}`, {
      method: 'POST',
      body: JSON.stringify({ approval }),
    });
    form.hidden = true;
    await loadMomo();
  } catch (error) {
    $('momo-error').textContent = error.body?.code === 'approval_rejected' ? 'Manager PIN not accepted.' : error.message;
  }
}

async function changeDiscountLimit() {
  try {
    const { cashierDiscountLimitBp } = await api('/api/settings');
    const input = prompt(`Cashier discount limit in % (now ${cashierDiscountLimitBp / 100}%). Above it, a manager must approve.`);
    if (input === null) return;
    const limitBp = parseGhs(input); // same two-decimal parsing: "7.5" -> 750 basis points
    if (limitBp === null) return alert('Type a percentage such as 5 or 7.5');
    await api('/api/settings/discount-limit', { method: 'POST', body: JSON.stringify({ limitBp }) });
  } catch (error) {
    alert(error.message);
  }
}

/** "text" -> "text." unless it already ends a sentence. */
function sentence(text) {
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

/* --------------------------------------------------------------- CSV import */

/** The file chosen and previewed: Import sends exactly what was previewed. */
const importState = { csv: null, fileName: null, kind: null };

async function previewImport() {
  const file = $('import-file').files[0];
  $('import-run').disabled = true;
  $('manage-message').textContent = '';
  $('manage-error').textContent = '';
  if (!file) {
    $('manage-error').textContent = 'Choose a CSV file first.';
    return;
  }
  const csv = await file.text();
  Object.assign(importState, { csv, fileName: file.name, kind: $('import-kind').value });
  await sendImport(true);
}

async function sendImport(dryRun) {
  $('manage-message').textContent = '';
  $('manage-error').textContent = '';
  try {
    const result = await api(`/api/import/${importState.kind}`, {
      method: 'POST',
      body: JSON.stringify({ csv: importState.csv, fileName: importState.fileName, dryRun }),
    });
    showImport(result);
    $('import-run').disabled = !(dryRun && result.ok);
    if (!dryRun) {
      $('import-summary').textContent = `Imported ${result.summary.rows} row(s) from ${importState.fileName}.`;
      await refreshProducts();
      fillStockProducts();
    }
  } catch (error) {
    if (error.body?.rows) showImport(error.body);
    $('import-run').disabled = true;
    $('manage-error').textContent = error.message;
  }
}

function showImport(result) {
  const { rows, summary } = result;
  $('import-summary').className = result.ok ? '' : 'import-problem';
  $('import-summary').textContent = result.ok
    ? `${summary.rows} row(s) look good.${result.dryRun ? ' Press Import to save them.' : ''}`
    : `${summary.errors} of ${summary.rows} row(s) have problems. Nothing was saved: fix the file and preview again.`;
  const details = (r) =>
    r.quantity !== undefined
      ? `${escapeHtml(r.name ?? '')} &times; ${r.quantity ?? '?'}`
      : `${escapeHtml(r.name ?? '')} ${r.price ? money(r.price) : ''}${r.vatBp ? ` +${r.vatBp / 100}% VAT` : ''}${r.serialTracked ? ' &middot; serial' : ''}${
          r.barcode ? ` &middot; ${escapeHtml(r.barcode)}` : ''
        }`;
  $('import-rows').innerHTML = rows
    .map(
      (r) =>
        `<tr class="${r.errors.length ? 'import-bad' : ''}"><td>${r.line}</td><td>${escapeHtml(r.sku)}</td><td>${details(r)}</td><td>${r.errors
          .map(escapeHtml)
          .join('<br />')}</td></tr>`,
    )
    .join('');
  $('import-table').hidden = false;
}

/* ------------------------------------------------- find a sale, refund, void */

const REFUND_LABELS = {
  cash: 'Cash from the drawer',
  card: 'Back to the card',
  bank_transfer: 'Back by bank transfer',
  mobile_money: 'Back to MoMo',
  momo_mtn: 'Back to MTN MoMo',
  momo_telecel: 'Back to Telecel Cash',
  momo_at: 'Back to AT Money',
};

/** Find sale & refunds: at the latest sales, or at this one. */
export async function openFindSale(sale) {
  $('sale-search').value = sale?.receiptNumber ?? '';
  $('sale-detail').hidden = true;
  $('sale-message').textContent = '';
  $('sale-error').textContent = '';
  $('sale-dialog').showModal();
  await Promise.all([searchSales(), sale && showSale(sale.saleId)]);
}

async function searchSales(event) {
  event?.preventDefault();
  $('sale-message').textContent = '';
  $('sale-error').textContent = '';
  try {
    const q = $('sale-search').value.trim();
    const rows = await api('/api/sales/find', { method: 'POST', body: JSON.stringify({ q }) });
    $('sale-results').innerHTML = rows.length
      ? rows
          .map(
            (r) =>
              `<li><button type="button" class="sale-pick" data-sale="${escapeHtml(r.saleId)}">${escapeHtml(r.receiptNumber)}</button> ${new Date(
                r.createdAt,
              ).toLocaleString()} &middot; ${escapeHtml(r.tillName)} &middot; ${escapeHtml(r.cashierName)} &middot; ${money(r.total)}${
                r.status === 'refunded' ? ' &middot; <em>refunded</em>' : ''
              }</li>`,
          )
          .join('')
      : '<li>No sale found.</li>';
  } catch (error) {
    $('sale-error').textContent = error.message;
  }
}

/** How long the page waits for the till: to record a refund, and to load a sale. */
const REFUND_WAIT_MS = 20_000;
const SALE_WAIT_MS = 10_000;

/** An API call that is given up on after `ms`: a till that hangs must not hold the window. */
async function apiWithin(ms, path, options = {}) {
  const giveUp = new AbortController();
  const timer = setTimeout(() => giveUp.abort(new Error('The till does not answer.')), ms);
  try {
    return await api(path, { ...options, signal: giveUp.signal });
  } finally {
    clearTimeout(timer);
  }
}

/** How a refund goes back: "Cash from the drawer", or every part with its amount. */
const refundHow = ({ payouts }) =>
  payouts.map((p) => `${payouts.length > 1 ? `${money(p.amount)} ` : ''}${REFUND_LABELS[p.refundMethod] ?? p.refundMethod}`).join(', ');

/** Load a sale and show it. True when it is on the screen as the till has it now. */
async function showSale(saleId) {
  const turn = (state.saleTurn += 1);
  $('sale-error').textContent = '';
  closeRefund();
  $('sale-print-status').textContent = '';
  $('sale-print-retry').hidden = true;
  try {
    const sale = await apiWithin(SALE_WAIT_MS, `/api/sales/${encodeURIComponent(saleId)}`);
    if (turn !== state.saleTurn) return false;
    if (!sale.saleId) throw new Error('The till does not answer.'); // the answer broke off
    closeRefund(); // one opened for the last sale while this one was loading
    state.foundSale = sale;
    $('sale-detail-title').textContent = `Receipt ${sale.receiptNumber}`;
    $('sale-detail-meta').textContent = `${new Date(sale.createdAt).toLocaleString()} · ${sale.tillName} · ${sale.cashierName} · total ${money(sale.total)}`;
    $('sale-items').innerHTML = sale.items
      .map(
        (i) => `<tr data-item="${escapeHtml(i.itemId)}"><td>${escapeHtml(i.name)}</td><td>${i.quantity}</td><td>${i.refunded}</td><td>${
          i.refundable > 0
            ? `<input class="refund-qty" type="number" min="0" max="${i.refundable}" value="0" aria-label="Refund how many ${escapeHtml(i.name)}" />`
            : '-'
        }</td><td>${money(i.lineTotal)}</td></tr>`,
      )
      .join('');
    $('sale-payments').innerHTML = sale.payments
      .map(
        (p) =>
          `<li>${escapeHtml(p.label)} ${money(p.amount)}${p.reference ? ` (ref ${escapeHtml(p.reference)})` : ''}${
            p.status === 'pending' ? ' — <strong>unconfirmed</strong>' : p.status === 'failed' ? ' — not received' : ''
          }</li>`,
      )
      .join('');
    $('sale-refunds').innerHTML = sale.refunds
      .map((r) => `<li>Refund ${escapeHtml(r.receiptNumber)}: ${money(r.total)}${r.payouts.length ? `, ${escapeHtml(refundHow(r))}` : ''}${r.reason ? ` (${escapeHtml(r.reason)})` : ''}</li>`)
      .join('');
    const left = sale.items.some((i) => i.refundable > 0);
    $('sale-refund').hidden = !left;
    $('sale-void').hidden = !left;
    $('sale-detail').hidden = false;
    tellUntold();
    return true;
  } catch (error) {
    if (turn !== state.saleTurn) return false;
    // The sale on the screen may be out of date: nothing is refunded from it.
    closeRefund();
    $('sale-refund').hidden = true;
    $('sale-void').hidden = true;
    $('sale-error').textContent = error.message;
    return false;
  }
}

/** "refund" (the items ticked) or "void" (everything left). */
function startRefund(kind) {
  const sale = state.foundSale;
  $('sale-message').textContent = '';
  $('sale-error').textContent = '';
  const lines = [...document.querySelectorAll('#sale-items tr[data-item]')]
    .map((row) => ({ itemId: row.dataset.item, quantity: Number(row.querySelector('.refund-qty')?.value ?? 0) }))
    .filter((line) => Number.isInteger(line.quantity) && line.quantity > 0);
  if (kind === 'refund' && lines.length === 0) {
    $('sale-error').textContent = 'Enter how many of each item to refund.';
    return;
  }
  state.refund = { sale, kind, lines, total: null };
  $('refund-payouts').querySelectorAll('.refund-payout').forEach((row) => row.remove());
  $('refund-payout-total').textContent = 'Working out the refund...';
  $('refund-manager').innerHTML = managerOptions();
  $('refund-pin').value = '';
  $('refund-reason').value = '';
  $('refund-summary').textContent =
    kind === 'void'
      ? `Void ${sale.receiptNumber}: refund everything not yet refunded and put it back in stock.`
      : `Refund ${lines.reduce((n, l) => n + l.quantity, 0)} item(s) from ${sale.receiptNumber}.`;
  $('refund-form').hidden = false;
  loadRefundSplit(sale, kind, lines);
}

/**
 * Ask the server what the refund comes to and what each way the customer paid
 * can still take, then show one row per way: the amount (filled with the
 * suggested split, cash first) and, for card/bank/MoMo, the reference of the
 * money sent back. The server checks every part again when the refund is given.
 */
async function loadRefundSplit(sale, kind, lines) {
  try {
    const preview = await api(`/api/sales/${encodeURIComponent(sale.saleId)}/${kind}`, {
      method: 'POST',
      body: JSON.stringify({ preview: true, ...(kind === 'refund' ? { lines } : {}) }),
    });
    if (state.foundSale !== sale || state.refund?.lines !== lines) return;
    state.refund.total = preview.refundedTotal;
    const ways = preview.methods.filter((m) => m.left > 0);
    if (ways.length === 0) {
      $('refund-payout-total').textContent = 'Nothing received on this sale can be given back yet (MoMo not confirmed?).';
      return;
    }
    $('refund-payouts').insertAdjacentHTML(
      'beforeend',
      ways
        .map(
          (m) => `<div class="refund-payout" data-method="${escapeHtml(m.refundMethod)}">
            <span class="payout-label">${escapeHtml(REFUND_LABELS[m.refundMethod] ?? m.refundMethod)}</span>
            <input class="payout-amount" inputmode="decimal" value="${toGhsText(m.suggested)}" aria-label="Amount ${escapeHtml(REFUND_LABELS[m.refundMethod] ?? m.refundMethod)}" />
            <small>up to ${money(m.left)}</small>
            ${m.refundMethod === 'cash' ? '' : `<input class="payout-ref" maxlength="64" placeholder="Reference of the money sent back" aria-label="Reference ${escapeHtml(REFUND_LABELS[m.refundMethod] ?? m.refundMethod)}" />`}
          </div>`,
        )
        .join(''),
    );
    updateRefundSplitTotal();
  } catch (error) {
    $('refund-payout-total').textContent = '';
    $('sale-error').textContent = error.message;
  }
}

function refundSplitParts() {
  return [...document.querySelectorAll('#refund-payouts .refund-payout')].map((row) => ({
    refundMethod: row.dataset.method,
    amount: parseGhs(row.querySelector('.payout-amount').value),
    reference: row.querySelector('.payout-ref')?.value.trim() ?? '',
  }));
}

function updateRefundSplitTotal() {
  const total = state.refund?.total;
  if (total == null) return;
  const parts = refundSplitParts();
  const given = parts.reduce((n, p) => n + (p.amount ?? 0), 0);
  $('refund-payout-total').textContent =
    given === total ? `Refund ${money(total)}.` : `Refund ${money(total)}: the amounts add up to ${money(given)}.`;
}

/**
 * The ids of refunds sent from this window whose outcome the cashier was not told
 * yet. A sale that is loaded with one of them says what to give back. Kept when
 * the page is loaded again; goes with the session. The sale's own list of refunds
 * shows how each one goes back to everybody.
 */
const untoldRefunds = () => JSON.parse(sessionStorage.getItem('till-refunds-untold') ?? '[]');
const setUntoldRefunds = (ids) => sessionStorage.setItem('till-refunds-untold', JSON.stringify(ids));

/** Say what to give back for a recorded refund. Said once: it is no longer untold. */
function tellRefund(refund) {
  setUntoldRefunds(untoldRefunds().filter((id) => id !== refund.refundSaleId));
  $('sale-message').textContent = `Refund ${refund.receiptNumber}: give back ${money(refund.refundedTotal)} (${refundHow(refund)}).`;
}

/** Tell the refund of the sale on the screen that is untold, if there is one: only where it can be read. */
function tellUntold() {
  if (state.refundInFlight || !$('sale-dialog').open) return;
  const refund = state.foundSale.refunds.find((r) => untoldRefunds().includes(r.refundSaleId));
  if (!refund) return;
  tellRefund(refund);
  printRefund(refund);
}

function printRefund(refund) {
  state.lastPrintedId = refund.refundSaleId;
  printReceipt(refund.refundSaleId, 'sale-print-status', 'sale-print-retry');
  refreshProducts();
}

/** Put the form away: what was typed, the manager's PIN too, was for that refund only. */
function closeRefund() {
  state.refund = null;
  $('refund-pin').value = '';
  $('refund-form').hidden = true;
}

/** While a refund is being sent or looked up, nothing in its window can be pressed. Null when that is over. */
function waitForRefund(text) {
  state.refundInFlight = text !== null;
  $('sale-dialog').inert = state.refundInFlight;
  if (!$('sale-dialog').open) $('sale-dialog').showModal(); // Escape was pressed in this very moment
  $('sale-message').textContent = text ?? '';
}

/**
 * Give the refund. The till records it only if the cashier has seen every refund
 * the sale has (`refundsSeen`), so it can't be recorded twice. If the answer gets
 * lost, the sale is loaded again: it lists the refund, by the id given here, or not.
 */
async function submitRefund(event) {
  event.preventDefault();
  if (state.refundInFlight || !state.refund) return;
  const { sale, kind, lines } = state.refund;
  const parts = refundSplitParts().filter((p) => p.amount !== 0);
  if (parts.some((p) => p.amount === null)) {
    $('sale-error').textContent = 'Enter each amount in GHS, for example 2.50.';
    return;
  }
  const refundId = newId();
  const body = {
    refundId,
    refundsSeen: sale.refunds.length,
    payouts: parts.map((p) => ({ refundMethod: p.refundMethod, amount: p.amount, ...(p.refundMethod === 'cash' ? {} : { reference: p.reference }) })),
    approval: { approverId: $('refund-manager').value, pin: $('refund-pin').value, reason: $('refund-reason').value },
    ...(kind === 'refund' ? { lines } : {}),
  };
  $('sale-error').textContent = '';
  setUntoldRefunds([...untoldRefunds(), refundId]);
  state.saleTurn += 1; // a sale that is still loading must not take this one's place
  waitForRefund('Recording the refund...');
  let given = null;
  let failure = null;
  try {
    given = await apiWithin(REFUND_WAIT_MS, `/api/sales/${encodeURIComponent(sale.saleId)}/${kind}`, { method: 'POST', body: JSON.stringify(body) });
  } catch (error) {
    failure = error;
  }

  if (given?.refundSaleId) {
    waitForRefund(null);
    tellRefund(given);
    await showSale(sale.saleId);
    printRefund(given);
    return;
  }
  const changed = failure?.body?.code === 'sale_changed';
  if (failure?.status && !changed) {
    // Refused: nothing was recorded, and the form stays to be corrected.
    waitForRefund(null);
    $('sale-error').textContent = failure.body?.code === 'approval_rejected' ? 'Manager PIN not accepted.' : failure.message;
    $('refund-pin').focus();
    return;
  }
  // No answer, or half of one, or another refund came first: the sale itself tells.
  waitForRefund('Looking the sale up...');
  const loaded = await showSale(sale.saleId);
  waitForRefund(null);
  if (loaded) tellUntold();
  if (!untoldRefunds().includes(refundId)) return;
  const noAnswer = `No answer from the till about the refund for ${sale.receiptNumber}`;
  if (changed) $('sale-error').textContent = 'The sale has changed: a refund was recorded meanwhile, so nothing more was recorded now. Look at its refunds before you refund more.';
  else if (loaded) $('sale-error').textContent = `${noAnswer}. It is not recorded so far: fill it in again, or open the sale once more later to be sure.`;
  else $('sale-error').textContent = `${noAnswer}. Open that sale again when the till answers: it shows if the refund is recorded.`;
}

async function voidCart() {
  if (state.checkoutInFlight) return;
  if (!confirm('Void this cart? Nothing has been sold; the items go back on the shelf.')) return;
  $('checkout-error').textContent = '';
  setCheckoutInFlight(true);
  try {
    // It may have been sold after all: then its receipt shows instead.
    if (!(await settleOpenSales('Void cart'))) return;
    await apiWithin(SETTLE_WAIT_MS, '/api/cart/void', { method: 'POST', body: JSON.stringify({ lines: cartLines() }) });
  } catch (error) {
    $('checkout-error').textContent = error.message;
    return;
  } finally {
    setCheckoutInFlight(false);
  }
  state.cart.clear();
  resetPayments();
  buyer.clear();
  renderCart();
  focusScan();
}

/* -------------------------------------------------------------------- wiring */

$('login-form').addEventListener('submit', login);
$('pair-form').addEventListener('submit', pairTill);
$('close-shift').addEventListener('click', closeShiftFlow);
$('manage').addEventListener('click', openManage);
$('manage-close').addEventListener('click', () => $('manage-dialog').close());
$('staff-form').addEventListener('submit', addStaff);
$('product-form').addEventListener('submit', addProduct);
$('stock-form').addEventListener('submit', receiveStock);
$('backup-now').addEventListener('click', backupNow);
$('logout').addEventListener('click', () => api('/api/logout', { method: 'POST' }).finally(showLogin));
$('open-shift').addEventListener('click', openShift);
$('checkout').addEventListener('click', () => checkout());
$('open-sale-same').addEventListener('click', () => answerOpenSale(true));
$('open-sale-keep').addEventListener('click', () => answerOpenSale(false));
$('open-sale-close').addEventListener('click', () => answerOpenSale(false));
$('receipt-close').addEventListener('click', () => $('receipt').close());
// However the receipt closes (button or Esc), the next scan goes in the box.
$('receipt').addEventListener('close', focusScan);
$('receipt-print-retry').addEventListener('click', () => printReceipt(state.lastSaleId));
$('find-sale').addEventListener('click', () => openFindSale());
$('cashup-rows').addEventListener('input', updateCashupTotal);
$('cashup-form').addEventListener('submit', submitCashup);
$('cashup-cancel').addEventListener('click', () => $('cashup-dialog').close());
$('zreport-print').addEventListener('click', printZReport);
$('zreport-close').addEventListener('click', () => $('zreport-dialog').close());
$('last-z').addEventListener('click', () => showZReport(state.lastClosedShiftId).catch((error) => alert(error.message)));
$('cash-limit-form').addEventListener('submit', saveCashLimit);
$('product-search-form').addEventListener('submit', scanSubmit);
$('product-search').addEventListener('input', () => {
  $('scan-message').textContent = '';
  filterCatalog();
});
$('import-preview').addEventListener('click', previewImport);
$('import-run').addEventListener('click', () => sendImport(false));
$('import-file').addEventListener('change', () => ($('import-run').disabled = true));
$('import-kind').addEventListener('change', () => ($('import-run').disabled = true));
$('sale-search-form').addEventListener('submit', searchSales);
$('sale-results').addEventListener('click', (event) => {
  const button = event.target.closest('.sale-pick');
  if (!button) return;
  // What was to be given back belongs to the sale opened before, never to this one.
  $('sale-message').textContent = '';
  showSale(button.dataset.sale);
});
$('sale-reprint').addEventListener('click', () => {
  state.lastPrintedId = state.foundSale.saleId;
  printReceipt(state.foundSale.saleId, 'sale-print-status', 'sale-print-retry');
});
$('sale-print-retry').addEventListener('click', () => printReceipt(state.lastPrintedId, 'sale-print-status', 'sale-print-retry'));
$('sale-refund').addEventListener('click', () => startRefund('refund'));
$('sale-void').addEventListener('click', () => startRefund('void'));
$('refund-payouts').addEventListener('input', updateRefundSplitTotal);
$('refund-form').addEventListener('submit', submitRefund);
$('refund-cancel').addEventListener('click', closeRefund);
$('sale-dialog').addEventListener('close', () => {
  if (state.refundInFlight) return $('sale-dialog').showModal(); // Escape: the answer is still to come
  closeRefund();
  state.saleTurn += 1; // a sale that is still loading is not shown, nor its refund told, in a closed window
});
$('sale-close').addEventListener('click', () => $('sale-dialog').close());
$('void-cart').addEventListener('click', voidCart);
$('cart-lines').addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  const productId = button.closest('li').dataset.product;
  const line = state.cart.get(productId);
  const action = button.dataset.cart;
  if (action === 'price') return changePrice(line);
  if (action === 'discount') return changeDiscount(line);
  if (action === 'inc') line.quantity += 1;
  if (action === 'dec' && line.quantity > 0) line.quantity -= 1;
  if (action === 'del' || line.quantity === 0) state.cart.delete(productId);
  renderCart();
});
$('catalog').addEventListener('click', (event) => {
  const card = event.target.closest('.product');
  if (card && !card.classList.contains('out-of-stock')) {
    addToCart(card.dataset.product);
    focusScan();
  }
});
$('payment-lines').addEventListener('input', (event) => {
  state.openSaleOnScreen = null;
  const row = event.target.closest('.payment-line');
  if (!row) return;
  const payment = state.payments[Number(row.dataset.index)];
  if (event.target.classList.contains('pay-amount')) payment.amount = event.target.value;
  if (event.target.classList.contains('pay-ref')) payment.reference = event.target.value;
  if (event.target.classList.contains('pay-tendered')) payment.tendered = event.target.value;
  updateRemaining();
});
$('payment-lines').addEventListener('change', (event) => {
  state.openSaleOnScreen = null;
  if (!event.target.classList.contains('pay-method')) return;
  const row = event.target.closest('.payment-line');
  state.payments[Number(row.dataset.index)].method = event.target.value;
  const reference = row.querySelector('.pay-ref');
  reference.hidden = !NEEDS_REFERENCE.has(event.target.value);
  reference.placeholder = REFERENCE_HINT[event.target.value] ?? 'Reference';
  row.querySelector('.pay-tendered').hidden = event.target.value !== 'cash';
  updateRemaining();
});
$('payment-lines').addEventListener('click', (event) => {
  if (!event.target.classList.contains('pay-remove')) return;
  state.payments.splice(Number(event.target.closest('.payment-line').dataset.index), 1);
  renderPayments();
});
$('add-payment').addEventListener('click', () => {
  const remaining = (state.quote?.total ?? 0) - (paymentsTotal() ?? 0);
  state.payments.push({ method: 'cash', amount: remaining > 0 ? toGhsText(remaining) : '', reference: '', tendered: '' });
  renderPayments();
});
$('approval-form').addEventListener('submit', submitApproval);
$('approval-cancel').addEventListener('click', () => $('approval-dialog').close());
$('sales-report').addEventListener('click', openReport);
$('report-run').addEventListener('click', runReport);
$('report-close').addEventListener('click', () => $('report-dialog').close());
$('momo-pending').addEventListener('click', openMomo);
$('momo-close').addEventListener('click', () => {
  $('momo-approval-form').hidden = true;
  $('momo-dialog').close();
});
$('momo-rows').addEventListener('click', (event) => {
  const row = event.target.closest('tr');
  if (event.target.classList.contains('momo-confirm')) askMomoApproval(row, 'confirm');
  if (event.target.classList.contains('momo-not-received')) askMomoApproval(row, 'not-received');
});
$('momo-approval-form').addEventListener('submit', submitMomoApproval);
$('momo-approval-cancel').addEventListener('click', () => ($('momo-approval-form').hidden = true));
$('discount-limit').addEventListener('click', changeDiscountLimit);

initSession();
