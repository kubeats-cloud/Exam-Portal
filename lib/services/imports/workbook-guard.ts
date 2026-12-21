import 'server-only';

import { type ImportIssue } from '@/lib/contracts';
import { readZip, sniffZip, type ZipLimits } from './zip';

/**
 * What an .xlsx is, before it is a spreadsheet.
 *
 * An .xlsx is a ZIP. The structured import has read one since Pass 1 by handing
 * the bytes straight to SheetJS, which is a library doing its own unzipping with
 * its own limits — and Pass 13 established the house rule for this format:
 * decide from the CENTRAL DIRECTORY, against declared sizes, BEFORE inflating
 * anything. `./zip.ts` already implements exactly that for QTI packages, and
 * there is no reason a workbook from a stranger deserves less.
 *
 * So this module runs first and the library runs second. Three refusals:
 *
 *   * **a zip bomb** — entry count, per-entry and total uncompressed bytes, and
 *     the expansion ratio, all from `./zip.ts`'s own limits machinery;
 *   * **a macro-bearing workbook** — `xl/vbaProject.bin`, which is what an .xlsm
 *     actually IS. Detected from the archive rather than from the extension,
 *     because renaming `paper.xlsm` to `paper.xlsx` changes nothing about the
 *     file;
 *   * **a password-protected workbook** — an encrypted Office file is not a zip
 *     at all: it is an OLE2 compound document (`D0 CF 11 E0`) wrapping an
 *     `EncryptedPackage` stream. Named as what it is, with what to do about it,
 *     rather than reported as "could not read the file as a spreadsheet".
 *
 * ## What it is NOT
 *
 * It is not `ARTIFACT_SCANNER`. That provider inspects CANDIDATE ANSWER files
 * and refuses the ZIP signature outright, on sight, as a dangerous container —
 * so running a workbook through it would refuse every .xlsx ever uploaded. The
 * two controls are about different files with different threat models, and
 * conflating them would have replaced a working import with a uniform refusal.
 * Stated here because "reuse the artifact scanner" is the obvious-looking thing
 * to do and it is wrong.
 */

/**
 * Limits for ONE workbook, tighter than the QTI package's.
 *
 * A question paper's workbook is sheet XML and shared strings — text that
 * compresses hard, hence the generous ratio — and it has no business holding
 * five hundred files. `MAX_IMPORT_BYTES` (5 MB) already caps the compressed
 * input; these cap what it is allowed to become.
 */
export const WORKBOOK_ZIP_LIMITS: ZipLimits = {
  /* A plain workbook is a dozen entries. A hundred allows for many sheets,
     styles, themes and a few images without allowing an archive of archives. */
  maxEntries: 200,
  /** One sheet's XML. A 2 000-row question sheet is well under this. */
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 64 * 1024 * 1024,
  /** XML compresses 100:1 routinely; this is the backstop behind the ceilings. */
  maxRatio: 500,
  maxPathLength: 240,
};

/** `D0 CF 11 E0 A1 B1 1A E1` — an OLE2 compound document. */
const OLE2_SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

/** The entry whose presence IS a macro-enabled workbook. */
const VBA_ENTRY = 'xl/vbaproject.bin';

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return signature.every((byte, index) => bytes[index] === byte);
}

export type WorkbookGuardResult = { ok: true } | { ok: false; issues: ImportIssue[] };

function refuse(message: string): WorkbookGuardResult {
  return { ok: false, issues: [{ column: null, message }] };
}

/**
 * Checks the container. Call BEFORE handing the bytes to the spreadsheet
 * library.
 */
export function guardWorkbook(bytes: Uint8Array): WorkbookGuardResult {
  if (startsWith(bytes, OLE2_SIGNATURE)) {
    /*
      Two very different files share this signature, and the message covers
      both, because from the outside they are indistinguishable without parsing
      the compound document: a PASSWORD-PROTECTED .xlsx, and a legacy .xls.
      Neither is readable here and neither should be — an encrypted workbook
      cannot be parsed without the password, and a BIFF .xls is not a zip, so
      none of the limits above apply to it and a macro inside one cannot be
      found at all.
    */
    return refuse(
      'this is a password-protected or legacy Excel file, not an .xlsx workbook. Open it in ' +
        'your spreadsheet program, remove any password, and save it as .xlsx or CSV UTF-8',
    );
  }

  if (!sniffZip(bytes)) {
    return refuse(
      'this is not an .xlsx workbook (an .xlsx is a zip archive and this file is not one). ' +
        'Save it as .xlsx or CSV UTF-8 and upload it again',
    );
  }

  const archive = readZip(bytes, WORKBOOK_ZIP_LIMITS);
  if (!archive.ok) {
    /*
      `hostile` is `./zip.ts`'s own distinction and it is kept: an archive that
      declares 4 000 entries or a 500:1 expansion is somebody trying something,
      and the message says so rather than suggesting the author re-save it.
    */
    return refuse(
      archive.hostile
        ? `this workbook was refused: ${archive.reason}. That is not what a question sheet looks like`
        : `this workbook could not be read: ${archive.reason}`,
    );
  }

  const macro = archive.entries.find((entry) => entry.path.toLowerCase() === VBA_ENTRY);
  if (macro) {
    return refuse(
      'this workbook contains macros (a .xlsm, whatever it is named). Macros are never run by ' +
        'this importer, but a macro-bearing file is not accepted: save the sheet as .xlsx or ' +
        'CSV UTF-8 and upload that',
    );
  }

  return { ok: true };
}
