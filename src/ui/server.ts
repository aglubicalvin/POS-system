import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, relative as relativePath, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { all, get, run, transaction, type Db } from '../db/db.ts';
import { createApproval } from '../domain/approvals.ts';
import { appendAudit } from '../domain/audit.ts';
import {
  CheckoutError,
  checkout,
  quoteCheckout,
  type ApprovalAction,
  type CheckoutLineInput,
} from '../domain/checkout.ts';
import { createPayment, confirmPayment, failPayment, type PaymentMethod, type PaymentRow } from '../domain/payments.ts';
import { DomainError, domainErrorStatus } from '../domain/errors.ts';
import { cashierDiscountLimitBp, cashVarianceLimit, percentText, setCashierDiscountLimitBp, setCashVarianceLimit } from '../domain/settings.ts';
import {
  findPaymentRow,
  initiateMobileMoneyPayment,
  paymentStatusView,
  verifyMobileMoneyPayment,
  type MomoProvider,
} from '../domain/momo.ts';
import { createProduct, getProduct, getProductBySku, listProducts, updateProduct, type ProductRow } from '../domain/products.ts';
import { isUuid } from '../domain/ids.ts';
import { receiveGoods } from '../domain/inventory.ts';
import { isPin, listStaff, PIN_RULE, setStaffActive, setStaffPin, timesTurnedOff } from '../domain/staff.ts';
import { listSuppliers, saveSupplier, supplierOfDelivery } from '../domain/suppliers.ts';
import { BackupError, type BackupService } from '../ops/backup.ts';
import { buildReceiptView, type PrintService } from '../print/print-service.ts';
import { PrinterError } from '../print/printers.ts';
import { loadBrand, type LoadedBrand } from '../brand/loader.ts';
import { serveOffice, type OfficeDatabase } from './office-page.ts';
import type { Sealer } from '../domain/sealed-payload.ts';
import { ShopDesk, type ShopConnectionParts } from './shop-desk.ts';
import { brandTokensCss, isSafeAssetName } from './static/brand/brand-pack.js';
import { layoutText, receiptLayout } from '../print/receipt.ts';
import { closeShift, countDenominations, expectedCash, getShift, openShift, openShiftForDevice, type DenominationCount } from '../domain/shifts.ts';
import { activityLog } from '../reports/activity-log.ts';
import { PhoneLookups } from '../domain/phone-lookups.ts';
import { customerOfSale, readSaleCustomer, searchText, wholePhone } from '../domain/shop-customers.ts';
import { salesHistory, salesReport } from '../reports/sales.ts';
import { zReport, zReportLayout } from '../reports/z-report.ts';
import { encodeEscPos } from '../print/receipt.ts';
import { pairTillByName, resolveCredential } from '../domain/pairing.ts';
import { can, type Capability, type Role } from '../domain/permissions.ts';
import { createUser, getUser, verifyPin } from '../domain/users.ts';
import {
  NothingToRefundError,
  refundableMoney,
  refundedByItem,
  previewRefund,
  refundSale,
  remainingRefundLines,
  type RefundLine,
  type RefundMethodInput,
} from '../domain/sales.ts';
import { listSaleItems } from '../domain/checkout.ts';
import { importCsv, productDetails, type ImportKind } from '../domain/import.ts';
import { paymentLabel } from '../print/print-service.ts';

/** 
 * The first slice of the Till UI: a cashier-facing web app over the REAL domain 
 * layer, so checkout is exactly the atomic, permission-checked, outbox-enqueued 
 * `checkout()` the sync tests exercise — the UI adds no business rules. 
 * 
 * Endpoints (JSON): 
 *   Every /api/ call must come from a known till: a paired browser sends its
 *   credential in `X-Till-Device`; the server PC's own browser (loopback only)
 *   is the till named by `TillUiOptions.deviceId`. Anything else gets 401
 *   `device_not_paired`, except the two pairing calls below.
 *   GET  /api/pair/admins      — admins who can pair a till (names only)
 *   POST /api/pair             — an admin's PIN pairs this browser as till `name`
 *   GET  /api/users            — active users with PINs, for the login screen
 *   POST /api/login            — PIN gate with device binding + lockout; PIN
 *                                attempts are rate-limited per network address
 *   POST /api/logout           — forget the session 
 *   GET  /api/products         — active catalog with on-hand stock 
 *   GET  /api/shift            — the device's open shift, if any 
 *   POST /api/shift            — open a shift for the logged-in user 
 *   POST /api/shift/close      — cash-up: counted cash vs expected; a variance
 *                                over the threshold needs a manager PIN
 *   POST /api/users            — admins: add a cashier, manager or admin with a PIN (audited)
 *   POST /api/products         — managers/admins: add a product (audited)
 *   GET  /api/staff            — admins: everybody, also who is turned off
 *   POST /api/staff            — admins: turn somebody off or on (`isActive`), or give them
 *                                a new `pin`; either ends their logins (audited)
 *   GET  /api/products/all     — managers/admins: every product, also what is turned off
 *   POST /api/products/:id     — edit a product or turn it off or on (`isActive`;
 *                                managers/admins only; audited)
 *   POST /api/stock/receive    — managers/admins: record a delivery (audited); with a
 *                                `deliveryId`, sending it again adds nothing
 *   GET  /api/backup           — admins: backup folder and last backup
 *   POST /api/backup           — admins: back up now (audited)
 *   GET  /api/reports/sales    — managers/admins: sales with from/to (dates, inclusive)
 *                                and cashier filters; received vs unconfirmed money
 *   GET  /api/activity         — managers/admins: the activity log by day, person and type,
 *                                50 at a time, with only the details on an action's list
 *   POST /api/sales/history    — reads only: sales by day, receipt number, customer and way
 *                                of paying, 50 at a time: a cashier's own; everybody's for
 *                                managers/admins. The filters come in the body
 *   POST /api/quote            — price a cart without saving; lists approvals needed
 *   POST /api/checkout         — needs an open shift on this till; approvals, sale, stock
 *                                and every payment line in ONE transaction; payments
 *                                must add up to the total;
 *                                no overselling; price changes and discounts above
 *                                5% by a cashier need a manager PIN (`approval`)
 *   GET  /api/payments/unconfirmed — MoMo taken by hand, not yet confirmed
 *   POST /api/payments/:id/confirm — mark hand-taken MoMo as received
 *   POST /api/payments/mobile-money/initiate — hand a pending MoMo attempt to the
 *                                configured provider (idempotent; 503 without one)
 *   GET  /api/payments/:id     — cashier's status poll; verifying a pending MoMo
 *                                attempt against the provider's verdict
 *   /api/shop/…                — the office's lists, the sync, and customers typed in here
 *                                (see shop-desk.ts)
 * Pages: `/` is the till. `/office` is for managers and admins and talks to the shop's
 * database itself (see office-page.ts).
 *
 * Not in this slice yet (see docs/roadmap.md): voids/refunds, receipt printing,
 * cash-up, push webhooks on the till host (the Kotlin server is the webhook
 * endpoint), the Capacitor shell and an Android SQLite binding.
 */

export interface TillUiOptions {
  /** IP:port to bind; port 0 (default in tests) picks a free one. Defaults to 127.0.0.1. */
  port?: number;
  host?: string;
  /**
   * The device id of the till on the server PC itself. It applies ONLY to
   * requests from a loopback address; every other browser must be paired.
   */
  deviceId?: string;
  /** Addresses treated as the server PC itself. Tests pass [] to act as the shop network. */
  loopbackAddresses?: readonly string[];
  /** A session ends after this long without a request. Default 8 hours. */
  sessionIdleMs?: number;
  /** Wrong PINs allowed per network address per window before 429. Default 10 per 5 minutes. */
  pinFailureLimit?: number;
  pinFailureWindowMs?: number;
  /**
   * The till's mobile-money vendor adapter. Absent on a till that must not
   * initiate MoMo: initiation then fails closed (HTTP 503) and pending
   * attempts stay pending until a provider is attached.
   */
  momoProvider?: MomoProvider;
  /** Daily backups to a second disk or USB drive; absent when none is set up. */
  backups?: BackupService;
  /** Receipt printers (per till) and the shop name on receipts. */
  printing?: PrintService;
  /**
   * The brand pack the till shows (a folder in brandsDir). Unset: the neutral
   * pack. A missing or broken pack logs an error and falls back to the neutral one.
   */
  brand?: string;
  /** Where the brand packs are. Default: src/ui/static/brands. */
  brandsDir?: string;
  /** The database behind the office pages (/office). Absent while the till is not connected. */
  office?: OfficeDatabase;
  /** The sync with the office and the key for what waits for it. Absent while the till has no shop key. */
  shop?: ShopConnectionParts;
}

export interface TillUiHandle {
  server: Server;
  port: number;
  close(): Promise<void>;
}

interface Session {
  userId: string;
  fullName: string;
  role: Role;
  deviceId: string;
  lastSeenAt: number;
  /** The hash of the PIN that this login was made with. With another one in the database, the login is over. */
  pinHash: string | null;
  /** How often this person had been turned off by then. One more, and the login is over, also when they are on again. */
  timesTurnedOff: number;
}

const DEFAULT_LOOPBACK = ['127.0.0.1', '::1', '::ffff:127.0.0.1'] as const;
const DEFAULT_SESSION_IDLE_MS = 8 * 60 * 60 * 1000;

/**
 * Wrong PINs per network address, counted BEFORE any PIN is checked, so a
 * device on the network cannot guess PINs quickly, nor lock staff out by
 * spending each account's own lockout attempts.
 */
class PinAttemptLimiter {
  private readonly failures = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;
  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  private recent(key: string, now: number): number[] {
    const kept = (this.failures.get(key) ?? []).filter((at) => now - at < this.windowMs);
    if (kept.length === 0) this.failures.delete(key);
    else this.failures.set(key, kept);
    return kept;
  }

  blocked(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length >= this.limit;
  }

  fail(key: string, now = Date.now()): void {
    this.failures.set(key, [...this.recent(key, now), now]);
  }
}

interface RouteContext {
  db: Db;
  sessions: Map<string, Session>;
  /**
   * Checkout keys whose till was told "not saved": such a sale may still be on its way, and is refused.
   * In memory is enough: a request can't outlive the server process it was sent to.
   */
  givenUpCheckouts: Set<string>;
  localDeviceId: string | undefined;
  loopback: ReadonlySet<string>;
  sessionIdleMs: number;
  pins: PinAttemptLimiter;
  /** Whole telephones that each person looked up. */
  phones: PhoneLookups;
  momoProvider: MomoProvider | undefined;
  backups: BackupService | undefined;
  printing: PrintService | undefined;
  brand: LoadedBrand;
  office: OfficeDatabase | undefined;
  desk: ShopDesk;
  /** Opens the customers' names. Absent while the till has no shop key. */
  sealer: Sealer | undefined;
}

const TOO_MANY = { code: 'too_many_attempts', error: 'too many wrong PINs from this till; wait a few minutes and try again' };

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const IMAGE_MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp' };

const STATIC_DIR = join(fileURLToPath(import.meta.url), '..', 'static');

