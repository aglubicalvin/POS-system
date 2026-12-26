import { all, get, run, type Db } from '../db/db.ts';
import { appendAudit } from '../domain/audit.ts';
import { getProduct } from '../domain/products.ts';
import { recordMovement, type ReasonCode } from '../domain/stock.ts';
import type { OfficePrice, OfficeStockChange } from './shop-client.ts';

/**
 * What the office changed, applied to the till's own figures. Asking for the same change
 * twice does it once, so the till can always ask for a little more than it needs. An item
 * that the till doesn't have is skipped: products are made on the till.
 */

/** A hire purchase contract takes its item out of the shop's stock. */
export function applyOfficeStock(db: Db, change: OfficeStockChange): void {
  if (get(db, 'SELECT 1 FROM stock_movements WHERE movement_id = ?', change.changeId)) return;
  if (!getProduct(db, change.productId)) return;
  recordMovement(db, {
    movementId: change.changeId,
    deviceId: 'office',
    productId: change.productId,
    quantityDelta: change.quantityDelta,
    reasonCode: change.reasonCode as ReasonCode,
    refType: 'sale',
    refId: change.refId,
    userId: 'office',
    occurredAt: change.at,
    reviewIfNegative: true,
  });
}

/**
 * A price from the office counts until the till has it. So the till takes over every change of
 * the office that it doesn't have yet, and says with every record of the product which one it
 * had last. A price set here after that counts again: it stays, and Supabase takes it over.
 */
export function followOfficePrices(db: Db, prices: OfficePrice[], deviceId: string): void {
  const products = new Map(
    all<{ product_id: string; sku: string; unit_price: number; price_after: string | null }>(
      db,
      `SELECT p.product_id, p.sku, p.unit_price, r.price_after
         FROM products p LEFT JOIN sync_rows r ON r.kind = 'product' AND r.id = p.product_id`,
    ).map((row) => [row.product_id, row]),
  );
  for (const { productId, price, changeId } of prices) {
    const product = products.get(productId);
    if (!product) continue;
    if (product.price_after === changeId && (product.unit_price === price || isUnsent(db, productId))) continue;
    run(db, "UPDATE sync_rows SET price_after = ? WHERE kind = 'product' AND id = ?", changeId, productId);
    if (product.unit_price === price) continue;
    run(db, 'UPDATE products SET unit_price = ?, version = version + 1 WHERE product_id = ?', price, productId);
    // The office knows this price, so it isn't sent back. Anything else that changed still is.
    run(
      db,
      `UPDATE sync_rows SET state = json_set(state, '$[2]', (SELECT p.unit_price FROM products p WHERE p.product_id = sync_rows.id))
        WHERE kind = 'product' AND id = ?`,
      productId,
    );
    appendAudit(db, {
      deviceId,
      actorId: null, // the office's own list has the name, under officeChange
      action: 'product.price_from_office',
      entityType: 'product',
      entityId: productId,
      details: { sku: product.sku, oldPrice: product.unit_price, newPrice: price, officeChange: changeId },
    });
  }
}

/** Supabase doesn't have this product as it is here, so maybe not its price either. */
function isUnsent(db: Db, productId: string): boolean {
  return get(
    db,
    `SELECT 1 FROM products p LEFT JOIN sync_rows r ON r.kind = 'product' AND r.id = p.product_id
      WHERE p.product_id = ?
        AND (json_extract(r.state, '$[2]') IS NOT p.unit_price
             OR EXISTS (SELECT 1 FROM outbox o WHERE o.status IN ('pending', 'sent', 'failed')
                          AND o.event_type = 'product.upserted' AND o.aggregate_id = p.product_id))`,
    productId,
  ) !== undefined;
}
