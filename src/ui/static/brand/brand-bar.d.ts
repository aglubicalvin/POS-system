/** Types for brand-bar.js, so the TypeScript tests can import it. */
export interface Brand {
  shopName: string;
  logo: string | null;
}
export declare const DEFAULT_SHOP_NAME: string;
export declare function readBrand(raw: unknown): Brand;
export declare function mountBrand(doc: unknown, brand: Brand): void;