export function startTillUi(db: Db, options: TillUiOptions = {}): Promise<TillUiHandle> {
  const context: RouteContext = {
    db,
    sessions: new Map<string, Session>(),
    givenUpCheckouts: new Set<string>(),
    localDeviceId: options.deviceId,
    loopback: new Set(options.loopbackAddresses ?? DEFAULT_LOOPBACK),
    sessionIdleMs: options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS,
    phones: new PhoneLookups(60, 60 * 60 * 1000),
    pins: new PinAttemptLimiter(options.pinFailureLimit ?? 10, options.pinFailureWindowMs ?? 5 * 60 * 1000),
    momoProvider: options.momoProvider,
    backups: options.backups,
    printing: options.printing,
    brand: loadBrand({ packsDir: options.brandsDir ?? join(STATIC_DIR, 'brands'), id: options.brand }),
    office: options.office,
    desk: new ShopDesk(db, options.shop),
    sealer: options.shop?.sealer,
  };

  const server = createServer((req, res) => {
    route(context, req, res).catch((error) => {
      // A rule the domain refused is the caller's problem (4xx, with its message);
      // anything else is a fault: logged here, generic body out.
      const status = domainErrorStatus(error);
      if (status !== undefined) return respondJson(res, status, { error: (error as Error).message });
      // Another connection held the write lock longer than the till waits: nothing
      // was written (the transaction rolled back), and trying again will work.
      if (isDatabaseBusy(error)) {
        console.warn(`till: ${req.method} ${pathOf(req)}: database busy, answered 503`);
        return respondJson(res, 503, { code: 'busy', retryable: true, error: 'the till is busy: try again in a moment' });
      }
      console.error(`till: ${req.method} ${pathOf(req)} failed`, error);
      respondJson(res, 500, { error: 'internal error' });
    });
  });

  return new Promise((resolvePromise, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') reject(new Error('could not determine the bound port'));
      else resolvePromise({ server, port: address.port, close: () => closeQuietly(server) });
    });
  });
}

function closeQuietly(server: Server): Promise<void> {
  return new Promise((resolvePromise) => {
    server.close(() => resolvePromise());
  });
}

