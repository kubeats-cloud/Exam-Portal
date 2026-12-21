import * as XLSX from '@e965/xlsx';
import { buildFixtureZip } from './qti-zip';

/**
 * Fixtures for the two structured-import FORMATS.
 *
 * Built independently of the code they test, for the Pass 13 reason recorded
 * beside `qti-zip.ts`: a fixture is an INPUT, and building a hostile archive
 * with the reader's own writer is a weaker test than building it separately.
 * `buildFixtureZip` is the fixtures' own zip writer and is reused here; the
 * ordinary-workbook fixtures in `./workbooks.ts` go through SheetJS, which is
 * what a real author's spreadsheet program is.
 */

/**
 * The same grid as a CSV.
 *
 * Deliberately NOT `csvText()` from the export service and not SheetJS's own
 * CSV writer — this is the file a human's spreadsheet program would save, and
 * writing it here is what makes "a .csv and the equivalent .xlsx import
 * identically" an assertion about two independent paths rather than about one
 * round trip.
 *
 * Every cell is quoted, which is legal for all of them and is what Excel's
 * "CSV UTF-8" does for any cell that needs it.
 */
export function csvFromRows(
  rows: readonly (readonly (string | number | null)[])[],
  delimiter = ',',
): Uint8Array {
  const text = rows
    .map((row) =>
      row.map((cell) => `"${String(cell ?? '').replace(/"/gu, '""')}"`).join(delimiter),
    )
    .join('\r\n');
  return new TextEncoder().encode(`${text}\r\n`);
}

/** The same grid as a CSV with no quoting at all — the other common shape. */
export function bareCsvFromRows(
  rows: readonly (readonly (string | number | null)[])[],
): Uint8Array {
  return new TextEncoder().encode(
    `${rows.map((row) => row.map((cell) => String(cell ?? '')).join(',')).join('\n')}\n`,
  );
}

/** The minimum entries that make an archive look like a workbook. */
const WORKBOOK_SKELETON = [
  {
    path: '[Content_Types].xml',
    content:
      '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>',
  },
  {
    path: 'xl/workbook.xml',
    content:
      '<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheets><sheet name="Questions" sheetId="1" r:id="rId1"/></sheets></workbook>',
  },
  { path: 'xl/worksheets/sheet1.xml', content: '<worksheet><sheetData/></worksheet>' },
] as const;

/**
 * A macro-enabled workbook NAMED `.xlsx`.
 *
 * The point of the fixture: renaming an .xlsm changes nothing about the file,
 * so the guard has to look for `xl/vbaProject.bin` rather than at the extension.
 */
export function macroWorkbook(): Uint8Array {
  return buildFixtureZip([
    ...WORKBOOK_SKELETON,
    /* Not real VBA — the guard refuses on the PATH, and shipping a working
       macro in a test fixture would be an odd thing to have in a repository. */
    { path: 'xl/vbaProject.bin', content: new Uint8Array([0x00, 0x41, 0x74, 0x74, 0x72]) },
  ]);
}

/**
 * An archive whose single entry DECLARES far more than the limits allow.
 *
 * Highly compressible input, so the declared uncompressed size is enormous and
 * the file on disk is small — which is the whole shape of the attack, and the
 * reason the limits are applied to the central directory's claim before
 * anything is inflated.
 */
export function zipBombWorkbook(): Uint8Array {
  return buildFixtureZip([
    ...WORKBOOK_SKELETON,
    {
      path: 'xl/worksheets/sheet2.xml',
      /* 40 MB of one repeated byte: over `WORKBOOK_ZIP_LIMITS.maxEntryBytes`
         (32 MB) and compressing to a few kilobytes. */
      content: new Uint8Array(40 * 1024 * 1024).fill(0x41),
    },
  ]);
}

/**
 * A workbook with more entries than one question sheet could ever need.
 *
 * Refused on the ENTRY COUNT, from the end-of-central-directory record, without
 * reading a single entry.
 */
export function manyEntryWorkbook(): Uint8Array {
  return buildFixtureZip([
    ...WORKBOOK_SKELETON,
    ...Array.from({ length: 400 }, (_unused, index) => ({
      path: `xl/media/image${index}.bin`,
      content: `padding ${index}`,
    })),
  ]);
}

/** A workbook far larger than `MAX_IMPORT_BYTES`, for the size gate. */
export function oversizeWorkbook(rows: number): Uint8Array {
  const sheet = XLSX.utils.aoa_to_sheet([
    ['type', 'stem', 'optionA', 'optionB', 'correct', 'marks'],
    ...Array.from({ length: rows }, (_unused, index) => [
      'mcq_single',
      /* Incompressible-ish padding, so the file on disk really is large rather
         than a small archive that merely claims to be. */
      `Question ${index} ${Math.random().toString(36).repeat(60)}`,
      'Delhi',
      'Mumbai',
      'A',
      4,
    ]),
  ]);
  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, sheet, 'Questions');
  return new Uint8Array(XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer);
}
