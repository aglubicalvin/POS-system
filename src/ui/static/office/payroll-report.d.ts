export interface Row { line: number; cells: string[] }
/** Column numbers from 0; -1 for a column that isn't known. `header`: the row with the column names. */
export interface Columns { header: number; staff: number; name: number; amount: number }
export function readReport(bytes: Uint8Array | ArrayBuffer): Row[];
export function guessColumns(rows: Row[]): Columns;
export function reportLines(rows: Row[], columns: Columns): {
  lines: Array<{ staff_number: string; full_name: string; amount: number }>;
  /** Rows that aren't lines of the report, as text. */
  left: string[];
  /** What has to be put right in the file before it can be imported. */
  problems: string[];
};
