import 'server-only';

import type { ImportIssue } from '@/lib/contracts';
import { readCsv } from './csv-reader';
import { guardWorkbook } from './workbook-guard';
import { readSheet, type SheetData } from './xlsx-reader';

/**
 * ONE schema, two input formats.
 *
 * The structured import is a single pipeline — `mapCellRows()` → `mapRow()` →
 * Zod → `lib/engine` → `toBatchRow()` → `import_questions_batch()` — and every
 * pass that has added a SOURCE to it has added one by producing cells for that
 * pipeline rather than by building a second one (Pass 6's PDF drafts, Pass 13's
 * QTI packages). A CSV is the same move, and the smallest of them: it is
 * already a grid.
 *
 * This module is the whole of the difference between the two formats. Above it,
 * `dryRunImport()` and `commitImport()` do not know which was uploaded; below
 * it, each reader knows nothing about questions.
 *
 * ## Why the format is decided by the BYTES, not only by the name
 *
 * `file.name` is whatever the browser sent. A zip named `.csv` would otherwise
 * be decoded as text and produce a hundred incomprehensible per-row errors
 * instead of one sentence about the file; an .xlsx named `.csv` is a mistake
 * somebody makes weekly. So the extension chooses the EXPECTATION and the
 * signature chooses the reader, and a disagreement is reported as what it is.
 * Pass 7's rule about mime types — decide from the bytes — applied to a
 * spreadsheet.
 */

export type TabularFormat = 'csv' | 'xlsx';

export interface TabularSheet extends SheetData {
  format: TabularFormat;
}

export type TabularReadResult =
  | { ok: true; data: TabularSheet }
  | { ok: false; issues: ImportIssue[] };

/** `PK\x03\x04` — what makes a file a zip, and therefore possibly an .xlsx. */
function looksLikeZip(bytes: Uint8Array): boolean {
  return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

/** `D0 CF 11 E0` — an OLE2 compound document: a legacy or encrypted workbook. */
function looksLikeOle2(bytes: Uint8Array): boolean {
  return bytes[0] === 0xd0 && bytes[1] === 0xcf && bytes[2] === 0x11 && bytes[3] === 0xe0;
}

/**
 * Which reader these bytes need, whatever the file is called.
 *
 * An OLE2 file is reported as `xlsx` so the workbook guard gets it and can name
 * it ("password-protected or legacy"); sending it to the CSV reader would say
 * only that it is not valid UTF-8.
 */
export function detectFormat(bytes: Uint8Array, fileName: string): TabularFormat {
  if (looksLikeZip(bytes) || looksLikeOle2(bytes)) return 'xlsx';
  if (/\.csv$/iu.test(fileName)) return 'csv';
  /* Named .xlsx and not a zip: let the workbook guard say why, in its words. */
  if (/\.xlsx?$/iu.test(fileName) || /\.xlsm$/iu.test(fileName)) return 'xlsx';
  return 'csv';
}

/**
 * Reads either format into the one grid the pipeline consumes.
 *
 * `requestedSheet` is meaningless for a CSV — there is one grid — and naming one
 * is reported rather than ignored: a reviewer who typed a sheet name and got the
 * wrong data silently is worse off than one who is told the field does not
 * apply. Pass 6's "flag, never guess".
 */
export function readTabular(
  bytes: Uint8Array,
  fileName: string,
  requestedSheet?: string,
): TabularReadResult {
  const format = detectFormat(bytes, fileName);

  if (format === 'xlsx') {
    if (/\.csv$/iu.test(fileName)) {
      return {
        ok: false,
        issues: [
          {
            column: null,
            message: `"${fileName}" is named .csv but its contents are a spreadsheet file. Rename it to .xlsx, or save it again as CSV UTF-8`,
          },
        ],
      };
    }

    /* The container, before the library. See ./workbook-guard.ts. */
    const guarded = guardWorkbook(bytes);
    if (!guarded.ok) return { ok: false, issues: guarded.issues };

    const sheet = readSheet(bytes, requestedSheet);
    return sheet.ok ? { ok: true, data: { ...sheet.data, format } } : sheet;
  }

  const csv = readCsv(bytes);
  if (!csv.ok) return csv;

  /* Named for what it is. The preview prints this where a workbook prints its
     sheet name, and "CSV (comma-separated)" is a true answer to "which sheet
     did you read" for a file that has none. */
  const sheetName = csvSheetName(csv.data.delimiter);

  /*
    A sheet name on a CSV is refused rather than ignored — Pass 6's "flag, never
    guess": a reviewer who typed a sheet name and silently got the wrong data is
    worse off than one who is told the field does not apply.

    The ONE exception is this function's own descriptor. A client that echoes
    the preview's reported `sheetName` back on commit is a natural thing to
    build — ours did, and it made a clean preview fail at commit with "the sheet
    could not be read", which is precisely the disagreement the shared pipeline
    exists to prevent. The descriptor is not a selector, so accepting it back
    cannot select the wrong anything: there is one grid. A real sheet name
    ("Questions") is still refused.
  */
  if (requestedSheet && requestedSheet.trim() !== '' && requestedSheet.trim() !== sheetName) {
    return {
      ok: false,
      issues: [
        {
          column: null,
          message: `a CSV file has only one sheet, so "${requestedSheet}" cannot be selected. Clear the sheet name, or upload the .xlsx this sheet came from`,
        },
      ],
    };
  }

  return {
    ok: true,
    data: {
      sheetName,
      rows: csv.data.rows,
      availableSheets: [],
      format,
    },
  };
}

/** The descriptor a CSV reports in place of a sheet name. */
export function csvSheetName(delimiter: string): string {
  return `CSV (${describeDelimiter(delimiter)}-separated)`;
}

function describeDelimiter(delimiter: string): string {
  switch (delimiter) {
    case ';':
      return 'semicolon';
    case '\t':
      return 'tab';
    case '|':
      return 'pipe';
    default:
      return 'comma';
  }
}
