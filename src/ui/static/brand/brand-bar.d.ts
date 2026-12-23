/** Types for brand-bar.js, so the TypeScript tests can import it. */
export interface Brand {
  shopName: string;
  shortName: string;
  logo: string | null;
  logoMark: string | null;
}
export interface ShopDetails {
  tagline: string;
  address: string;
  phone: string;
  email: string;
  receiptHeader: string;
  receiptFooter: string;
}
export declare const DEFAULT_SHOP_NAME: string;
export declare function readBrand(raw: unknown): Brand;
export declare function readShopDetails(raw: unknown): ShopDetails;
export declare function mountBrand(doc: unknown, brand: Brand, details?: ShopDetails): void;
