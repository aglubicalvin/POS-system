import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, type Db } from '../../src/db/db.ts';
import { registerDevice } from '../../src/domain/devices.ts';
import { createSupplier, receiveGoods } from '../../src/domain/inventory.ts';
import { pairDevice } from '../../src/domain/pairing.ts';
import { createProduct, type ProductRow } from '../../src/domain/products.ts';
import { openShift } from '../../src/domain/shifts.ts';
import { createUser, type UserRow } from '../../src/domain/users.ts';
import { BackupService } from '../../src/ops/backup.ts';
import type { PrinterConfig } from '../../src/print/printers.ts';
import { PrintService } from '../../src/print/print-service.ts';
import { startTillUi, type TillUiHandle, type TillUiOptions } from '../../src/ui/server.ts';

/**
 * A shop with one till server and three till PCs (browsers), all on one SQLite
 * file in WAL mode, the way the shop runs it. Every till is a paired device with
 * its own credential; requests are made as if from the shop network (no
 * loopback trust), so nothing here relies on being on the server PC.
 * All PINs and names are fake.
 */
export const PINS = { admin: '9001', manager: '9002', cashier: ['9101', '9102', '9103'] } as const;

export interface ShopTill {
  deviceId: string;
  credential: string;
  cashier: UserRow;
}

export interface Shop {
  dir: string;
  dbPath: string;
  db: Db;
  admin: UserRow;
  manager: UserRow;
  tills: ShopTill[];
  products: { lastOne: ProductRow; water: ProductRow };
  server: TillUiHandle;
  base: string;
  close(): Promise<void>;
}

/** Seed the shop's database file (no server). */
export function seedShopDb(dbPath: string): Omit<Shop, 'server' | 'base' | 'close' | 'dir' | 'dbPath'> {
  const db = openDb(dbPath);
  const devices = ['TILL-1', 'TILL-2', 'TILL-3'].map(
    (name) => registerDevice(db, { storeId: 'store-test', name, model: 'browser' }).device,
  );
  const admin = createUser(db, { fullName: 'Esi Admin', role: 'admin', pin: PINS.admin });
  const manager = createUser(db, { fullName: 'Kofi Manager', role: 'manager', pin: PINS.manager });
  const tills = devices.map((device, index) => ({
    deviceId: device.device_id,
    credential: pairDevice(db, { deviceId: device.device_id, pairedBy: admin.user_id }).credential,
    cashier: createUser(db, { fullName: `Cashier ${index + 1}`, role: 'cashier', pin: PINS.cashier[index]! }),
  }));
  const deviceId = devices[0]!.device_id;
  const supplier = createSupplier(db, { deviceId, name: 'Test Wholesale' });
  const make = (sku: string, unitPrice: number) =>
    createProduct(db, { deviceId, sku, name: sku, unitPrice, costPrice: Math.round(unitPrice / 2), taxRateBp: 0 });
  const products = { lastOne: make('LAST-ONE', 10_000), water: make('WATER', 150) };
  receiveGoods(db, {
    deviceId,
    supplierId: supplier.supplier_id,
    receivedBy: manager.user_id,
    reference: 'GRN-SHOP-1',
    lines: [
      { productId: products.lastOne.product_id, quantity: 1, unitCost: 5_000 },
      { productId: products.water.product_id, quantity: 1_000, unitCost: 75 },
    ],
  });
  return { db, admin, manager, tills, products };
}

/** Opens a shift on every till, by its own cashier and with an empty drawer: without one nothing is sold. */
export function openShifts(shop: Pick<Shop, 'db' | 'tills'>): void {
  for (const till of shop.tills) openShift(shop.db, { deviceId: till.deviceId, userId: till.cashier.user_id, openingFloat: 0 });
}

export interface ShopExtras {
  backupDir?: string;
  shopName?: string;
  /** The sync with the office, on this shop's own database. */
  shop?: (db: Db, tills: ShopTill[]) => NonNullable<TillUiOptions['shop']>;
  /** Receipt printers by till name or device id. */
  printers?: (tills: ShopTill[]) => Record<string, PrinterConfig>;
}

export async function startShop(options: Partial<TillUiOptions> = {}, extras: ShopExtras = {}): Promise<Shop> {
  const dir = mkdtempSync(join(tmpdir(), 'till-shop-'));
  const dbPath = join(dir, 'shop.sqlite');
  const seeded = seedShopDb(dbPath);
  const backups = extras.backupDir ? { backups: new BackupService(seeded.db, { dir: extras.backupDir, keepDays: 30 }) } : {};
  const printing = {
    printing: new PrintService(seeded.db, {
      shopName: extras.shopName ?? 'Test Shop',
      printers: extras.printers ? extras.printers(seeded.tills) : {},
    }),
  };
  const office = extras.shop ? { shop: extras.shop(seeded.db, seeded.tills) } : {};
  // Nothing is trusted for being local: every till identifies itself.
  const server = await startTillUi(seeded.db, { port: 0, loopbackAddresses: [], ...backups, ...printing, ...office, ...options });
  return {
    ...seeded,
    dir,
    dbPath,
    server,
    base: `http://127.0.0.1:${server.port}`,
    async close() {
      server.server.closeAllConnections();
      await server.close();
      seeded.db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export interface Reply<T = any> {
  status: number;
  body: T;
}

/** One till PC's browser: its device credential, and a session once logged in. */
export class TillClient {
  token: string | undefined;
  constructor(
    readonly base: string,
    readonly credential: string | undefined,
  ) {}

  async call<T = any>(method: string, path: string, body?: unknown): Promise<Reply<T>> {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (this.credential) headers['x-till-device'] = this.credential;
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    const response = await fetch(`${this.base}${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : undefined };
  }

  async login(userId: string, pin: string): Promise<this> {
    const reply = await this.call<{ token: string }>('POST', '/api/login', { userId, pin });
    if (reply.status !== 200) throw new Error(`login failed: ${reply.status} ${JSON.stringify(reply.body)}`);
    this.token = reply.body.token;
    return this;
  }
}

export const count = (db: Db, table: string): number =>
  (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

export const onHand = (db: Db, productId: string): number =>
  (db.prepare('SELECT quantity FROM stock_on_hand WHERE product_id = ?').get(productId) as { quantity: number } | undefined)
    ?.quantity ?? 0;
