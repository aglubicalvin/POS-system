/** The text a spreadsheet saved, the same whatever line endings or BOM it used. */
export function normaliseCsv(text: string): string;
export function parseCsv(text: string, separator?: string): Array<{ line: number; cells: string[] }>;
/** The text of a CSV file, whichever alphabet the spreadsheet saved it in. */
export function csvText(bytes: Uint8Array | ArrayBuffer): string;
