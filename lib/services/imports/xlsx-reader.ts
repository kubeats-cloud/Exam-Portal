import 'server-only';

import * as XLSX from '@e965/xlsx';
import { MAX_IMPORT_ROWS, type ImportIssue } from '@/lib/contracts';

/**
 * The only module that knows what a spreadsheet is.
 *
 * Library note: this is `@e965/xlsx`, the maintained npm distribution of SheetJS.
 * The `xlsx` package on npm is frozen at 0.18.5 and carries high-severity
 * prototype-pollution and ReDoS advisories that would fail our `npm audit`
 * gate; `exceljs` pulls in `unzipper`, which has a high-severity Zip Slip
 * advisory. This fork is dependency-free and audits clean.
 *
 * Reading is hardened: no formula evaluation, no external links, a row cap, and
 * a size cap applied by the caller before the bytes ever reach here.
 */

export interface SheetData {
  sheetName: string;
  /** Row 0 is the header row. Cells are raw values, not yet coerced. */
  rows: unknown[][];
  availableSheets: string[];
}

export type ReadResult =
  | { ok: true; data: SheetData }
  | { ok: false; issues: ImportIssue[] };

/** Finds the header row: the first row that looks like headers rather than data. */
function findHeaderRowIndex(rows: unknown[][]): number {
  // A header row is the first non-empty row. Leading title/blank rows are skipped,
  // which is what authors produce when they paste a heading above the table.
  for (const [index, row] of rows.entries()) {
    const filled = row.filter(
      (cell) => cell !== null && cell !== undefined && String(cell).trim() !== '',
    );
    if (filled.length >= 2) return index;
  }
  return -1;
}

export function readSheet(bytes: Uint8Array, requestedSheet?: string): ReadResult {
  let workbook: XLSX.WorkBook;

  try {
    workbook = XLSX.read(bytes, {
      type: 'array',
      // Hardening: never evaluate formulas, never follow links, keep cells raw.
      cellFormula: false,
      cellHTML: false,
      cellDates: true,
      dense: false,
    });
  } catch (cause) {
    return {
      ok: false,
      issues: [
        {
          column: null,
          message: `could not read the file as a spreadsheet: ${
            cause instanceof Error ? cause.message : 'unknown error'
          }`,
        },
      ],
    };
  }

  const availableSheets = workbook.SheetNames ?? [];
  if (availableSheets.length === 0) {
    return { ok: false, issues: [{ column: null, message: 'the workbook has no sheets' }] };
  }

  // Pick the sheet BY NAME, never by index, when one was requested.
  const sheetName =
    requestedSheet && availableSheets.includes(requestedSheet)
      ? requestedSheet
      : (availableSheets[0] as string);

  if (requestedSheet && !availableSheets.includes(requestedSheet)) {
    return {
      ok: false,
      issues: [
        {
          column: null,
          message: `sheet "${requestedSheet}" not found; this workbook has: ${availableSheets.join(', ')}`,
        },
      ],
    };
  }

  const sheet = workbook.Sheets[sheetName];
  if (!sheet) {
    return { ok: false, issues: [{ column: null, message: `sheet "${sheetName}" is empty` }] };
  }

  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: true,
    defval: '',
    blankrows: false,
  });

  if (grid.length === 0) {
    return { ok: false, issues: [{ column: null, message: `sheet "${sheetName}" has no rows` }] };
  }

  const headerIndex = findHeaderRowIndex(grid);
  if (headerIndex === -1) {
    return {
      ok: false,
      issues: [
        {
          column: null,
          message: `sheet "${sheetName}" has no header row; the first filled row must name the columns`,
        },
      ],
    };
  }

  const rows = grid.slice(headerIndex);

  if (rows.length - 1 > MAX_IMPORT_ROWS) {
    return {
      ok: false,
      issues: [
        {
          column: null,
          message: `${rows.length - 1} data rows exceeds the ${MAX_IMPORT_ROWS}-row limit for one import`,
        },
      ],
    };
  }

  return { ok: true, data: { sheetName, rows, availableSheets } };
}

/** Builds the blank template workbook offered for download. */
export function buildTemplateWorkbook(
  headers: readonly string[],
  examples: readonly (readonly (string | number)[])[],
): Uint8Array {
  return buildWorkbook(headers, examples, 'Questions');
}

/**
 * The candidate roster's blank template (§E #1).
 *
 * The same writer, a different sheet name, because this module is the only one
 * in the codebase that knows what a spreadsheet is and a second `XLSX.write`
 * somewhere else would be a second place for the hardening to be forgotten.
 */
export function buildRosterWorkbook(
  headers: readonly string[],
  examples: readonly (readonly (string | number)[])[],
): Uint8Array {
  return buildWorkbook(headers, examples, 'Candidates');
}

function buildWorkbook(
  headers: readonly string[],
  examples: readonly (readonly (string | number)[])[],
  sheetName: string,
): Uint8Array {
  const sheet = XLSX.utils.aoa_to_sheet([[...headers], ...examples.map((row) => [...row])]);
  sheet['!cols'] = headers.map((header) => ({ wch: Math.max(12, header.length + 2) }));

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, sheetName);

  const out = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
  return new Uint8Array(out);
}
