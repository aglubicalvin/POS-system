import { get, run, type Db } from '../db/db.ts';
import { appendAudit } from '../domain/audit.ts';
import { getProduct } from '../domain/products.ts';
import { recordMovement, type ReasonCode } from '../domain/stock.ts';
import type { OfficePriceChange, OfficeStockChange } from './shop-client.ts';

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
 * The later price counts, whether it was set on the till or in the office. `clockAheadMs`
 * is how far this PC's clock runs ahead of Supabase's, so both sides pick the same one.
 */
export function applyOfficePrice(db: Db, change: OfficePriceChange, deviceId: string, clockAheadMs = 0): void {
  const product = getProduct(db, change.productId);
  if (!product) return;
  const queued = get<{ price_set_at: string }>(db, "SELECT price_set_at FROM sync_rows WHERE kind = 'product' AND id = ?", change.productId);
  if (Date.parse(change.at) <= Date.parse(queued?.price_set_at ?? product.updated_at) - clockAheadMs) return;
  if (product.unit_price !== change.price) {
    run(db, 'UPDATE products SET unit_price = ?, version = version + 1 WHERE product_id = ?', change.price, change.productId);
    appendAudit(db, {
      deviceId,
      actorId: null,
      action: 'product.price_from_office',
      entityType: 'product',
      entityId: change.productId,
      details: { sku: product.sku, oldPrice: product.unit_price, newPrice: change.price },
    });
  }
  // The office knows this price, so it isn't sent back. Anything else that changed still is.
  run(
    db,
    "UPDATE sync_rows SET state = json_set(state, '$[2]', ?), price_set_at = ? WHERE kind = 'product' AND id = ?",
    change.price,
    change.at,
    change.productId,
  );
}
