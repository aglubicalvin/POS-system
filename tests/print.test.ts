import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeEscPos, receiptLayout, type ReceiptView } from '../src/print/receipt.ts';
import { NetworkPrinter, WindowsQueuePrinter, type CommandRunner } from '../src/print/printers.ts';

/**
 * The receipt is checked byte for byte: the layout below is the snapshot,
 * written by hand (48 columns, Font A on an 80 mm roll), and the ESC/POS
 * framing is spelled out command by command. A change to either is a visible
 * diff here, never a silently re-recorded snapshot.
 */

const SAMPLE: ReceiptView = {
  shopName: 'Kwame Electricals',
  kind: 'sale',
  receiptNumber: 'A1B2C3D4-20261217-0007',
  createdAt: '2026-12-17T10:15:42.123Z',
  tillName: 'TILL-2',
  cashierName: 'Ama Cashier',
  items: [
    { name: 'Extension board 4-way', quantity: 2, unitPrice: 4_500, discount: 500 },
    { name: 'LED bulb 9W', quantity: 3, unitPrice: 1_200, discount: 0 },
  ],
  subtotal: 12_100,
  discountTotal: 500,
  taxTotal: 1_815,
  total: 13_915,
  payments: [
    { label: 'Cash', reference: null, amount: 5_000, unconfirmed: false },
    { label: 'MTN MoMo', reference: '0551234567', amount: 8_915, unconfirmed: true },
  ],
  tendered: 6_000,
  change: 1_000,
  copy: false,
};

const RULE = '-'.repeat(48);
const cols = (left: string, right: string) => left + ' '.repeat(48 - left.length - right.length) + right;

// [align, bold, big, text]: align C = centre, L = left.
type Line = ['L' | 'C', boolean, boolean, string];
const EXPECTED_SALE: Line[] = [
  ['C', true, true, 'KWAME ELECTRICALS'],
  ['C', true, false, 'SALE RECEIPT'],
  ['L', false, false, 'Receipt: A1B2C3D4-20261217-0007'],
  ['L', false, false, 'Date:    2026-12-17 10:15'],
  ['L', false, false, 'Till:    TILL-2'],
  ['L', false, false, 'Cashier: Ama Cashier'],
  ['L', false, false, RULE],
  ['L', false, false, 'Extension board 4-way'],
  ['L', false, false, cols('  2 x GHS 45.00', 'GHS 90.00')],
  ['L', false, false, cols('  Discount', '-GHS 5.00')],
  ['L', false, false, 'LED bulb 9W'],
  ['L', false, false, cols('  3 x GHS 12.00', 'GHS 36.00')],
  ['L', false, false, RULE],
  ['L', false, false, cols('Subtotal', 'GHS 126.00')],
  ['L', false, false, cols('Discount', '-GHS 5.00')],
  ['L', false, false, cols('VAT', 'GHS 18.15')],
  ['L', true, false, cols('TOTAL', 'GHS 139.15')],
  ['L', false, false, RULE],
  ['L', false, false, cols('Cash', 'GHS 50.00')],
  ['L', false, false, cols('MTN MoMo ref 0551234567', 'GHS 89.15')],
  ['L', true, false, '  UNCONFIRMED - not yet received'],
  ['L', false, false, cols('Cash given', 'GHS 60.00')],
  ['L', false, false, cols('Change', 'GHS 10.00')],
  ['L', false, false, RULE],
  ['C', false, false, 'Thank you - medaase'],
];

/** ESC @, ESC t 0 (PC437); per line ESC a n, ESC E n, GS ! n, text, LF; then ESC d 4 and GS V 1 (partial cut). */
function bytesFor(lines: Line[]): number[] {
  const out = [0x1b, 0x40, 0x1b, 0x74, 0x00];
  for (const [align, bold, big, text] of lines) {
    out.push(0x1b, 0x61, align === 'C' ? 1 : 0, 0x1b, 0x45, bold ? 1 : 0, 0x1d, 0x21, big ? 0x11 : 0x00);
    for (const ch of text) out.push(ch.charCodeAt(0));
    out.push(0x0a);
  }
  out.push(0x1b, 0x64, 0x04, 0x1d, 0x56, 0x01);
  return out;
}