async function route(context: RouteContext, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const { db, sessions, momoProvider } = context;
  const url = (req.url ?? '/').split('?')[0]!;
  const method = req.method ?? 'GET';
  const address = req.socket.remoteAddress ?? 'unknown';

  if (method === 'GET' && (url === '/brand/brand.json' || url === '/brand/tokens.css' || url.startsWith('/brand-pack/'))) {
    return serveBrand(context.brand, res, url);
  }

  if (method === 'GET' && serveOffice(context.office, url, res)) return;

  if (method === 'GET' && !url.startsWith('/api/')) {
    // Brand packs are served only through /brand-pack/ (the active pack's logos).
    if (/^\/brands(?:\/|%2f|$)/i.test(url)) return respondJson(res, 404, { error: 'not found' });
    return serveStatic(res, url === '/' ? 'index.html' : url.slice(1));
  }

  // ---- Pairing: the only calls an unpaired browser may make -------------

  if (method === 'GET' && url === '/api/pair/admins') {
    const admins = db
      .prepare("SELECT user_id, full_name FROM users WHERE role = 'admin' AND is_active = 1 AND pin_hash IS NOT NULL ORDER BY full_name")
      .all() as Array<{ user_id: string; full_name: string }>;
    return respondJson(res, 200, admins.map((a) => ({ userId: a.user_id, fullName: a.full_name })));
  }

  if (method === 'POST' && url === '/api/pair') {
    const body = await readJson(req);
    const name = optionalString(body, 'name') ?? '';
    const adminId = optionalString(body, 'adminId') ?? '';
    const pin = optionalString(body, 'pin') ?? '';
    if (context.pins.blocked(address)) return respondJson(res, 429, TOO_MANY);
    const admin = getUser(db, adminId);
    // An admin's PIN is checked against no particular till (admins are shop-wide).
    const verdict = admin?.device_id ? { ok: false, reason: 'device-mismatch' as const } : verifyPin(db, adminId, pin, '');
    if (!verdict.ok || !verdict.user) {
      context.pins.fail(address);
      return respondJson(res, 401, { error: 'admin PIN not accepted', reason: verdict.reason });
    }
    if (verdict.user.role !== 'admin') return respondJson(res, 403, { error: 'only an admin can pair a till' });
    const pairing = pairTillByName(db, { name, pairedBy: verdict.user.user_id });
    return respondJson(res, 201, pairing);
  }

  // ---- Which till is this? ------------------------------------------------

  const tillDeviceId = identifyTill(context, req, address);
  if (!tillDeviceId) {
    return respondJson(res, 401, {
      code: 'device_not_paired',
      error: 'this till is not paired with the till server: ask an admin to pair it',
    });
  }

  if (method === 'POST' && url === '/api/login') {
    const body = await readJson(req);
    const deviceId = tillDeviceId;
    if (context.pins.blocked(address)) return respondJson(res, 429, TOO_MANY);
    const userId = optionalString(body, 'userId') ?? '';
    const turnedOff = timesTurnedOff(db, userId); // before the PIN: who is turned off meanwhile is out
    const result = verifyPin(db, userId, optionalString(body, 'pin') ?? '', deviceId);
    if (!result.ok || !result.user) {
      if (result.reason === 'bad-pin' || result.reason === 'unknown-user' || result.reason === 'no-pin') context.pins.fail(address);
      return respondJson(res, 401, { ok: false, reason: result.reason });
    }
    const token = randomUUID();
    sessions.set(token, {
      userId: result.user.user_id,
      fullName: result.user.full_name,
      role: result.user.role,
      deviceId,
      lastSeenAt: Date.now(),
      pinHash: result.user.pin_hash,
      timesTurnedOff: turnedOff,
    });
    return respondJson(res, 200, {
      token,
      user: { userId: result.user.user_id, fullName: result.user.full_name, role: result.user.role },
    });
  }

  if (method === 'GET' && url === '/api/users') {
    const users = (
      db
        .prepare('SELECT user_id, full_name, role FROM users WHERE is_active = 1 AND pin_hash IS NOT NULL')
        .all() as Array<{ user_id: string; full_name: string; role: string }>
    ).map((u) => ({ userId: u.user_id, fullName: u.full_name, role: u.role }));
    return respondJson(res, 200, users);
  }

  // Asked every few seconds, so before the login: it must not keep somebody logged in.
  if (method === 'GET' && url === '/api/shop/status') return respondJson(res, 200, context.desk.status());

  const session = authenticate(context, req, tillDeviceId);
  if (session === 'ended') {
    return respondJson(res, 401, { code: 'login_ended', error: 'An admin has ended your login: you were turned off, or your PIN is a new one.' });
  }
  if (!session) return respondJson(res, 401, { error: 'log in first' });

  if (url.startsWith('/api/shop/')) {
    const body = method === 'POST' ? await readJson(req) : {};
    const tooMany = url === '/api/shop/customers/find' && tooManyPhones(context, session.userId, body.text);
    if (tooMany) return respondJson(res, 429, tooMany);
    const answer = await context.desk.answer(`${method} ${url}`, session, body, (approval, capability) =>
      checkManagerApproval(context, session, { approval }, 'customer', address, capability));
    // Customers' names: no browser keeps a copy.
    return respondJson(res, answer?.status ?? 404, answer?.body ?? { error: 'not found' }, { 'cache-control': 'no-store' });
  }

  if (method === 'POST' && url === '/api/logout') {
    const token = bearer(req);
    if (token) sessions.delete(token);
    return respondJson(res, 200, { ok: true });
  }

  if (method === 'GET' && url === '/api/products') {
    const details = productDetails(db);
    const products = listProducts(db).map((product) => ({
      barcode: details.get(product.product_id)?.barcode ?? null,
      serialTracked: details.get(product.product_id)?.serialTracked ?? false,
      productId: product.product_id,
      sku: product.sku,
      name: product.name,
      unitPrice: product.unit_price,
      taxRateBp: product.tax_rate_bp,
      lowStockThreshold: product.low_stock_threshold,
      isTaxed: product.tax_rate_bp > 0,
      onHand:
        get<{ quantity: number }>(db, 'SELECT quantity FROM stock_on_hand WHERE product_id = ?', product.product_id)
          ?.quantity ?? 0,
    }));
    return respondJson(res, 200, products);
  }

  if (method === 'GET' && url === '/api/products/all') {
    if (!can(session.role, 'price.override')) return respondJson(res, 403, { error: 'only a manager or admin can see every product' });
    const stock = new Map(all<{ product_id: string; quantity: number }>(db, 'SELECT product_id, quantity FROM stock_on_hand').map((row) => [row.product_id, row.quantity]));
    const products = listProducts(db, true).map((product) => ({
      productId: product.product_id,
      sku: product.sku,
      name: product.name,
      unitPrice: product.unit_price,
      onHand: stock.get(product.product_id) ?? 0,
      isActive: product.is_active === 1,
    }));
    return respondJson(res, 200, { products });
  }

  if (method === 'GET' && url.startsWith('/api/products/') && url !== '/api/products') {
    const product = getProduct(db, url.slice('/api/products/'.length));
    if (!product) return respondJson(res, 404, { error: 'product not found' });
    return respondJson(res, 200, productFor(session.role, product));
  }

  if (method === 'POST' && url.startsWith('/api/products/') && url !== '/api/products') {
    // Changing the catalog changes what every later sale charges: managers and
    // admins only, and every change is written to the audit log.
    if (!can(session.role, 'price.override')) {
      return respondJson(res, 403, { error: 'only a manager or admin can change products or prices' });
    }
    const productId = url.slice('/api/products/'.length);
    const body = await readJson(req);
    if (!getProduct(db, productId)) return respondJson(res, 404, { error: 'product not found' });
    const sku = optionalString(body, 'sku');
    const name = optionalString(body, 'name')?.trim();
    if (body.version !== undefined && !Number.isInteger(body.version)) {
      return respondJson(res, 400, { error: 'version must be a whole number' });
    }
    if (body.isActive !== undefined && typeof body.isActive !== 'boolean') {
      return respondJson(res, 400, { error: 'isActive must be true or false' });
    }
    if (name === '') return respondJson(res, 400, { error: 'name is required' });
    const taken = sku === undefined ? undefined : getProductBySku(db, sku.trim());
    if (taken && taken.product_id !== productId) return respondJson(res, 409, { error: skuTaken(taken) });
    const row = transaction(db, () => {
      // Read inside the transaction, so the audit's old values are the ones this edit replaced.
      const existing = getProduct(db, productId);
      if (!existing) return null;
      // A partial edit keeps the fields it doesn't name. What is wrong with a number, updateProduct says.
      const changed = updateProduct(db, {
        deviceId: session.deviceId,
        productId,
        version: body.version as number | undefined,
        sku,
        name,
        unitPrice: body.unitPrice as number | undefined,
        costPrice: body.costPrice as number | undefined,
        taxRateBp: body.taxRateBp as number | undefined,
        lowStockThreshold: body.lowStockThreshold as number | undefined,
        isActive: body.isActive as boolean | undefined,
      });
      if (changed.version === existing.version) return changed; // it was like that already
      appendAudit(db, {
        deviceId: session.deviceId,
        actorId: session.userId,
        action: 'product.updated',
        entityType: 'product',
        entityId: productId,
        occurredAt: changed.updated_at,
        details: {
          sku: changed.sku,
          oldPrice: existing.unit_price,
          newPrice: changed.unit_price,
          oldCostPrice: existing.cost_price,
          newCostPrice: changed.cost_price,
          version: changed.version,
          ...(changed.is_active === existing.is_active ? {} : { isActive: { from: existing.is_active === 1, to: changed.is_active === 1 } }),
        },
      });
      return changed;
    });
    if (!row) return respondJson(res, 404, { error: 'product not found' });
    return respondJson(res, 200, productFor(session.role, row));
  }

  // ---- Shop setup from inside the till ----------------------------------

  if (url === '/api/staff' && (method === 'GET' || method === 'POST')) {
    if (!can(session.role, 'user.manage')) return respondJson(res, 403, { error: 'only an admin can see or change staff' });
    if (method === 'GET') return respondJson(res, 200, { staff: listStaff(db) }, { 'cache-control': 'no-store' });
    const body = await readJson(req);
    const change = { userId: optionalString(body, 'userId') ?? '', by: session };
    if (body.isActive !== undefined) {
      if (typeof body.isActive !== 'boolean') return respondJson(res, 400, { error: 'isActive must be true or false' });
      return respondJson(res, 200, setStaffActive(db, { ...change, isActive: body.isActive }));
    }
    const pin = optionalString(body, 'pin');
    if (pin === undefined) return respondJson(res, 400, { error: 'send isActive or pin' });
    const person = setStaffPin(db, { ...change, pin });
    // `authenticate` ends every login that was made with the old PIN. An admin's own window here stays as it is.
    if (person.userId === session.userId) session.pinHash = getUser(db, person.userId)?.pin_hash ?? null;
    return respondJson(res, 200, person);
  }

  if (method === 'POST' && url === '/api/users') {
    if (!can(session.role, 'user.manage')) return respondJson(res, 403, { error: 'only an admin can add staff' });
    const body = await readJson(req);
    const fullName = (optionalString(body, 'fullName') ?? '').trim();
    const role = optionalString(body, 'role');
    const pin = optionalString(body, 'pin') ?? '';
    if (!fullName || fullName.length > 60) return respondJson(res, 400, { error: 'fullName is required (at most 60 characters)' });
    if (role !== 'cashier' && role !== 'manager' && role !== 'admin') {
      return respondJson(res, 400, { error: 'role must be cashier, manager or admin' });
    }
    if (!isPin(pin)) return respondJson(res, 400, { error: PIN_RULE });
    const user = transaction(db, () => {
      // Shop-wide: staff can log in at any of the shop's tills.
      const created = createUser(db, { fullName, role, pin, emittedByDevice: session.deviceId });
      appendAudit(db, {
        deviceId: session.deviceId,
        actorId: session.userId,
        action: 'user.created',
        entityType: 'user',
        entityId: created.user_id,
        details: { fullName, role },
      });
      return created;
    });
    return respondJson(res, 201, { userId: user.user_id, fullName: user.full_name, role: user.role });
  }

  if (method === 'POST' && url === '/api/products') {
    if (!can(session.role, 'price.override')) return respondJson(res, 403, { error: 'only a manager or admin can add products' });
    const body = await readJson(req);
    const sku = (optionalString(body, 'sku') ?? '').trim();
    const name = (optionalString(body, 'name') ?? '').trim();
    if (!sku || sku.length > 40) return respondJson(res, 400, { error: 'sku is required (at most 40 characters)' });
    if (!name || name.length > 80) return respondJson(res, 400, { error: 'name is required (at most 80 characters)' });
    const taken = getProductBySku(db, sku);
    if (taken) return respondJson(res, 409, { error: skuTaken(taken) });
    const unitPrice = optionalNumber(body, 'unitPrice');
    if (unitPrice === undefined) return respondJson(res, 400, { error: 'unitPrice is required (pesewas)' });
    const costPrice = optionalNumber(body, 'costPrice');
    const taxRateBp = optionalNumber(body, 'taxRateBp');
    const lowStockThreshold = optionalNumber(body, 'lowStockThreshold');
    if (lowStockThreshold !== undefined && (!Number.isInteger(lowStockThreshold) || lowStockThreshold < 0)) {
      return respondJson(res, 400, { error: 'lowStockThreshold must be a non-negative whole number' });
    }
    const product = transaction(db, () => {
      const created = createProduct(db, {
        deviceId: session.deviceId,
        sku,
        name,
        unitPrice,
        ...(costPrice === undefined ? {} : { costPrice }),
        ...(taxRateBp === undefined ? {} : { taxRateBp }),
        ...(lowStockThreshold === undefined ? {} : { lowStockThreshold }),
      });
      appendAudit(db, {
        deviceId: session.deviceId,
        actorId: session.userId,
        action: 'product.created',
        entityType: 'product',
        entityId: created.product_id,
        details: { sku, name, unitPrice, costPrice: created.cost_price, taxRateBp: created.tax_rate_bp },
      });
      return created;
    });
    return respondJson(res, 201, {
      productId: product.product_id,
      sku: product.sku,
      name: product.name,
      unitPrice: product.unit_price,
      costPrice: product.cost_price,
      taxRateBp: product.tax_rate_bp,
      lowStockThreshold: product.low_stock_threshold,
    });
  }

  if (method === 'POST' && url === '/api/stock/receive') {
    // Receiving changes what the shop holds and what it is worth: managers and admins.
    if (!can(session.role, 'stock.adjust')) return respondJson(res, 403, { error: 'only a manager or admin can receive stock' });
    const body = await readJson(req);
    // The till gives each delivery an id. One that is recorded already (pressed twice,
    // or its answer got lost) is not added again, whatever is sent with it now: the
    // answer says what is recorded.
    const deliveryId = body.deliveryId;
    if (deliveryId !== undefined) {
      if (typeof deliveryId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(deliveryId)) {
        throw new BadRequestError('deliveryId must be a UUID');
      }
      const before = get<{ productId: string; onHand: number; quantity: number; productName: string; supplierName: string; reference: string | null }>(
        db,
        `SELECT i.product_id AS productId, COALESCE(h.quantity, 0) AS onHand, i.quantity, p.name AS productName, s.name AS supplierName, g.reference
           FROM goods_received g
           JOIN goods_received_items i ON i.grn_id = g.grn_id
           JOIN products p ON p.product_id = i.product_id
           JOIN suppliers s ON s.supplier_id = g.supplier_id
           LEFT JOIN stock_on_hand h ON h.product_id = i.product_id
          WHERE g.grn_id = ?`,
        deliveryId,
      );
      if (before) {
        const { productId: recordedId, onHand, ...recorded } = before;
        return respondJson(res, 409, {
          code: 'delivery_recorded',
          error: 'this delivery is already recorded; nothing was added',
          grnId: deliveryId,
          productId: recordedId,
          onHand,
          recorded,
        });
      }
    }
    const productId = optionalString(body, 'productId') ?? '';
    const quantity = optionalNumber(body, 'quantity');
    const unitCost = optionalNumber(body, 'unitCost');
    const supplierName = (optionalString(body, 'supplierName') ?? '').trim();
    const reference = (optionalString(body, 'reference') ?? '').trim();
    if (!productId) return respondJson(res, 400, { error: 'productId is required' });
    if (quantity === undefined || !Number.isInteger(quantity) || quantity <= 0) {
      return respondJson(res, 400, { error: 'quantity must be a whole number above 0' });
    }
    if (unitCost === undefined || !Number.isInteger(unitCost) || unitCost < 0) {
      return respondJson(res, 400, { error: 'unitCost must be a non-negative whole number of pesewas' });
    }
    if (!supplierName || supplierName.length > 80) return respondJson(res, 400, { error: 'supplierName is required (at most 80 characters)' });
    if (reference.length > 64) return respondJson(res, 400, { error: 'reference is at most 64 characters' });
    const received = transaction(db, () => {
      const supplier = supplierOfDelivery(db, session, supplierName);
      return receiveGoods(db, {
        grnId: deliveryId,
        deviceId: session.deviceId,
        supplierId: supplier.supplier_id,
        receivedBy: session.userId,
        reference: reference || `TILL-${new Date().toISOString().slice(0, 10)}`,
        lines: [{ productId, quantity, unitCost }],
      });
    });
    const onHandNow = get<{ quantity: number }>(db, 'SELECT quantity FROM stock_on_hand WHERE product_id = ?', productId)?.quantity ?? 0;
    return respondJson(res, 201, { grnId: received.grnId, productId, onHand: onHandNow });
  }

  if (url === '/api/suppliers' && (method === 'GET' || method === 'POST')) {
    if (!can(session.role, 'supplier.manage')) return respondJson(res, 403, { error: 'only a manager or admin can see or change suppliers' });
    if (method === 'GET') return respondJson(res, 200, { suppliers: listSuppliers(db) }, { 'cache-control': 'no-store' });
    const body = await readJson(req);
    const supplierId = optionalString(body, 'supplierId') ?? '';
    if (!isUuid(supplierId)) throw new BadRequestError('supplierId must be a UUID');
    return respondJson(res, 200, saveSupplier(db, {
      supplierId,
      deviceId: session.deviceId,
      userId: session.userId,
      name: optionalString(body, 'name') ?? '',
      phone: optionalString(body, 'phone'),
      email: optionalString(body, 'email'),
      updatedAt: optionalString(body, 'updatedAt'),
    }));
  }

  if (method === 'GET' && url === '/api/activity') {
    if (!can(session.role, 'activity.view')) return respondJson(res, 403, { error: 'only a manager or admin can read the activity log' });
    const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
    return respondJson(res, 200, activityLog(db, query), { 'cache-control': 'no-store' });
  }

  if (url === '/api/backup' && (method === 'GET' || method === 'POST')) {
    if (!can(session.role, 'user.manage')) return respondJson(res, 403, { error: 'only an admin can manage backups' });
    const backups = context.backups;
    if (method === 'GET') {
      return respondJson(res, 200, backups ? backups.status() : { backupDir: null, keepDays: null, lastBackupAt: null, lastFile: null, lastError: null });
    }
    await readJson(req);
    if (!backups) return respondJson(res, 409, { error: 'no backup folder is set for this till (backupDir in till.config.json)' });
    try {
      const made = await backups.backupNow();
      appendAudit(db, {
        deviceId: session.deviceId,
        actorId: session.userId,
        action: 'backup.created',
        entityType: 'backup',
        entityId: made.file,
        details: { file: made.file, bytes: made.bytes, removed: made.removed.length },
      });
      return respondJson(res, 201, { file: made.file, at: made.at, bytes: made.bytes });
    } catch (error) {
      if (error instanceof BackupError) return respondJson(res, 503, { error: error.message });
      throw error;
    }
  }

  // ---- Till settings ---------------------------------------------------

  if (method === 'GET' && url === '/api/settings') {
    return respondJson(res, 200, { cashierDiscountLimitBp: cashierDiscountLimitBp(db), cashVarianceLimit: cashVarianceLimit(db) });
  }

  if (method === 'POST' && url === '/api/settings/cash-variance-limit') {
    if (!can(session.role, 'shift.approve')) {
      return respondJson(res, 403, { error: 'only a manager or admin can change the cash-up limit' });
    }
    const body = await readJson(req);
    try {
      return respondJson(res, 200, { cashVarianceLimit: setCashVarianceLimit(db, { limit: body.limit, userId: session.userId, deviceId: session.deviceId }) });
    } catch (error) {
      return handleDomainError(res, error);
    }
  }

  if (method === 'POST' && url === '/api/settings/discount-limit') {
    if (!can(session.role, 'settings.discount')) {
      return respondJson(res, 403, { error: 'only a manager or admin can change the discount limit' });
    }
    const body = await readJson(req);
    try {
      const limitBp = setCashierDiscountLimitBp(db, { limitBp: body.limitBp, userId: session.userId, deviceId: session.deviceId });
      return respondJson(res, 200, { cashierDiscountLimitBp: limitBp });
    } catch (error) {
      return handleDomainError(res, error);
    }
  }

  if (method === 'GET' && url === '/api/shift') {
    const shift = openShiftForDevice(db, session.deviceId);
    const lastClosed = get<{ shift_id: string }>(
      db,
      "SELECT shift_id FROM shifts WHERE device_id = ? AND status = 'closed' ORDER BY closed_at DESC LIMIT 1",
      session.deviceId,
    );
    return respondJson(res, 200, {
      lastClosedShiftId: lastClosed?.shift_id ?? null,
      shiftId: shift?.shift_id ?? null,
      openedAt: shift?.opened_at ?? null,
      status: shift?.status ?? null,
    });
  }

  if (method === 'POST' && url === '/api/shift') {
    const body = await readJson(req);
    const shift = openShift(db, {
      deviceId: session.deviceId,
      userId: session.userId,
      openingFloat: optionalNumber(body, 'openingFloat') ?? 0,
    });
    return respondJson(res, 200, { shiftId: shift.shift_id, openedAt: shift.opened_at });
  }

  if (method === 'POST' && url === '/api/shift/close') {
    // Read the body first: from here to the write nothing awaits, so two
    // cash-ups of one shift cannot both see it open.
    const body = await readJson(req);
    let cashCount = optionalNumber(body, 'cashCount');
    let denominations: DenominationCount | undefined;
    if (body.denominations !== undefined) {
      const counted = countDenominations(body.denominations);
      if (cashCount !== undefined && cashCount !== counted.total) {
        return respondJson(res, 400, { error: `the notes and coins add up to ${ghs(counted.total)}, not ${ghs(cashCount)}` });
      }
      cashCount = counted.total;
      denominations = counted.counts;
    }
    if (cashCount === undefined) {
      return respondJson(res, 400, { error: 'count the drawer: denominations (notes and coins) or cashCount (pesewas) is required' });
    }
    const note = optionalString(body, 'note')?.trim().slice(0, 200);
    if (!can(session.role, 'shift.close')) return respondJson(res, 403, { error: 'you cannot close a shift' });
    const shift = openShiftForDevice(db, session.deviceId);
    if (!shift) return respondJson(res, 409, { error: 'this till has no open shift' });
    const expected = expectedCash(db, shift.shift_id);
    let approverId: string | undefined;
    let reasonNote: string | undefined;
    if (Number.isInteger(cashCount) && Math.abs(cashCount - expected) > cashVarianceLimit(db)) {
      const approval = parseApproval(body.approval);
      if (!approval) {
        // Blind count: the cashier is not told the expected amount.
        return respondJson(res, 403, { code: 'approval_required', error: 'the count does not match: a manager must check it and approve' });
      }
      const reason = approval.reason.trim();
      if (!reason) return respondJson(res, 400, { error: 'the manager must give a reason' });
      if (context.pins.blocked(address)) return respondJson(res, 429, TOO_MANY);
      const verdict = verifyPin(db, approval.approverId, approval.pin, session.deviceId);
      if (!verdict.ok || !verdict.user) {
        if (verdict.reason === 'bad-pin') context.pins.fail(address);
        return respondJson(res, 403, { code: 'approval_rejected', error: 'manager PIN not accepted', reason: verdict.reason });
      }
      if (!can(verdict.user.role, 'shift.approve')) {
        return respondJson(res, 403, { code: 'approval_rejected', error: 'only a manager or admin can approve a cash-up' });
      }
      approverId = verdict.user.user_id;
      reasonNote = reason;
    }
    const finalNote = reasonNote ?? note;
    const closed = closeShift(db, {
      shiftId: shift.shift_id,
      userId: session.userId,
      cashCount,
      ...(approverId ? { approverId } : {}),
      ...(denominations ? { denominations } : {}),
      ...(finalNote ? { note: finalNote } : {}),
    });
    return respondJson(res, 200, {
      shiftId: closed.shift.shift_id,
      cashCount,
      expectedCash: closed.expectedCash,
      variance: closed.variance,
      approvedBy: closed.shift.approved_by,
    });
  }

  if (method === 'GET' && url === '/api/reports/sales') {
    if (!can(session.role, 'report.sales')) {
      return respondJson(res, 403, { error: 'only a manager or admin can view the sales report' });
    }
    return respondJson(res, 200, salesReport(db, queryOf(req)));
  }

  if (method === 'POST' && url === '/api/quote') {
    const body = await readJson(req);
    try {
      return respondJson(res, 200, quoteCheckout(db, { cashierId: session.userId, lines: parseLines(body.lines) }));
    } catch (error) {
      return handleDomainError(res, error);
    }
  }

  if (method === 'POST' && url === '/api/checkout') {
    const body = await readJson(req);
    const lines = parseLines(body.lines);
    const customer = readSaleCustomer(body.customer);

    // 1. Payment lines: known methods only, whole pesewas, references where needed.
    const plan = parsePayments(body, Boolean(momoProvider));
    if ('error' in plan) return respondJson(res, 400, { error: plan.error });

    // Idempotency: the till sends one key per cart and reuses it on a retry. A
    // key already used returns that sale (same cart) or is refused (other cart),
    // before anything else is checked or written.
    const checkoutKey = body.checkoutKey === undefined ? null : body.checkoutKey;
    if (checkoutKey !== null && (typeof checkoutKey !== 'string' || !CHECKOUT_KEY.test(checkoutKey))) {
      return respondJson(res, 400, { error: 'checkoutKey must be 8-128 letters, digits or _.:-' });
    }
    // The customer goes in as a mark made with the shop key: this hash stays in the till's file, and a
    // name could be guessed from it. Without that key nobody new is taken, so there is no name.
    const requestHash = createHash('sha256').update(JSON.stringify({ lines, plan, ...(customer ? { customer: context.sealer?.mark(customer) ?? customer } : {}) })).digest('hex');
    const owner = { deviceId: session.deviceId, cashierId: session.userId };
    if (checkoutKey) {
      const replay = replayCheckout(db, checkoutKey, requestHash, owner);
      if (replay) return respondJson(res, replay.status, replay.body);
      // Nothing from here to the sale's transaction waits, so the key can't be given up in between.
      if (context.givenUpCheckouts.has(checkoutKey)) {
        return respondJson(res, 409, { code: 'given_up', error: 'the till was told that this sale is not saved: press Sell again' });
      }
    }

    // The cash of a sale without a shift would be missing from every cash-up.
    const shift = openShiftForDevice(db, session.deviceId);
    if (!shift) {
      return respondJson(res, 409, { code: 'no_shift', error: 'No shift is open on this till, so nothing was sold. Open the shift, then press Sell again.' });
    }

    // 2. Price the cart (writes nothing) to learn which approvals it needs.
    let quote;
    try {
      quote = quoteCheckout(db, { cashierId: session.userId, lines });
    } catch (error) {
      return handleDomainError(res, error);
    }
    // Every price change needs a reason, a manager's own included.
    const unexplained = quote.lines.find((line, index) => line.unitPrice !== line.catalogPrice && !lines[index]!.overrideReason);
    if (unexplained) return respondJson(res, 400, { error: `give a reason for changing the price of ${unexplained.sku}` });

    // 3. A manager's PIN, checked BEFORE the sale's transaction so a wrong PIN
    //    still counts towards the lockout even though nothing else is saved.
    let approver: { userId: string; role: Role; reason: string } | null = null;
    if (quote.approvalsNeeded.length > 0) {
      const approval = parseApproval(body.approval);
      if (!approval) {
        return respondJson(res, 403, {
          code: 'approval_required',
          actions: quote.approvalsNeeded,
          error: `a manager must approve this sale (${quote.approvalsNeeded.map((action) => describeApproval(action, cashierDiscountLimitBp(db))).join(' and ')})`,
        });
      }
      const reason = approval.reason.trim();
      if (!reason) return respondJson(res, 400, { error: 'the manager must give a reason' });
      if (context.pins.blocked(address)) return respondJson(res, 429, TOO_MANY);
      const verdict = verifyPin(db, approval.approverId, approval.pin, session.deviceId);
      if (!verdict.ok || !verdict.user) {
        if (verdict.reason === 'bad-pin') context.pins.fail(address);
        return respondJson(res, 403, { code: 'approval_rejected', error: 'manager PIN not accepted', reason: verdict.reason });
      }
      approver = { userId: verdict.user.user_id, role: verdict.user.role, reason };
    }

    // 4. Approvals, sale, stock and payments in ONE transaction: any failure
    //    (a short payment, an oversell, a bad approver) leaves nothing behind.
    let outcome;
    try {
      outcome = transaction(db, () => {
        const approvalIds: Partial<Record<ApprovalAction, string>> = {};
        for (const action of quote.approvalsNeeded) {
          approvalIds[action] = createApproval(db, {
            deviceId: session.deviceId,
            requestedBy: session.userId,
            approverId: approver!.userId,
            approverRole: approver!.role,
            action,
            entityType: 'sale',
            reason: approver!.reason,
          }).approval_id;
        }
        const buyer = customer && customerOfSale(db, context.sealer, customer, {
          deviceId: session.deviceId,
          userId: session.userId,
          approvedBy: can(session.role, 'customer.details') ? session.userId : null,
        });
        const result = checkout(db, {
          deviceId: session.deviceId,
          customerRef: buyer?.customerId ?? null,
          cashierId: session.userId,
          shiftId: shift.shift_id,
          lines,
          approvalIds,
          rejectOversell: true,
        });
        const total = result.sale.total;
        const amounts = plan.map((line) => (line.amount === 'total' ? total : line.amount));
        const paid = amounts.reduce((sumSoFar, amount) => sumSoFar + amount, 0);
        if (paid !== total) {
          throw new CheckoutError(`payments add up to ${ghs(paid)} but the sale total is ${ghs(total)}`);
        }
        const payments = plan
          .map((line, index) => ({ line, amount: amounts[index]! }))
          .filter(({ amount }) => amount > 0)
          .map(({ line, amount }, index) => {
            const payment = createPayment(db, {
              saleId: result.sale.sale_id,
              method: line.method,
              amount,
              idempotencyKey: `${result.sale.sale_id}:${index}`,
              ...(line.network ? { provider: `manual:${line.network}` } : {}),
              ...(line.reference ? { providerRef: line.reference } : {}),
            });
            // MoMo is never "received" at the till: it stays pending until a
            // person checks the money arrived (manual) or the provider says so.
            const status = line.method === 'mobile_money' ? payment : confirmPayment(db, payment.payment_id, undefined, session.userId);
            return { ...status, network: line.network ?? null };
          });
        // Cash handed over beyond the cash payment is given back as change: only
        // the payment amount stays in the drawer (and in expected cash).
        const tenderLines = plan.filter((line) => line.tendered !== undefined);
        let tender: { tendered: number; change: number } | null = null;
        if (tenderLines.length > 0) {
          const tendered = tenderLines.reduce((total, line) => total + line.tendered!, 0);
          const cash = tenderLines.reduce((total, line) => total + (line.amount as number), 0);
          tender = { tendered, change: tendered - cash };
          run(
            db,
            'INSERT INTO sale_tenders (sale_id, tendered, change_given) VALUES (?, ?, ?)',
            result.sale.sale_id,
            tender.tendered,
            tender.change,
          );
        }
        const response = {
          ...checkoutResponse(result, payments, tender),
          // Only the number: this answer is kept in the till's file, where no name may be read.
          customer: buyer && { number: buyer.number },
        };
        // Stored with the sale, in the same transaction: a retry returns it.
        if (checkoutKey) {
          run(
            db,
            `INSERT INTO checkout_requests (checkout_key, request_hash, sale_id, response_json, created_at, device_id, cashier_id)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            checkoutKey,
            requestHash,
            result.sale.sale_id,
            JSON.stringify(response),
            new Date().toISOString(),
            owner.deviceId,
            owner.cashierId,
          );
        }
        return response;
      });
    } catch (error) {
      // Lost a race for the same key (the unique constraint fired): answer with the winner.
      const replay = checkoutKey ? replayCheckout(db, checkoutKey, requestHash, owner) : undefined;
      if (replay) return respondJson(res, replay.status, replay.body);
      return handleDomainError(res, error);
    }
    return respondJson(res, 201, outcome);
  }

  // ---- Importing products and opening stock (admins) ----------------------
  // A dry run previews every row; nothing is saved unless every row is good;
  // the same file cannot be imported twice.

  const importMatch = /^\/api\/import\/(products|opening-stock)$/.exec(url);
  if (method === 'POST' && importMatch) {
    if (!can(session.role, 'user.manage')) {
      req.resume();
      return respondJson(res, 403, { error: 'only an admin can import the shop\'s data' });
    }
    const body = await readJson(req, IMPORT_MAX_BYTES);
    const csv = body.csv;
    if (typeof csv !== 'string') return respondJson(res, 400, { error: 'csv must be the text of the file' });
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return respondJson(res, 400, { error: 'dryRun must be true or false' });
    const fileName = (optionalString(body, 'fileName') ?? 'import.csv').slice(0, 120);
    const result = importCsv(db, {
      kind: importMatch[1] as ImportKind,
      csv,
      dryRun: body.dryRun !== false,
      fileName,
      userId: session.userId,
      deviceId: session.deviceId,
    });
    return respondJson(res, result.dryRun ? 200 : result.ok ? 201 : 422, result);
  }

  // ---- Z-report: the shift's cashier, or a manager/admin, once it is closed ----

  const zMatch = /^\/api\/shifts\/([^/]+)\/z-report(\/print)?$/.exec(url);
  if (zMatch && ((method === 'GET' && !zMatch[2]) || (method === 'POST' && zMatch[2]))) {
    const shift = getShift(db, decodeURIComponent(zMatch[1]!));
    if (!shift) return respondJson(res, 404, { error: 'shift not found' });
    if (shift.user_id !== session.userId && !can(session.role, 'report.sales')) {
      return respondJson(res, 403, { error: 'only the cashier of this shift or a manager can see its Z-report' });
    }
    if (shift.status !== 'closed') return respondJson(res, 409, { error: 'the shift is still open: close it (cash-up) first' });
    const report = zReport(db, shift.shift_id);
    if (!zMatch[2]) return respondJson(res, 200, report);
    if (!context.printing) return respondJson(res, 409, { printed: false, code: 'no_printer', error: 'no receipt printer is set up for this till' });
    try {
      const printer = await context.printing.printBytes(encodeEscPos(zReportLayout(report, context.printing.shopName)), session.deviceId);
      return respondJson(res, 200, { printed: true, printer });
    } catch (error) {
      if (error instanceof PrinterError) return respondJson(res, 502, { printed: false, code: 'printer_failed', error: error.message });
      const status = domainErrorStatus(error);
      if (status !== undefined) return respondJson(res, status, { printed: false, code: 'no_printer', error: (error as Error).message });
      throw error;
    }
  }

  // ---- Finding a past sale, refunds and voids ---------------------------
  // A refund (or voiding a completed sale, which refunds whatever is left)
  // needs a manager's PIN and a reason, puts the stock back, and records how
  // the money went back. Voiding a cart that was never sold needs no PIN.

  // Everybody's sales for managers and admins, a cashier's own for a cashier.
  // A POST that saves nothing: a customer's name or telephone doesn't belong in an address, which
  // browsers, proxies and logs keep.
  if (method === 'POST' && url === '/api/sales/history') {
    const query = filtersOf(await readJson(req));
    const tooMany = tooManyPhones(context, session.userId, query.get('customer'));
    if (tooMany) return respondJson(res, 429, tooMany);
    return respondJson(res, 200, salesHistory(db, session, query, { sealer: context.sealer }), { 'cache-control': 'no-store' });
  }

  if (method === 'POST' && url === '/api/sales/find') {
    // A POST that saves nothing: what somebody types doesn't belong in an address, which browsers and logs keep.
    const { q: typed = '' } = await readJson(req);
    if (typeof typed !== 'string') return respondJson(res, 400, { error: 'q must be text' });
    const q = typed.trim();
    if (q.length > 64) return respondJson(res, 400, { error: 'search for at most 64 characters of a receipt number' });
    const like = `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}`;
    const rows = db
      .prepare(
        `SELECT s.sale_id, s.receipt_number, s.created_at, s.total, s.status, d.name AS till_name, u.full_name AS cashier_name
           FROM sales s LEFT JOIN devices d ON d.device_id = s.device_id LEFT JOIN users u ON u.user_id = s.cashier_id
          WHERE s.kind = 'sale' ${q ? "AND (s.receipt_number = ? OR s.receipt_number LIKE ? ESCAPE '\\')" : ''}
          ORDER BY s.created_at DESC, s.rowid DESC LIMIT 20`,
      )
      .all(...(q ? [q, like] : [])) as Array<Record<string, any>>;
    return respondJson(
      res,
      200,
      rows.map((r) => ({
        saleId: r.sale_id,
        receiptNumber: r.receipt_number,
        createdAt: r.created_at,
        total: r.total,
        status: r.status,
        tillName: r.till_name ?? 'Unknown',
        cashierName: r.cashier_name ?? 'Unknown',
      })),
    );
  }

  // A till that got no answer to a sale asks what became of it. Either it is saved, or it never will be.
  // Whoever is logged in may ask: the key is random and only the browser that sent the sale has it.
  if (method === 'POST' && url === '/api/checkout/settle') {
    const { checkoutKey } = await readJson(req);
    if (typeof checkoutKey !== 'string' || !CHECKOUT_KEY.test(checkoutKey)) {
      return respondJson(res, 400, { error: 'checkoutKey must be 8-128 letters, digits or _.:-' });
    }
    const saved = savedCheckout(db, checkoutKey);
    if (saved) return respondJson(res, 200, { saved: true, ...saved });
    context.givenUpCheckouts.add(checkoutKey);
    return respondJson(res, 200, { saved: false });
  }

  if (method === 'POST' && url === '/api/cart/void') {
    const body = await readJson(req);
    const lines = parseLines(body.lines);
    appendAudit(db, {
      deviceId: session.deviceId,
      actorId: session.userId,
      action: 'cart.voided',
      entityType: 'cart',
      entityId: randomUUID(),
      details: { lines: lines.map((line) => ({ productId: line.productId, quantity: line.quantity })) },
    });
    return respondJson(res, 200, { ok: true });
  }

  const refundMatch = /^\/api\/sales\/([^/]+)\/(refund|void)$/.exec(url);
  if (method === 'POST' && refundMatch) {
    // Body first: from the checks to the write nothing awaits.
    const body = await readJson(req);
    const saleId = decodeURIComponent(refundMatch[1]!);
    const voiding = refundMatch[2] === 'void';
    const sale = get<{ kind: string; receipt_number: string }>(db, 'SELECT kind, receipt_number FROM sales WHERE sale_id = ?', saleId);
    if (!sale || sale.kind !== 'sale') return respondJson(res, 404, { error: 'sale not found' });
    // The till says how many refunds of this sale the cashier sees. If the sale has
    // another number, nothing is recorded: this one was sent before, or the sale was
    // refunded elsewhere meanwhile. Looked at before all else, because that refund
    // changes what the other checks find (after a void nothing is left to refund).
    if (body.refundsSeen !== undefined) {
      const seen = body.refundsSeen;
      if (typeof seen !== 'number' || !Number.isInteger(seen) || seen < 0) throw new BadRequestError('refundsSeen must be a whole number, 0 or more');
      const recorded = get<{ n: number }>(db, "SELECT COUNT(*) AS n FROM sales WHERE original_sale_id = ? AND kind = 'refund'", saleId)!.n;
      if (recorded !== seen) {
        return respondJson(res, 409, { code: 'sale_changed', error: `a refund of ${sale.receipt_number} was recorded meanwhile: open the sale again` });
      }
    }
    const refundId = body.refundId;
    if (refundId !== undefined && (typeof refundId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(refundId))) {
      throw new BadRequestError('refundId must be a UUID');
    }
    let lines: RefundLine[];
    if (voiding) {
      lines = remainingRefundLines(db, saleId);
      if (lines.length === 0) return respondJson(res, 409, { error: `nothing left to refund on ${sale.receipt_number}` });
    } else {
      lines = parseRefundLines(body.lines);
    }
    // A preview writes nothing and needs no PIN: the refund total, what each
    // way the sale was paid can still take, and a suggested split.
    if (body.preview === true) {
      try {
        const preview = previewRefund(db, saleId, lines);
        return respondJson(res, 200, {
          refundedTotal: preview.refundedTotal,
          methods: preview.methods.map((m) => ({ refundMethod: refundMethodName(m.method, m.provider), left: m.left, suggested: m.suggested })),
        });
      } catch (error) {
        return handleDomainError(res, error);
      }
    }
    const refundMethods = parseRefundPayouts(body);
    if ('error' in refundMethods) return respondJson(res, 400, { error: refundMethods.error });
    const shift = openShiftForDevice(db, session.deviceId);
    if (!shift) return respondJson(res, 409, { error: 'open a shift on this till before giving a refund' });
    const approved = checkManagerApproval(context, session, body, 'refund', address);
    if ('status' in approved) return respondJson(res, approved.status, approved.body);
    try {
      const { refund } = refundSale(db, {
        deviceId: session.deviceId,
        saleId,
        userId: session.userId,
        approverId: approved.approverId,
        reason: approved.reason,
        lines,
        refundId,
        shiftId: shift.shift_id,
        ...refundMethods.input,
      });
      return respondJson(res, 201, refundAnswer(db, refund, sale.receipt_number));
    } catch (error) {
      if (error instanceof NothingToRefundError) return respondJson(res, 409, { error: error.message });
      return handleDomainError(res, error);
    }
  }

  const saleMatch = /^\/api\/sales\/([^/]+)$/.exec(url);
  if (method === 'GET' && saleMatch) {
    const saleId = decodeURIComponent(saleMatch[1]!);
    const sale = get<Record<string, any>>(
      db,
      `SELECT s.*, d.name AS till_name, u.full_name AS cashier_name FROM sales s
         LEFT JOIN devices d ON d.device_id = s.device_id LEFT JOIN users u ON u.user_id = s.cashier_id
        WHERE s.sale_id = ? AND s.kind = 'sale'`,
      saleId,
    );
    if (!sale) return respondJson(res, 404, { error: 'sale not found' });
    const refunded = refundedByItem(db, saleId);
    const payments = db
      .prepare('SELECT method, provider, provider_ref, amount, status FROM payments WHERE sale_id = ? ORDER BY created_at, rowid')
      .all(saleId) as Array<{ method: string; provider: string | null; provider_ref: string | null; amount: number; status: string }>;
    const refunds = db
      .prepare(
        `SELECT r.sale_id, r.receipt_number, r.total, r.created_at, rd.reason FROM sales r
           LEFT JOIN refund_details rd ON rd.refund_sale_id = r.sale_id
          WHERE r.original_sale_id = ? AND r.kind = 'refund' ORDER BY r.created_at, r.rowid`,
      )
      .all(saleId) as Array<Record<string, any>>;
    return respondJson(res, 200, {
      saleId,
      receiptNumber: sale.receipt_number,
      createdAt: sale.created_at,
      status: sale.status,
      tillName: sale.till_name ?? 'Unknown',
      cashierName: sale.cashier_name ?? 'Unknown',
      subtotal: sale.subtotal,
      discountTotal: sale.discount_total,
      taxTotal: sale.tax_total,
      total: sale.total,
      items: listSaleItems(db, saleId).map((item) => {
        const done = refunded.get(item.item_id) ?? 0;
        return {
          itemId: item.item_id,
          sku: item.sku,
          name: item.name,
          quantity: item.quantity,
          unitPrice: item.unit_price,
          discount: item.discount,
          lineTotal: item.line_total,
          refunded: done,
          refundable: item.quantity - done,
        };
      }),
      payments: payments.map((p) => ({
        method: p.method,
        label: paymentLabel(p.method, p.provider),
        amount: p.amount,
        status: p.status,
        reference: p.provider_ref,
        // How to send money back this way (for the refund form).
        refundAs: refundMethodName(p.method, p.provider),
      })),
      refunds: refunds.map((r) => ({
        ...refundAnswer(db, r as { sale_id: string; receipt_number: string; total: number }, sale.receipt_number),
        total: r.total,
        createdAt: r.created_at,
        reason: r.reason,
      })),
      money: refundableMoney(db, saleId),
    });
  }

  // ---- Receipts ----------------------------------------------------------
  // Printed AFTER the sale is saved, on the printer of the till asking. A
  // printer failure is reported (502) and never touches the sale; the first
  // successful print is the original, every later one is marked COPY.

  const printMatch = /^\/api\/sales\/([^/]+)\/print$/.exec(url);
  if (method === 'POST' && printMatch) {
    const saleId = decodeURIComponent(printMatch[1]!);
    if (!get(db, "SELECT 1 FROM sales WHERE sale_id = ? AND kind <> 'void'", saleId)) {
      return respondJson(res, 404, { printed: false, error: 'sale not found' });
    }
    if (!context.printing) {
      return respondJson(res, 409, { printed: false, code: 'no_printer', error: 'no receipt printer is set up for this till: see docs/printing.md' });
    }
    try {
      return respondJson(res, 200, await context.printing.printReceipt(saleId, { deviceId: session.deviceId, userId: session.userId }));
    } catch (error) {
      if (error instanceof PrinterError) {
        return respondJson(res, 502, { printed: false, code: 'printer_failed', error: error.message });
      }
      const status = domainErrorStatus(error);
      if (status !== undefined) {
        return respondJson(res, status, { printed: false, code: status === 409 ? 'no_printer' : 'not_found', error: (error as Error).message });
      }
      throw error;
    }
  }

  const receiptMatch = /^\/api\/sales\/([^/]+)\/receipt$/.exec(url);
  if (method === 'GET' && receiptMatch) {
    const saleId = decodeURIComponent(receiptMatch[1]!);
    if (!get(db, "SELECT 1 FROM sales WHERE sale_id = ? AND kind <> 'void'", saleId)) return respondJson(res, 404, { error: 'sale not found' });
    const text = context.printing
      ? context.printing.receiptText(saleId)
      : layoutText(receiptLayout(buildReceiptView(db, saleId, 'Shop', false)));
    return respondJson(res, 200, { text });
  }

  // ---- Mobile money ---------------------------------------------------
  // A cashier hands an attempt to the configured provider (idempotently) and
  // polls its status; verification is pull-based here because the provider's
  // push webhook lives on the Kotlin server (HMAC-verified), not on this LAN.

  if (method === 'POST' && url === '/api/payments/mobile-money/initiate') {
    const body = await readJson(req);
    const paymentId = optionalString(body, 'paymentId') ?? '';
    if (paymentId === '') return respondJson(res, 400, { error: 'paymentId is required' });
    if (!momoProvider) return respondJson(res, 503, { error: 'no mobile-money provider is configured on this till' });
    let result;
    try {
      result = await initiateMobileMoneyPayment(db, paymentId, momoProvider);
    } catch (error) {
      return handleMomoDomainError(res, error);
    }
    return respondJson(res, result.initiated ? 201 : 200, {
      ...paymentStatusView(db, result.payment),
      initiated: result.initiated,
      ...(result.instructions ? { instructions: result.instructions } : {}),
    });
  }

  // ---- MoMo taken by hand at the till ----------------------------------
  // The customer pays to the shop's MoMo number and the cashier types in the
  // network and transaction reference. That money is UNCONFIRMED until someone
  // checks it arrived on the shop's MoMo account and marks it here.

  if (method === 'GET' && url === '/api/payments/unconfirmed') {
    const rows = db
      .prepare(
        `SELECT p.payment_id, p.amount, p.provider, p.provider_ref, p.created_at, s.receipt_number
           FROM payments p JOIN sales s ON s.sale_id = p.sale_id
          WHERE p.method = 'mobile_money' AND p.status = 'pending' AND p.provider LIKE 'manual:%'
          ORDER BY p.created_at`,
      )
      .all() as Array<{ payment_id: string; amount: number; provider: string; provider_ref: string; created_at: string; receipt_number: string }>;
    return respondJson(
      res,
      200,
      rows.map((row) => ({
        paymentId: row.payment_id,
        receiptNumber: row.receipt_number,
        network: row.provider.slice('manual:'.length),
        reference: row.provider_ref,
        amount: row.amount,
        createdAt: row.created_at,
      })),
    );
  }

  const confirmMatch = /^\/api\/payments\/([^/]+)\/confirm$/.exec(url);
  if (method === 'POST' && confirmMatch) {
    // Body first: from the status check to the write nothing awaits.
    const body = await readJson(req);
    const payment = findPaymentRow(db, decodeURIComponent(confirmMatch[1]!));
    if (!payment) return respondJson(res, 404, { error: 'payment not found' });
    if (payment.method !== 'mobile_money' || !payment.provider?.startsWith('manual:')) {
      return respondJson(res, 409, { error: 'only MoMo taken by hand at the till can be confirmed here' });
    }
    if (payment.status !== 'pending') return respondJson(res, 409, { error: `payment is already ${payment.status}` });
    const approved = checkMomoApproval(db, session, body, 'confirm', context.pins, address);
    if ('status' in approved) return respondJson(res, approved.status, approved.body);
    const confirmed = confirmPayment(db, payment.payment_id, undefined, approved.approverId, approved);
    return respondJson(res, 200, { paymentId: confirmed.payment_id, status: confirmed.status });
  }

  // MoMo that never reached the shop's account. A manager decides (PIN +
  // reason, logged); the sale then shows as outstanding, never as paid.
  const notReceivedMatch = /^\/api\/payments\/([^/]+)\/not-received$/.exec(url);
  if (method === 'POST' && notReceivedMatch) {
    const body = await readJson(req);
    const payment = findPaymentRow(db, decodeURIComponent(notReceivedMatch[1]!));
    if (!payment) return respondJson(res, 404, { error: 'payment not found' });
    if (payment.method !== 'mobile_money' || !payment.provider?.startsWith('manual:')) {
      return respondJson(res, 409, { error: 'only MoMo taken by hand at the till can be marked not received here' });
    }
    if (payment.status !== 'pending') return respondJson(res, 409, { error: `payment is already ${payment.status}` });
    const approved = checkMomoApproval(db, session, body, 'mark not received', context.pins, address);
    if ('status' in approved) return respondJson(res, approved.status, approved.body);
    const failed = failPayment(db, payment.payment_id, approved.reason, approved.approverId);
    return respondJson(res, 200, { paymentId: failed.payment_id, status: failed.status });
  }

  if (method === 'GET' && url.startsWith('/api/payments/') && url !== '/api/payments/mobile-money/initiate') {
    const paymentId = decodeURIComponent(url.slice('/api/payments/'.length));
    let payment = findPaymentRow(db, paymentId);
    if (!payment) return respondJson(res, 404, { error: 'payment not found' });
    // Polling a pending attempt IS the verification hook: the provider's
    // verdict (when one arrived) transitions the row exactly once. MoMo taken
    // by hand never went to a provider, so there is nothing to ask.
    const manual = payment.provider?.startsWith('manual:') ?? false;
    if (momoProvider && !manual && payment.method === 'mobile_money' && payment.status === 'pending') {
      try {
        payment = await verifyMobileMoneyPayment(db, paymentId, momoProvider);
      } catch (error) {
        return handleMomoDomainError(res, error);
      }
    }
    return respondJson(res, 200, paymentStatusView(db, payment));
  }

  respondJson(res, 404, { error: 'not found' });
}

/** Without the query: what somebody searched for, such as a name, doesn't belong in a log. */
const pathOf = (req: IncomingMessage) => (req.url ?? '').split('?')[0];

/** Counts a search for a whole telephone. The answer when this person has looked up too many, else null. */
function tooManyPhones(context: RouteContext, userId: string, text: unknown): { error: string } | null {
  const phone = wholePhone(searchText(text));
  if (phone === null || context.phones.allow(userId, phone)) return null;
  return { error: 'Too many telephones were looked up. Search by name or customer ID.' };
}

/** The checkout response: the sale as the domain priced it, and its payments. */
function checkoutResponse(
  result: ReturnType<typeof checkout>,
  payments: Array<PaymentRow & { network: string | null }>,
  tender: { tendered: number; change: number } | null,
): Record<string, unknown> {
  const headline = payments.find((p) => p.status === 'pending') ?? payments[0];
  return {
    ...(tender ? { tendered: tender.tendered, change: tender.change } : {}),
    paymentStatus: headline?.status ?? null,
    receiptNumber: result.receiptNumber,
    saleId: result.sale.sale_id,
    paymentId: headline?.payment_id ?? null,
    payments: payments.map((p) => ({
      paymentId: p.payment_id,
      method: p.method,
      network: p.network,
      amount: p.amount,
      status: p.status,
      reference: p.provider_ref,
    })),
    currency: result.sale.currency,
    subtotal: result.sale.subtotal,
    discountTotal: result.sale.discount_total,
    taxTotal: result.sale.tax_total,
    total: result.sale.total,
    items: result.items.map((item) => ({
      sku: item.sku,
      name: item.name,
      quantity: item.quantity,
      unitPrice: item.unit_price,
      discount: item.discount,
      tax: item.tax,
      lineTotal: item.line_total,
    })),
  };
}

/**
 * Confirming MoMo or marking it not received: the logged-in user must be a
 * manager or admin (payment.reconcile), AND a manager's PIN and a reason are
 * entered for this payment. Cashiers only see the unconfirmed list.
 */
function checkMomoApproval(
  db: Db,
  session: Session,
  body: Record<string, unknown>,
  what: string,
  pins: PinAttemptLimiter,
  address: string,
): { approverId: string; reason: string } | { status: number; body: Record<string, unknown> } {
  if (!can(session.role, 'payment.reconcile')) {
    return { status: 403, body: { error: `only a manager or admin can ${what} MoMo` } };
  }
  const approval = parseApproval(body.approval);
  if (!approval) return { status: 403, body: { code: 'approval_required', error: `a manager's PIN and a reason are needed to ${what} MoMo` } };
  const reason = approval.reason.trim();
  if (!reason) return { status: 400, body: { error: 'the manager must give a reason' } };
  if (pins.blocked(address)) return { status: 429, body: TOO_MANY };
  const verdict = verifyPin(db, approval.approverId, approval.pin, session.deviceId);
  if (!verdict.ok || !verdict.user) {
    if (verdict.reason === 'bad-pin') pins.fail(address);
    return { status: 403, body: { code: 'approval_rejected', error: 'manager PIN not accepted', reason: verdict.reason } };
  }
  if (!can(verdict.user.role, 'payment.reconcile')) {
    return { status: 403, body: { code: 'approval_rejected', error: `only a manager or admin can ${what} MoMo` } };
  }
  return { approverId: verdict.user.user_id, reason };
}

/**
 * A manager's PIN and a reason for this action, checked like a checkout
 * approval: wrong PINs count towards the per-address limit, and the approver
 * must be a manager or admin. The logged-in user may be a cashier.
 */
function checkManagerApproval(
  context: RouteContext,
  session: Session,
  body: Record<string, unknown>,
  what: string,
  address: string,
  capability: Capability = 'sale.refund',
): { approverId: string; approverRole: Role; reason: string } | { status: number; body: Record<string, unknown> } {
  const approval = parseApproval(body.approval);
  if (!approval) return { status: 403, body: { code: 'approval_required', error: `a manager's PIN and a reason are needed for a ${what}` } };
  const reason = approval.reason.trim();
  if (!reason) return { status: 400, body: { error: `the manager must give a reason for the ${what}` } };
  if (context.pins.blocked(address)) return { status: 429, body: TOO_MANY };
  const verdict = verifyPin(context.db, approval.approverId, approval.pin, session.deviceId);
  if (!verdict.ok || !verdict.user) {
    if (verdict.reason === 'bad-pin') context.pins.fail(address);
    return { status: 403, body: { code: 'approval_rejected', error: 'manager PIN not accepted', reason: verdict.reason } };
  }
  if (!can(verdict.user.role, capability)) {
    return { status: 403, body: { code: 'approval_rejected', error: `only a manager or admin can approve a ${what}` } };
  }
  return { approverId: verdict.user.user_id, approverRole: verdict.user.role, reason };
}

function parseRefundLines(raw: unknown): RefundLine[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new BadRequestError('lines must list the items to refund');
  return raw.map((line: unknown, index) => {
    const at = `lines[${index}]`;
    if (!isObject(line)) throw new BadRequestError(`${at} must be an object with itemId and quantity`);
    if (typeof line.itemId !== 'string' || line.itemId === '') throw new BadRequestError(`${at}.itemId must be a non-empty string`);
    const quantity = optionalNumber(line, 'quantity', `${at}.quantity`);
    if (quantity === undefined) throw new BadRequestError(`${at}.quantity must be a number`);
    return { itemId: line.itemId, quantity };
  });
}

/** The refund form's methods: cash, or back the way it was paid. */
const REFUND_METHODS: Record<string, { method: PaymentMethod; provider?: string }> = {
  cash: { method: 'cash' },
  card: { method: 'card' },
  bank_transfer: { method: 'bank_transfer' },
  mobile_money: { method: 'mobile_money' },
  momo_mtn: { method: 'mobile_money', provider: 'manual:mtn' },
  momo_telecel: { method: 'mobile_money', provider: 'manual:telecel' },
  momo_at: { method: 'mobile_money', provider: 'manual:at' },
};

function refundMethodName(method: string, provider: string | null): string {
  if (method !== 'mobile_money') return method;
  return provider?.startsWith('manual:') ? `momo_${provider.slice('manual:'.length)}` : 'mobile_money';
}

function parseRefundMethod(body: Record<string, unknown>): { method: RefundMethodInput } | { error: string } {
  const name = optionalString(body, 'refundMethod');
  if (!name) return { error: 'say how the money goes back: refundMethod cash, card, bank_transfer or a MoMo network' };
  const kind = REFUND_METHODS[name];
  if (!kind) return { error: `unknown refund method '${name}'` };
  const reference = optionalString(body, 'reference')?.trim() ?? '';
  if (reference.length > 64) return { error: 'references are at most 64 characters' };
  return { method: { method: kind.method, ...(kind.provider ? { provider: kind.provider } : {}), ...(reference ? { reference } : {}) } };
}

/**
 * How the money goes back: `refundMethod` (+ `reference`) for one method, or
 * `payouts` [{ refundMethod, amount, reference }] to split it across methods.
 */
function parseRefundPayouts(
  body: Record<string, unknown>,
): { input: { refundMethod: RefundMethodInput } | { refundMethods: RefundMethodInput[] } } | { error: string } {
  if (body.payouts === undefined) {
    const single = parseRefundMethod(body);
    return 'error' in single ? single : { input: { refundMethod: single.method } };
  }
  if (!Array.isArray(body.payouts) || body.payouts.length === 0 || body.payouts.length > 5) {
    return { error: 'payouts must list 1 to 5 ways the money goes back' };
  }
  const parts: RefundMethodInput[] = [];
  for (const part of body.payouts) {
    if (part === null || typeof part !== 'object' || Array.isArray(part)) return { error: 'each payout must be an object' };
    const parsed = parseRefundMethod(part as Record<string, unknown>);
    if ('error' in parsed) return parsed;
    const amount = (part as Record<string, unknown>).amount;
    if (typeof amount !== 'number' || !Number.isFinite(amount)) return { error: 'each payout needs an amount in pesewas' };
    parts.push({ ...parsed.method, amount });
  }
  return { input: { refundMethods: parts } };
}

/** A recorded refund as the till needs it: what to give back, and how. */
function refundAnswer(db: Db, refund: { sale_id: string; receipt_number: string; total: number }, originalReceipt: string) {
  const paidBack = db
    .prepare('SELECT method, provider, provider_ref, amount FROM payments WHERE sale_id = ? ORDER BY created_at, rowid')
    .all(refund.sale_id) as Array<{ method: string; provider: string | null; provider_ref: string | null; amount: number }>;
  return {
    refundSaleId: refund.sale_id,
    receiptNumber: refund.receipt_number,
    originalReceipt,
    refundedTotal: refund.total,
    // One method: kept for older tills. Split refunds list every part.
    method: paidBack.length === 1 ? paidBack[0]!.method : null,
    reference: paidBack.length === 1 ? paidBack[0]!.provider_ref : null,
    payouts: paidBack.map((p) => ({ refundMethod: refundMethodName(p.method, p.provider), amount: p.amount, reference: p.provider_ref })),
  };
}

const CHECKOUT_KEY = /^[A-Za-z0-9_.:-]{8,128}$/;

/** The sale saved under this key, as its receipt, who sold it when, and how much has been given back since. */
function savedCheckout(db: Db, checkoutKey: string): { receipt: unknown; soldBy: string; soldAt: string; givenBack: number } | undefined {
  const stored = get<{ sale_id: string; response_json: string; full_name: string; created_at: string }>(
    db,
    `SELECT r.sale_id, r.response_json, u.full_name, s.created_at
       FROM checkout_requests r JOIN sales s ON s.sale_id = r.sale_id JOIN users u ON u.user_id = s.cashier_id
      WHERE r.checkout_key = ?`,
    checkoutKey,
  );
  return stored && { receipt: JSON.parse(stored.response_json), soldBy: stored.full_name, soldAt: stored.created_at, givenBack: refundableMoney(db, stored.sale_id).givenBack };
}

function replayCheckout(
  db: Db,
  checkoutKey: string,
  requestHash: string,
  owner: { deviceId: string; cashierId: string },
): { status: number; body: unknown } | undefined {
  const stored = get<{ request_hash: string; response_json: string; device_id: string | null; cashier_id: string | null }>(
    db,
    'SELECT request_hash, response_json, device_id, cashier_id FROM checkout_requests WHERE checkout_key = ?',
    checkoutKey,
  );
  if (!stored) return undefined;
  // Only the till and cashier that made the sale may have it back. Nothing
  // about that sale goes to anyone else.
  if (stored.device_id !== owner.deviceId || stored.cashier_id !== owner.cashierId) {
    return { status: 409, body: { error: 'this checkout key was already used on another till or by another cashier; start a new sale' } };
  }
  if (stored.request_hash !== requestHash) {
    return { status: 409, body: { error: 'this checkout key was already used for a different cart; start a new sale' } };
  }
  return { status: 200, body: { ...JSON.parse(stored.response_json), replayed: true } };
}

function handleMomoDomainError(res: ServerResponse, error: unknown): void {
  const status = domainErrorStatus(error);
  if (status !== undefined) return respondJson(res, status, { error: (error as Error).message });
  if (error instanceof Error) {
    return respondJson(res, /not found/.test(error.message) ? 404 : 409, { error: error.message });
  }
  throw error;
}

/** Answer a domain error with its 4xx status; rethrow anything else (a 500). */
function handleDomainError(res: ServerResponse, error: unknown): void {
  const status = domainErrorStatus(error);
  if (status !== undefined) return respondJson(res, status, { error: (error as Error).message });
  throw error instanceof Error ? error : new Error(String(error));
}

/**
 * A request body of the wrong shape (a line that is null, a number where a
 * string belongs): the caller's mistake, answered 400 with what was wrong,
 * before any domain code runs or anything is written.
 */
class BadRequestError extends DomainError {}

const queryOf = (req: IncomingMessage) => new URL(req.url ?? '/', 'http://localhost').searchParams;

/** The filters of a list that come in the body, each a text, read the same way as those of a query. */
function filtersOf(body: Record<string, unknown>): URLSearchParams {
  const filters = new URLSearchParams();
  for (const [name, value] of Object.entries(body)) {
    if (typeof value !== 'string') throw new BadRequestError('each filter must be text');
    filters.set(name, value);
  }
  return filters;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A field that may be absent; when present it must be a string. */
function optionalString(body: Record<string, unknown>, field: string, label = field): string | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new BadRequestError(`${label} must be a string`);
  return value;
}

/** A field that may be absent; when present it must be a finite number (the domain checks whole pesewas). */
function optionalNumber(body: Record<string, unknown>, field: string, label = field): number | undefined {
  const value = body[field];
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new BadRequestError(`${label} must be a number`);
  return value;
}

/** A manager's approval: absent (undefined or null), or an object of strings. */
function parseApproval(raw: unknown): { approverId: string; pin: string; reason: string } | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isObject(raw)) throw new BadRequestError('approval must be an object');
  return {
    approverId: optionalString(raw, 'approverId', 'approval.approverId') ?? '',
    pin: optionalString(raw, 'pin', 'approval.pin') ?? '',
    reason: optionalString(raw, 'reason', 'approval.reason') ?? '',
  };
}

function parseLines(raw: unknown): CheckoutLineInput[] {
  if (!Array.isArray(raw)) throw new BadRequestError('lines must be an array of cart lines');
  return raw.map((line: unknown, index) => {
    const at = `lines[${index}]`;
    if (!isObject(line)) throw new BadRequestError(`${at} must be an object with productId and quantity`);
    if (typeof line.productId !== 'string' || line.productId === '') {
      throw new BadRequestError(`${at}.productId must be a non-empty string`);
    }
    const quantity = optionalNumber(line, 'quantity', `${at}.quantity`);
    if (quantity === undefined) throw new BadRequestError(`${at}.quantity must be a number`);
    const overrideUnitPrice = optionalNumber(line, 'overrideUnitPrice', `${at}.overrideUnitPrice`);
    const overrideReason = line.overrideReason === null ? undefined : optionalString(line, 'overrideReason', `${at}.overrideReason`);
    return {
      productId: line.productId,
      quantity,
      discount: optionalNumber(line, 'discount', `${at}.discount`) ?? 0,
      ...(overrideUnitPrice === undefined ? {} : { overrideUnitPrice }),
      ...(overrideReason?.trim() ? { overrideReason: overrideReason.trim() } : {}),
    };
  });
}

/** How the till takes each payment method. Credit and hire purchase are not taken at the till. */
/** What to type when a payment's reference is missing, in the words on the slip or the customer's phone. */
const REFERENCE_NEEDED: Record<string, string> = {
  card: 'Card payment: enter the approval code printed on the card machine slip',
  bank_transfer: "Bank transfer: enter the bank's transaction reference",
  momo_mtn: "MTN MoMo payment: enter the transaction ID from the customer's MoMo message",
  momo_telecel: "Telecel Cash payment: enter the transaction ID from the customer's Telecel Cash message",
  momo_at: "AT Money payment: enter the transaction ID from the customer's AT Money message",
};

const TILL_PAYMENT_METHODS: Record<string, { method: PaymentMethod; needsReference: boolean; network?: string }> = {
  cash: { method: 'cash', needsReference: false },
  card: { method: 'card', needsReference: true },
  bank_transfer: { method: 'bank_transfer', needsReference: true },
  momo_mtn: { method: 'mobile_money', needsReference: true, network: 'mtn' },
  momo_telecel: { method: 'mobile_money', needsReference: true, network: 'telecel' },
  momo_at: { method: 'mobile_money', needsReference: true, network: 'at' },
};

interface PaymentPlanLine {
  method: PaymentMethod;
  /** Pesewas, or the whole sale total (single-method requests). */
  amount: number | 'total';
  reference?: string;
  network?: string;
  /** Cash only: what the customer handed over, when more than the amount (change is given back). */
  tendered?: number;
}

function parsePayments(body: Record<string, unknown>, hasMomoProvider: boolean): PaymentPlanLine[] | { error: string } {
  const notAtTill = (method: string) =>
    /^(credit|hire_purchase)$/.test(method)
      ? { error: "credit and hire purchase are not taken at the till yet; record them in the shop's current books" }
      : null;

  if (body.payments !== undefined && !Array.isArray(body.payments)) {
    return { error: 'payments must be an array of payment lines' };
  }
  if (!Array.isArray(body.payments)) {
    // Older single-method requests pay the whole total with one method.
    const method = optionalString(body, 'paymentMethod') ?? 'cash';
    const refused = notAtTill(method);
    if (refused) return refused;
    if (method === 'cash') return [{ method: 'cash', amount: 'total' }];
    // Provider-driven MoMo: the provider assigns the reference and confirms it.
    if (method === 'mobile_money' && hasMomoProvider) return [{ method: 'mobile_money', amount: 'total' }];
    return { error: `send ${method} as a payment line with its reference` };
  }

  const plan: PaymentPlanLine[] = [];
  for (const [index, raw] of (body.payments as unknown[]).entries()) {
    if (!isObject(raw)) return { error: `payments[${index}] must be an object with method and amount` };
    if (typeof raw.method !== 'string') return { error: `payments[${index}].method must be a string` };
    if (raw.reference !== undefined && typeof raw.reference !== 'string') {
      return { error: `payments[${index}].reference must be a string` };
    }
    const name = raw.method;
    const refused = notAtTill(name);
    if (refused) return refused;
    const kind = TILL_PAYMENT_METHODS[name];
    if (!kind) return { error: `unknown payment method '${name}'` };
    const amount = raw.amount;
    if (!Number.isInteger(amount) || (amount as number) <= 0) {
      return { error: 'each payment amount must be a positive whole number of pesewas' };
    }
    const reference = typeof raw.reference === 'string' ? raw.reference.trim() : '';
    if (kind.needsReference && !reference) return { error: REFERENCE_NEEDED[name] ?? `${name} payment: enter its reference` };
    if (reference.length > 64) return { error: 'payment references are at most 64 characters' };
    const tendered = raw.tendered;
    if (tendered !== undefined && tendered !== null) {
      if (kind.method !== 'cash') return { error: 'cash given only applies to cash payments' };
      if (!Number.isInteger(tendered) || (tendered as number) <= 0) {
        return { error: 'cash given must be a positive whole number of pesewas' };
      }
      if ((tendered as number) < (amount as number)) {
        return { error: `cash given (${ghs(tendered as number)}) is less than the cash payment (${ghs(amount as number)})` };
      }
    }
    plan.push({
      method: kind.method,
      amount: amount as number,
      ...(reference ? { reference } : {}),
      ...(kind.network ? { network: kind.network } : {}),
      ...(typeof tendered === 'number' ? { tendered } : {}),
    });
  }
  return plan;
}

function describeApproval(action: ApprovalAction, discountLimitBp: number): string {
  return action === 'price.override' ? 'price change' : `discount above ${percentText(discountLimitBp)}%`;
}

function ghs(pesewas: number): string {
  return `GHS ${Math.trunc(pesewas / 100)}.${String(Math.abs(pesewas) % 100).padStart(2, '0')}`;
}

/** The till a request comes from: a paired credential, or the server PC's own till over loopback. */
function identifyTill(context: RouteContext, req: IncomingMessage, address: string): string | undefined {
  const header = req.headers['x-till-device'];
  if (typeof header === 'string' && header !== '') return resolveCredential(context.db, header);
  if (context.localDeviceId && context.loopback.has(address)) return context.localDeviceId;
  return undefined;
}

/** A product as this person may see it: what it cost is for those who set prices. */
function productFor(role: Role, product: ProductRow): Record<string, unknown> {
  return {
    productId: product.product_id,
    sku: product.sku,
    name: product.name,
    unit_price: product.unit_price,
    ...(can(role, 'price.override') ? { cost_price: product.cost_price } : {}),
    tax_rate_bp: product.tax_rate_bp,
    low_stock_threshold: product.low_stock_threshold,
    is_active: product.is_active,
    version: product.version,
  };
}

const skuTaken = (product: ProductRow): string =>
  product.is_active
    ? `a product with SKU ${product.sku} already exists`
    : `${product.sku} is the code of ${product.name}, which is turned off. Turn it on again instead of adding it.`;

/** A live session, used from the till it was opened on, of somebody who isn't turned off. Idle sessions end. */
function authenticate(context: RouteContext, req: IncomingMessage, tillDeviceId: string): Session | 'ended' | undefined {
  const token = bearer(req);
  if (!token) return undefined;
  const session = context.sessions.get(token);
  if (!session) return undefined;
  const now = Date.now();
  if (now - session.lastSeenAt > context.sessionIdleMs) {
    context.sessions.delete(token);
    return undefined;
  }
  if (session.deviceId !== tillDeviceId) return undefined;
  // From the database each time: another till server on it may have turned them off, or changed their PIN.
  const user = getUser(context.db, session.userId);
  if (!user?.is_active || user.pin_hash !== session.pinHash || timesTurnedOff(context.db, session.userId) !== session.timesTurnedOff) return 'ended';
  session.lastSeenAt = now;
  return session;
}

function bearer(req: IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (!header?.startsWith('Bearer ')) return undefined;
  return header.slice(7).trim() || undefined;
}

/** Request bodies are small; an import file may be bigger, within reason. */
const BODY_MAX_BYTES = 1024 * 1024;
const IMPORT_MAX_BYTES = 5 * 1024 * 1024;

class TooLargeError extends DomainError {
  override readonly status = 413;
}

/** SQLITE_BUSY (5) or SQLITE_LOCKED (6), including their extended codes. */
function isDatabaseBusy(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  return (
    (error as { code?: unknown } | null)?.code === 'ERR_SQLITE_ERROR' &&
    typeof errcode === 'number' &&
    ((errcode & 0xff) === 5 || (errcode & 0xff) === 6)
  );
}

async function readJson(req: IncomingMessage, maxBytes = BODY_MAX_BYTES): Promise<Record<string, unknown>> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > maxBytes) {
    req.resume();
    throw new TooLargeError(`the request is too large (at most ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > maxBytes) {
      req.resume();
      throw new TooLargeError(`the request is too large (at most ${Math.round(maxBytes / 1024 / 1024)} MB)`);
    }
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new BadRequestError('request body is not valid JSON');
  }
  if (!isObject(parsed)) throw new BadRequestError('request body must be a JSON object');
  return parsed;
}

function respondJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

/**
 * The active brand pack: its details for the page, its colours as CSS variables,
 * and its two logos. Nothing else of any pack is served: a logo is found by
 * comparing the decoded name with the pack's own checked file names, so "..",
 * slashes and backslashes (plain or %-encoded) never reach the file system.
 */
function serveBrand(brand: LoadedBrand, res: ServerResponse, url: string): void {
  const { pack, logos } = brand;
  if (url === '/brand/brand.json') {
    const logoUrl = (file: string | null, name: string | null) => (file && name ? `/brand-pack/${name}` : null);
    return respondJson(res, 200, {
      brand: brand.id,
      businessName: pack.businessName,
      shortName: pack.shortName,
      tagline: pack.tagline,
      address: pack.address,
      phones: pack.phones,
      email: pack.email,
      receiptHeader: pack.receiptHeader,
      receiptFooter: pack.receiptFooter,
      logoFull: logoUrl(logos.full, pack.logos.full),
      logoMark: logoUrl(logos.mark, pack.logos.mark),
    });
  }
  if (url === '/brand/tokens.css') {
    const css = brandTokensCss(brand.colours);
    res.writeHead(200, { 'content-type': 'text/css; charset=utf-8', 'content-length': Buffer.byteLength(css) });
    return void res.end(css);
  }
  let name: string;
  try {
    name = decodeURIComponent(url.slice('/brand-pack/'.length));
  } catch {
    return respondJson(res, 400, { error: 'bad path' });
  }
  const file = !isSafeAssetName(name) ? null : name === pack.logos.full ? logos.full : name === pack.logos.mark ? logos.mark : null;
  if (!file) return respondJson(res, 404, { error: 'not found' });
  try {
    const content = readFileSync(file);
    const type = IMAGE_MIME[name.slice(name.lastIndexOf('.') + 1).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'content-length': content.length, 'x-content-type-options': 'nosniff' });
    res.end(content);
  } catch {
    respondJson(res, 404, { error: 'not found' });
  }
}

function serveStatic(res: ServerResponse, relative: string): void {
  // No file here needs other characters, and Windows opens the same folder or file by more
  // names with them, such as "brands::$INDEX_ALLOCATION".
  if (!/^[\w./-]+$/.test(relative)) return respondJson(res, 404, { error: 'not found' });
  const file = resolve(STATIC_DIR, relative);
  if (!file.startsWith(resolve(STATIC_DIR))) {
    return respondJson(res, 403, { error: 'forbidden' });
  }
  // Brand packs only through /brand-pack/ (the active pack's own logos): check the
  // resolved path, so "..", "." and backslashes cannot reach brands/ another way.
  // Upper and lower case are the same folder on Windows.
  const inside = relativePath(resolve(STATIC_DIR), file).toLowerCase();
  const [folder] = inside.split(/[\\/]/);
  if (folder === 'brands') return respondJson(res, 404, { error: 'not found' });
  // The office page only as serveOffice sends it: with its content security policy.
  if (folder === 'office' && inside.endsWith('.html')) return respondJson(res, 404, { error: 'not found' });
  try {
    const content = readFileSync(file);
    const ext = relative.slice(relative.lastIndexOf('.'));
    const type = MIME[ext] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type, 'content-length': content.length });
    res.end(content);
  } catch {
    respondJson(res, 404, { error: 'not found' });
  }
}