import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expectedCash } from '../src/domain/shifts.ts';
import { count, onHand, PINS, startShop, TillClient, type Shop } from './helpers/shop.ts';

/**
 * Receipts at the till: cash given and change, printing on each till's own
 * printer, COPY on every reprint, and a printer that fails never touching
 * the sale. Printers here are fake port-9100 printers on this machine.
 */

class FakePrinter {
  readonly jobs: Buffer[] = [];
  private server: Server | undefined;
  private sockets = new Set<Socket>();
  port = 0;

  async start(port = 0): Promise<this> {
    this.server = createServer((socket) => {
      this.sockets.add(socket);
      const chunks: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => this.jobs.push(Buffer.concat(chunks)));
      socket.on('close', () => this.sockets.delete(socket));
    });
    await new Promise<void>((done) => this.server!.listen(port, '127.0.0.1', () => done()));
    this.port = (this.server!.address() as { port: number }).port;
    return this;
  }

  async stop(): Promise<void> {
    for (const socket of this.sockets) socket.destroy();
    await new Promise<void>((done) => (this.server ? this.server.close(() => done()) : done()));
    this.server = undefined;
  }

  text(job: number): string {
    return this.jobs[job]!.toString('latin1');
  }
}

describe('receipts: cash given, change and printing', () => {
  let shop: Shop;
  let till1: FakePrinter;
  let till2: FakePrinter;
  let cashier: TillClient;

  beforeEach(async () => {
    till1 = await new FakePrinter().start();
    till2 = await new FakePrinter().start();
    // TILL-1's printer is named by till name, TILL-2's by device id; TILL-3 has none.
    shop = await startShop(
      {},
      {
        shopName: 'Kwame Electricals',
        printers: (tills) => ({
          'TILL-1': { type: 'network', host: '127.0.0.1', port: till1.port },
          [tills[1]!.deviceId]: { type: 'network', host: '127.0.0.1', port: till2.port },
        }),
      },
    );
    cashier = await new TillClient(shop.base, shop.tills[0]!.credential).login(shop.tills[0]!.cashier.user_id, PINS.cashier[0]);
    expect((await cashier.call('POST', '/api/shift', { openingFloat: 2_000 })).status).toBe(200);
  });

  afterEach(async () => {
    await shop.close();
    await till1.stop();
    await till2.stop();
  });

  const water = () => shop.products.water.product_id;

  it('cash given over the amount: change is worked out, kept with the sale, and only the sale amount is expected in the drawer', async () => {
    const sold = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 2 }],
      payments: [{ method: 'cash', amount: 300, tendered: 500 }],
    });
    expect(sold.status).toBe(201);
    expect(sold.body).toMatchObject({ total: 300, tendered: 500, change: 200 });
    expect(shop.db.prepare('SELECT tendered, change_given FROM sale_tenders WHERE sale_id = ?').get(sold.body.saleId)).toEqual({
      tendered: 500,
      change_given: 200,
    });
    const shiftId = (await cashier.call('GET', '/api/shift')).body.shiftId;
    expect(expectedCash(shop.db, shiftId)).toBe(2_000 + 300);
  });

  it('cash given below the amount, or "cash given" on a card, is refused and nothing is written', async () => {
    const before = ['sales', 'payments', 'stock_movements', 'audit_log', 'outbox'].map((t) => count(shop.db, t));
    const short = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 2 }],
      payments: [{ method: 'cash', amount: 300, tendered: 200 }],
    });
    expect(short.status).toBe(400);
    expect(short.body.error).toMatch(/cash given \(GHS 2\.00\) is less than the cash payment \(GHS 3\.00\)/);
    const card = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 2 }],
      payments: [{ method: 'card', amount: 300, reference: 'AUTH-1', tendered: 500 }],
    });
    expect(card.status).toBe(400);
    expect(card.body.error).toMatch(/cash given only applies to cash/);
    const fraction = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 2 }],
      payments: [{ method: 'cash', amount: 300, tendered: 500.5 }],
    });
    expect(fraction.status).toBe(400);
    expect(['sales', 'payments', 'stock_movements', 'audit_log', 'outbox'].map((t) => count(shop.db, t))).toEqual(before);
  });

  it('prints on this till\'s printer; the first print is the original, every later one says COPY; each is logged', async () => {
    const sold = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 2 }],
      payments: [{ method: 'cash', amount: 300, tendered: 500 }],
    });
    const first = await cashier.call('POST', `/api/sales/${sold.body.saleId}/print`);
    expect(first).toEqual({ status: 200, body: { printed: true, copy: false, printer: `printer at 127.0.0.1:${till1.port}` } });
    const second = await cashier.call('POST', `/api/sales/${sold.body.saleId}/print`);
    expect(second.body).toMatchObject({ printed: true, copy: true });

    expect(till1.jobs).toHaveLength(2);
    expect(till2.jobs).toHaveLength(0);
    const original = till1.text(0);
    expect(original).toContain('KWAME ELECTRICALS');
    expect(original).toContain(sold.body.receiptNumber);
    expect(original).toContain('Till:    TILL-1');
    expect(original).toContain('Cashier: Cashier 1');
    expect(original).toMatch(/Change {2,}GHS 2\.00/);
    expect(original).not.toContain('COPY');
    expect(till1.text(1)).toContain('*** COPY ***');
    expect(till1.text(1)).toContain('COPY - not the original receipt');

    const logged = shop.db
      .prepare("SELECT details FROM audit_log WHERE action = 'receipt.printed' ORDER BY seq")
      .all() as Array<{ details: string }>;
    expect(logged.map((row) => JSON.parse(row.details).copy)).toEqual([false, true]);
  });

  it('a printer that is off: the sale stands, the till says why, and Retry prints the ORIGINAL once it is back', async () => {
    const port = till1.port;
    await till1.stop();
    const sold = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 1 }],
      payments: [{ method: 'cash', amount: 150 }],
    });
    expect(sold.status).toBe(201);
    const counts = ['sales', 'payments', 'stock_movements'].map((t) => count(shop.db, t));
    const stock = onHand(shop.db, water());

    const failed = await cashier.call('POST', `/api/sales/${sold.body.saleId}/print`);
    expect(failed.status).toBe(502);
    expect(failed.body).toMatchObject({ printed: false, code: 'printer_failed' });
    expect(failed.body.error).toMatch(/cannot reach the printer at 127\.0\.0\.1/);
    expect(['sales', 'payments', 'stock_movements'].map((t) => count(shop.db, t))).toEqual(counts);
    expect(onHand(shop.db, water())).toBe(stock);
    expect(shop.db.prepare("SELECT status FROM sales WHERE sale_id = ?").get(sold.body.saleId)).toEqual({ status: 'completed' });

    await till1.start(port);
    const retry = await cashier.call('POST', `/api/sales/${sold.body.saleId}/print`);
    expect(retry.body).toMatchObject({ printed: true, copy: false });
    expect(till1.text(0)).not.toContain('COPY');
  });

  it('MoMo not yet confirmed prints as UNCONFIRMED', async () => {
    const sold = await cashier.call('POST', '/api/checkout', {
      lines: [{ productId: water(), quantity: 2 }],
      payments: [{ method: 'momo_mtn', amount: 300, reference: '0551234567' }],
    });
    await cashier.call('POST', `/api/sales/${sold.body.saleId}/print`);
    expect(till1.text(0)).toContain('MTN MoMo ref 0551234567');
    expect(till1.text(0)).toContain('UNCONFIRMED - not yet received');
  });

  it('each till prints on its own printer, and a till without one is told so', async () => {
    const two = await new TillClient(shop.base, shop.tills[1]!.credential).login(shop.tills[1]!.cashier.user_id, PINS.cashier[1]);
    const three = await new TillClient(shop.base, shop.tills[2]!.credential).login(shop.tills[2]!.cashier.user_id, PINS.cashier[2]);
    await two.call('POST', '/api/shift', { openingFloat: 0 });
    const sold = await two.call('POST', '/api/checkout', { lines: [{ productId: water(), quantity: 1 }], payments: [{ method: 'cash', amount: 150 }] });
    expect((await two.call('POST', `/api/sales/${sold.body.saleId}/print`)).body).toMatchObject({ printed: true });
    expect(till2.jobs).toHaveLength(1);
    expect(till2.text(0)).toContain('Till:    TILL-2');
    expect(till1.jobs).toHaveLength(0);

    const none = await three.call('POST', `/api/sales/${sold.body.saleId}/print`);
    expect(none.status).toBe(409);
    expect(none.body).toMatchObject({ printed: false, code: 'no_printer' });
    expect(none.body.error).toMatch(/no receipt printer is set up for TILL-3/);
  });

  it('an unknown sale is 404 and prints nothing', async () => {
    const reply = await cashier.call('POST', '/api/sales/not-a-sale/print');
    expect(reply.status).toBe(404);
    expect(till1.jobs).toHaveLength(0);
  });

  it('the receipt can be read on screen too (same text as the paper)', async () => {
    const sold = await cashier.call('POST', '/api/checkout', { lines: [{ productId: water(), quantity: 1 }], payments: [{ method: 'cash', amount: 150 }] });
    const shown = await cashier.call('GET', `/api/sales/${sold.body.saleId}/receipt`);
    expect(shown.status).toBe(200);
    expect(shown.body.text).toContain('SALE RECEIPT');
    expect(shown.body.text).toContain(sold.body.receiptNumber);
  });
});
