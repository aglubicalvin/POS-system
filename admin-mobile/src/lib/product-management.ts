/**
 * Pure validation for the product/price management screens. The Supabase RPC
 * re-validates everything server-side (see
 * supabase/migrations/0002_product_management.sql); this is the same contract
 * client-side so the operator gets field-level errors without a round trip.
 *
 * Money = integer pesewas, exactly like the canonical server schema.
 */

export interface ProductEditDraft {
  /** Selling price as typed, in GHS. Empty string = unchanged. */
  priceText: string;
  category: string;
  reason: string;
}

export interface EditValidation {
  ok: boolean;
  priceTextError?: string;
  categoryError?: string;
  reasonError?: string;
  /** Parsed values once ok; null = unchanged. */
  newPrice?: number | null;
  category?: string | null;
  reason?: string;
}

export function validateProductEdit(draft: ProductEditDraft): EditValidation {
  const result: EditValidation = { ok: true, newPrice: null };

  const price = draft.priceText.trim();
  if (price !== '') {
    const pesewas = parsePricePesewas(price);
    if (Number.isNaN(pesewas)) {
      result.ok = false;
      result.priceTextError = 'Enter the price in GHS, like 15 or 12.50';
    } else {
      result.newPrice = pesewas;
    }
  }

  if (price !== '') {
    const reason = draft.reason.trim();
    if (reason.length < 3) {
      result.ok = false;
      result.reasonError = 'A reason of at least 3 characters is required';
    } else {
      result.reason = reason;
    }
  }
  const category = draft.category.trim();
  result.category = category === '' ? null : category.slice(0, 64);

  return result;
}

/** What is typed is always GHS, taken digit by digit: "12.50" -> 1250 pesewas, "15" -> 1500. Anything else -> NaN. */
export function parsePricePesewas(text: string): number {
  const match = /^(\d+)(?:\.(\d{1,2}))?$/.exec(text.trim());
  if (!match) return NaN;
  const pesewas = Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0'));
  return Number.isSafeInteger(pesewas) ? pesewas : NaN;
}

/** Anything that must be true before we ask the server. */
export function isPriceChange(currentPrice: number, newPrice: number | null): boolean {
  return newPrice !== null && newPrice !== currentPrice;
}
