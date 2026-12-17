import { createHash } from 'node:crypto';
import { all, get, nowIso, run, transaction, type Db } from '../db/db.ts';
import { appendAudit } from './audit.ts';
import { DomainError } from './errors.ts';
import { newUuid } from './ids.ts';
import { recordManualMovement } from './inventory.ts';
import { createProduct } from './products.ts';

/**
 * Importing the shop's products and opening stock from CSV files (exported
 * from a spreadsheet). Rules:
 *  - every row is checked and every problem is reported with its line number;
 *  - nothing is saved unless every row is good (one transaction);
 *  - a dry run does the same work inside a transaction that is rolled back,
 *    so the preview cannot disagree with the real import;
 *  - the same file (same content, whatever its name or line endings) cannot
 *    be imported twice;
 *  - each import is logged.
 * Money is read from text into pesewas, never through floating point.
 */

export type ImportKind = 'products' | 'opening-stock';

export class ImportError extends DomainError {
  override name = 'ImportError';
}

export class AlreadyImportedError extends DomainError {
  override name = 'AlreadyImportedError';
  override readonly status = 409;
}

export interface ImportRow {
  line: number;
  sku: string;
  errors: string[];
  [field: string]: unknown;
}

export interface ImportResult {
  dryRun: boolean;
  ok: boolean;
  kind: ImportKind;
  rows: ImportRow[];
  summary: { rows: number; ok: number; errors: number };
  importId?: string;
}

const MAX_ROWS = 5_000;

const COLUMNS: Record<ImportKind, { required: string[]; optional: string[]; template: string }> = {
  products: {
    required: ['sku', 'name', 'price'],
    optional: ['barcode', 'vat', 'serial_tracked', 'cost', 'low_stock'],
    template: 'docs/import/products-template.csv',
  },
  'opening-stock': { required: ['sku', 'quantity'], optional: [], template: 'docs/import/opening-stock-template.csv' },
};