describe('receipt bytes (80 mm, ESC/POS)', () => {
  it('a sale: shop, number, date, till, cashier, lines, discount, VAT, total, payments, UNCONFIRMED MoMo and change', () => {
    expect([...encodeEscPos(receiptLayout(SAMPLE))]).toEqual(bytesFor(EXPECTED_SALE));
  });

  it('every line fits 48 columns and is plain ASCII', () => {
    const long = { ...SAMPLE, shopName: 'Ẹ'.repeat(10), items: [{ name: 'X'.repeat(80) + ' — ₵', quantity: 1, unitPrice: 100, discount: 0 }] };
    for (const line of receiptLayout(long).lines) {
      expect(line.text.length).toBeLessThanOrEqual(line.big ? 24 : 48);
    }
    const bytes = encodeEscPos(receiptLayout(long));
    expect([...bytes].every((b) => b < 0x80)).toBe(true);
  });

  it('a reprint is the same receipt marked COPY at the top and the bottom', () => {
    const copy = receiptLayout({ ...SAMPLE, copy: true }).lines.map((l) => [l.align, l.bold, l.big, l.text]);
    const expected: Line[] = [...EXPECTED_SALE];
    expected.splice(2, 0, ['C', true, true, '*** COPY ***']);
    expected.push(['C', true, false, 'COPY - not the original receipt']);
    expect(copy).toEqual(expected);
  });

  it('a refund says what it refunds, why, who approved it and where the money went', () => {
    const refund = receiptLayout({
      ...SAMPLE,
      kind: 'refund',
      receiptNumber: 'A1B2C3D4-20261218-0002',
      refundOf: 'A1B2C3D4-20261217-0007',
      reason: 'Faulty switch',
      approvedBy: 'Kofi Manager',
      items: [{ name: 'Extension board 4-way', quantity: 1, unitPrice: 4_500, discount: 250 }],
      subtotal: 4_250,
      discountTotal: 250,
      taxTotal: 0,
      total: 4_250,
      payments: [{ label: 'MTN MoMo', reference: 'RF99812', amount: 4_250, unconfirmed: false }],
      tendered: null,
      change: null,
    }).lines.map((l) => l.text);
    expect(refund).toContain('REFUND RECEIPT');
    expect(refund).toContain('Refund of: A1B2C3D4-20261217-0007');
    expect(refund).toContain('Reason:  Faulty switch');
    expect(refund).toContain('Approved: Kofi Manager');
    expect(refund).toContain(cols('REFUND TOTAL', 'GHS 42.50'));
    expect(refund).toContain(cols('Refunded to MTN MoMo ref RF99812', 'GHS 42.50'));
    expect(refund.join('\n')).not.toMatch(/Change|SALE RECEIPT/);
  });
});

describe('network printer (port 9100)', () => {
  let server: Server | undefined;
  const sockets = new Set<Socket>();
  afterEach(
    () =>
      new Promise<void>((done) => {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        if (server) server.close(() => done());
        else done();
      }),
  );

  function fakePrinter(behaviour: 'accept' | 'hang' | 'reset'): Promise<{ port: number; received: () => Buffer }> {
    const chunks: Buffer[] = [];
    return new Promise((resolve) => {
      server = createServer({ allowHalfOpen: true }, (socket: Socket) => {
        sockets.add(socket);
        if (behaviour === 'reset') return socket.destroy();
        socket.on('data', (chunk: Buffer) => chunks.push(chunk));
        if (behaviour === 'accept') socket.on('end', () => socket.end());
      });
      server.listen(0, '127.0.0.1', () => {
        const address = server!.address() as { port: number };
        resolve({ port: address.port, received: () => Buffer.concat(chunks) });
      });
    });
  }

  it('sends the exact bytes', async () => {
    const fake = await fakePrinter('accept');
    const bytes = encodeEscPos(receiptLayout(SAMPLE));
    await new NetworkPrinter({ host: '127.0.0.1', port: fake.port }).send(bytes);
    expect([...fake.received()]).toEqual([...bytes]);
  });

  it('a printer that does not answer fails with a clear reason, within the timeout', async () => {
    const fake = await fakePrinter('hang');
    const started = Date.now();
    await expect(new NetworkPrinter({ host: '127.0.0.1', port: fake.port, timeoutMs: 300 }).send(Buffer.from('x'))).rejects.toThrow(
      /printer at 127\.0\.0\.1:\d+ took the receipt but did not confirm it.*check whether it printed before you press Retry/,
    );
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('a printer that is switched off fails with a clear reason', async () => {
    const fake = await fakePrinter('accept');
    const port = fake.port;
    await new Promise<void>((done) => server!.close(() => done()));
    server = undefined;
    await expect(new NetworkPrinter({ host: '127.0.0.1', port, timeoutMs: 1_000 }).send(Buffer.from('x'))).rejects.toThrow(
      /cannot reach the printer at 127\.0\.0\.1:\d+/,
    );
  });
});

describe('Windows printer queue', () => {
  it('sends the bytes RAW to the named queue through the helper script, never through a driver', async () => {
    const calls: Array<{ file: string; args: string[]; bytes: number[] }> = [];
    const runner: CommandRunner = async (file, args) => {
      const path = args[args.indexOf('-Path') + 1]!;
      const { readFileSync } = await import('node:fs');
      calls.push({ file, args, bytes: [...readFileSync(path)] });
      return { code: 0, output: '' };
    };
    const bytes = encodeEscPos(receiptLayout(SAMPLE));
    await new WindowsQueuePrinter({ name: 'EPSON TM-T20III Receipt' }, runner).send(bytes);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.file).toMatch(/powershell(\.exe)?$/i);
    expect(calls[0]!.args).toEqual(
      expect.arrayContaining(['-NoProfile', '-NonInteractive', '-File', '-Printer', 'EPSON TM-T20III Receipt', '-Path']),
    );
    expect(calls[0]!.args.join(' ')).toMatch(/print-raw\.ps1/);
    expect(calls[0]!.bytes).toEqual([...bytes]);
  });

  it('a queue error is reported with the printer name, and the temp file is removed', async () => {
    let path = '';
    const runner: CommandRunner = async (_file, args) => {
      path = args[args.indexOf('-Path') + 1]!;
      return { code: 2, output: 'printer not found' };
    };
    await expect(new WindowsQueuePrinter({ name: 'Missing' }, runner).send(Buffer.from('x'))).rejects.toThrow(
      /Windows printer "Missing" did not print: printer not found/,
    );
    const { existsSync } = await import('node:fs');
    expect(existsSync(path)).toBe(false);
  });
});
