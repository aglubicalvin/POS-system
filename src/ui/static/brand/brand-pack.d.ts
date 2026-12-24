/** Types for brand-pack.js, shared by the till server, the till page and the other apps. */
export type ColourKey = 'primary' | 'primary-dark' | 'primary-light' | 'background' | 'text';
export type BrandColours = Record<ColourKey, string>;
export interface BrandPack {
  businessName: string;
  shortName: string;
  tagline: string;
  address: string;
  phones: string[];
  email: string;
  receiptHeader: string;
  receiptFooter: string;
  colours: BrandColours;
  logos: { full: string | null; mark: string | null };
}
export declare const MAX_LOGO_BYTES: number;
export declare const COLOUR_KEYS: ColourKey[];
export declare function isSafeAssetName(name: unknown): boolean;
export declare function imageKind(bytes: Uint8Array | null | undefined): 'png' | 'jpeg' | 'webp' | null;
export declare function validateBrandPack(raw: unknown): { pack: BrandPack | null; errors: string[] };
export declare function contrastRatio(a: string, b: string): number;
export declare function safeColours(colours: BrandColours): { colours: BrandColours; warnings: string[] };
export declare function brandTokensCss(colours: BrandColours): string;