/** The text a spreadsheet saved, the same whatever line endings or BOM it used. */
export function normaliseCsv(text: string): string {
  return text
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/\s+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

/** RFC 4180 CSV: quoted fields, "" for a quote, commas (or semicolons, as some Excel setups write) between fields. */
export function parseCsv(text: string): Array<{ line: number; cells: string[] }> {
  const source = normaliseCsv(text);
  const firstLine = source.slice(0, source.indexOf('\n') === -1 ? undefined : source.indexOf('\n'));
  const separator = firstLine.includes(';') && !firstLine.includes(',') ? ';' : ',';
  const rows: Array<{ line: number; cells: string[] }> = [];
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let line = 1;
  let rowLine = 1;
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quoted) {
      if (ch === '"' && source[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else if (ch === '"') {
        quoted = false;
      } else {
        if (ch === '\n') line += 1;
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell === '') quoted = true;
    else if (ch === separator) {
      cells.push(cell);
      cell = '';
    } else if (ch === '\n') {
      cells.push(cell);
      rows.push({ line: rowLine, cells });
      cells = [];
      cell = '';
      line += 1;
      rowLine = line;
    } else cell += ch;
  }
  if (quoted) throw new ImportError(`a quote opened on line ${rowLine} is never closed`);
  cells.push(cell);
  rows.push({ line: rowLine, cells });
  return rows.filter((row) => row.cells.some((c) => c.trim() !== ''));
}

/** "12", "12.5", "12.50", "1,250.00", "GHS 12.50" -> pesewas; anything else -> null. */
export function parseGhsText(text: string): number | null {
  const value = text.trim().replace(/^(GHS|GH¢|GH₵|¢|₵)\s*/i, '');
  const match = /^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const units = Number(match[1]!.replace(/,/g, ''));
  const pesewas = units * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(pesewas) ? pesewas : null;
}

/** "15", "12.5" (percent) -> basis points; blank -> 0; anything else -> null. */
function parsePercentText(text: string): number | null {
  const value = text.trim().replace(/%$/, '').trim();
  if (value === '') return 0;
  const match = /^(\d{1,3})(?:\.(\d{1,2}))?$/.exec(value);
  if (!match) return null;
  const bp = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return bp <= 10_000 ? bp : null;
}

function parseYesNo(text: string): boolean | null {
  const value = text.trim().toLowerCase();
  if (value === '' || ['no', 'n', 'false', '0'].includes(value)) return false;
  if (['yes', 'y', 'true', '1'].includes(value)) return true;
  return null;
}

const wholeNumber = (text: string): number | null => (/^\d+$/.test(text.trim()) ? Number(text.trim()) : null);

/** Read the header and every data row as { column: value }. */
function readTable(kind: ImportKind, csv: string): Array<{ line: number; values: Record<string, string> }> {
  const rows = parseCsv(csv);
  if (rows.length === 0) throw new ImportError(`the file is empty: start from ${COLUMNS[kind].template}`);
  const header = rows[0]!.cells.map((c) => c.trim().toLowerCase().replace(/[\s-]+/g, '_'));
  const spec = COLUMNS[kind];
  for (const column of spec.required) {
    if (!header.includes(column)) throw new ImportError(`the file has no "${column}" column: start from ${spec.template}`);
  }
  const unknown = header.filter((c) => c && ![...spec.required, ...spec.optional].includes(c));
  if (unknown.length) throw new ImportError(`unknown column(s) ${unknown.map((c) => `"${c}"`).join(', ')}: start from ${spec.template}`);
  const data = rows.slice(1);
  if (data.length === 0) throw new ImportError('the file has a header but no rows');
  if (data.length > MAX_ROWS) throw new ImportError(`at most ${MAX_ROWS} rows per file; split it`);
  return data.map((row) => ({
    line: row.line,
    values: Object.fromEntries(header.map((column, index) => [column, (row.cells[index] ?? '').trim()])),
  }));
}

function checkProducts(db: Db, table: ReturnType<typeof readTable>): ImportRow[] {
  const seenSku = new Map<string, number>();
  const seenBarcode = new Map<string, number>();
  return table.map(({ line, values }) => {
    const errors: string[] = [];
    const sku = values.sku ?? '';
    if (!sku) errors.push('sku is required');
    else if (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/.test(sku)) errors.push(`sku "${sku}" may only use letters, digits and . _ / - (40 at most)`);
    else if (seenSku.has(sku.toUpperCase())) errors.push(`SKU ${sku} is also on line ${seenSku.get(sku.toUpperCase())}`);
    else if (get(db, 'SELECT 1 FROM products WHERE UPPER(sku) = UPPER(?)', sku)) errors.push(`SKU ${sku} is already in the shop`);
    if (sku) seenSku.set(sku.toUpperCase(), seenSku.get(sku.toUpperCase()) ?? line);

    const name = values.name ?? '';
    if (!name) errors.push('name is required');
    else if (name.length > 80) errors.push('name is longer than 80 characters');

    const price = parseGhsText(values.price ?? '');
    if (price === null || price <= 0) errors.push(`price "${values.price ?? ''}" must be an amount like 12.50`);

    const vatBp = parsePercentText(values.vat ?? '');
    if (vatBp === null) errors.push(`vat "${values.vat}" must be a percent like 15 or 12.5`);

    const serialTracked = parseYesNo(values.serial_tracked ?? '');
    if (serialTracked === null) errors.push(`serial_tracked "${values.serial_tracked}" must be yes or no`);

    const barcode = values.barcode ?? '';
    if (barcode) {
      if (/^\d+(\.\d+)?e\+?\d+$/i.test(barcode)) {
        errors.push(`barcode ${barcode} looks changed by Excel: format the barcode column as Text and type it again`);
      } else if (!/^[A-Za-z0-9-]{1,32}$/.test(barcode)) {
        errors.push(`barcode "${barcode}" may only use letters, digits and -`);
      } else if (seenBarcode.has(barcode)) {
        errors.push(`barcode ${barcode} is also on line ${seenBarcode.get(barcode)}`);
      } else if (get(db, 'SELECT 1 FROM product_details WHERE barcode = ?', barcode)) {
        errors.push(`barcode ${barcode} is already on another product`);
      }
      seenBarcode.set(barcode, seenBarcode.get(barcode) ?? line);
    }

    const cost = values.cost ? parseGhsText(values.cost) : 0;
    if (cost === null) errors.push(`cost "${values.cost}" must be an amount like 7.50`);
    const lowStock = values.low_stock ? wholeNumber(values.low_stock) : 0;
    if (lowStock === null) errors.push(`low_stock "${values.low_stock}" must be a whole number`);

    return { line, sku, name, price, vatBp, serialTracked, barcode: barcode || null, cost, lowStock, errors };
  });
}

function checkOpeningStock(db: Db, table: ReturnType<typeof readTable>): ImportRow[] {
  const seen = new Map<string, number>();
  return table.map(({ line, values }) => {
    const errors: string[] = [];
    const sku = values.sku ?? '';
    const product = sku ? get<{ product_id: string; name: string }>(db, 'SELECT product_id, name FROM products WHERE UPPER(sku) = UPPER(?) AND is_active = 1', sku) : undefined;
    if (!sku) errors.push('sku is required');
    else if (seen.has(sku.toUpperCase())) errors.push(`SKU ${sku} is also on line ${seen.get(sku.toUpperCase())}`);
    else if (!product) errors.push(`no product with SKU ${sku}: import the products first`);
    else if (get(db, 'SELECT 1 FROM stock_movements WHERE product_id = ? LIMIT 1', product.product_id)) {
      errors.push(`${sku} already has stock movements: use Receive stock or a stock adjustment instead`);
    }
    if (sku) seen.set(sku.toUpperCase(), seen.get(sku.toUpperCase()) ?? line);
    const quantity = wholeNumber(values.quantity ?? '');
    if (quantity === null || quantity <= 0) errors.push(`quantity "${values.quantity ?? ''}" must be a whole number of 1 or more`);
    return { line, sku, productId: product?.product_id ?? null, name: product?.name ?? null, quantity, errors };
  });
}

class Rollback extends Error {}

export function importCsv(
  db: Db,
  input: { kind: ImportKind; csv: string; dryRun: boolean; fileName: string; userId: string; deviceId: string },
): ImportResult {
  const hash = createHash('sha256').update(normaliseCsv(input.csv)).digest('hex');
  const table = readTable(input.kind, input.csv);
  const previous = get<{ imported_at: string; file_name: string; name: string }>(
    db,
    `SELECT i.imported_at, i.file_name, u.full_name AS name FROM imports i LEFT JOIN users u ON u.user_id = i.imported_by
      WHERE i.kind = ? AND i.content_hash = ?`,
    input.kind,
    hash,
  );
  if (previous) {
    throw new AlreadyImportedError(
      `this file was already imported on ${previous.imported_at.slice(0, 10)} by ${previous.name ?? 'someone'} (${previous.file_name})`,
    );
  }

  const rows = input.kind === 'products' ? checkProducts(db, table) : checkOpeningStock(db, table);
  const bad = rows.filter((row) => row.errors.length > 0).length;
  const result: ImportResult = {
    dryRun: input.dryRun,
    ok: bad === 0,
    kind: input.kind,
    rows,
    summary: { rows: rows.length, ok: rows.length - bad, errors: bad },
  };
  if (bad > 0) return result;

  const importId = newUuid();
  const write = () => {
    for (const row of rows) {
      if (input.kind === 'products') {
        const product = createProduct(db, {
          deviceId: input.deviceId,
          sku: row.sku,
          name: row.name as string,
          unitPrice: row.price as number,
          costPrice: row.cost as number,
          taxRateBp: row.vatBp as number,
          lowStockThreshold: row.lowStock as number,
        });
        run(
          db,
          'INSERT INTO product_details (product_id, barcode, serial_tracked) VALUES (?, ?, ?)',
          product.product_id,
          (row.barcode as string | null) ?? null,
          row.serialTracked ? 1 : 0,
        );
      } else {
        recordManualMovement(db, {
          deviceId: input.deviceId,
          productId: row.productId as string,
          quantityDelta: row.quantity as number,
          userId: input.userId,
          reasonCode: 'stocktake',
          reason: `opening stock from ${input.fileName}`,
        });
      }
    }
    const at = nowIso();
    run(
      db,
      'INSERT INTO imports (import_id, kind, content_hash, file_name, row_count, imported_by, imported_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      importId,
      input.kind,
      hash,
      input.fileName,
      rows.length,
      input.userId,
      at,
    );
    appendAudit(db, {
      deviceId: input.deviceId,
      actorId: input.userId,
      action: 'import.completed',
      entityType: 'import',
      entityId: importId,
      occurredAt: at,
      details: { kind: input.kind, rows: rows.length, fileName: input.fileName, sha256: hash },
    });
  };

  if (input.dryRun) {
    // The same writes, rolled back: a preview that passes is an import that passes.
    try {
      transaction(db, () => {
        write();
        throw new Rollback();
      });
    } catch (error) {
      if (!(error instanceof Rollback)) {
        result.ok = false;
        result.rows[0]!.errors.push((error as Error).message);
        result.summary = { ...result.summary, ok: result.summary.ok - 1, errors: result.summary.errors + 1 };
      }
    }
    return result;
  }
  transaction(db, write);
  return { ...result, importId };
}

/** Barcode and serial-tracking flag of every product that has them. */
export function productDetails(db: Db): Map<string, { barcode: string | null; serialTracked: boolean }> {
  return new Map(
    all<{ product_id: string; barcode: string | null; serial_tracked: number }>(db, 'SELECT product_id, barcode, serial_tracked FROM product_details').map((r) => [
      r.product_id,
      { barcode: r.barcode, serialTracked: r.serial_tracked === 1 },
    ]),
  );
}
