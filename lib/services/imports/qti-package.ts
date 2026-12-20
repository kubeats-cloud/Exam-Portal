import 'server-only';

import {
  isItemResource,
  isTestResource,
  isXmlSecurityRefusal,
  mapQtiItem,
  parseAssessmentItem,
  parseManifest,
  type QtiMappedQuestion,
} from '@/lib/engine';
import { MAX_DRAFT_ROWS, type ImportIssue } from '@/lib/contracts';
import { readZip, sniffZip, type ZipEntry } from './zip';

/**
 * Reading a QTI 2.1 content package (Pass 13, BUILD-SPEC §14).
 *
 * The I/O half of the QTI import: unzip, find the item files, hand each one to
 * `lib/engine/qti`, collect what came back. It decides nothing about what a
 * question IS — that is the engine's, and the engine is pure precisely so that
 * the rules about a hostile document can be unit-tested without a zip.
 *
 * ## Runs in the WORKER
 *
 * For the Pass 6 reason, unchanged: a package can hold five hundred items and
 * several megabytes of XML, and a request thread holding a parser is how an
 * exam-day API falls over for everybody else. The route handler stages bytes
 * and returns 202.
 *
 * ## The file is DATA
 *
 * It is a zip from a stranger wrapping XML from a stranger, which is two of the
 * best-known attack surfaces in computing stacked on each other. The defences
 * are all refusals, and they are all somewhere a test can reach them:
 *
 *   * the ZIP: entry count, per-entry and total expansion, compression ratio, a
 *     hard inflate ceiling, and path traversal — `./zip.ts`;
 *   * the XML: no DTD, no entity resolution, no external references, bounded
 *     depth, size and node count — `lib/engine/qti/xml.ts`;
 *   * and this module, which never writes a file, never follows a reference out
 *     of the package, and treats a HOSTILE finding as a refusal of the whole
 *     package rather than of one item.
 *
 * That last rule is the one worth arguing for. A merely broken item is one bad
 * question among fifty good ones and is reported as such. A document-type
 * declaration is not a mistake — it is somebody trying something — and the
 * right answer to "this archive is trying something" is to read none of it.
 */

/** Item files read from one package. Beyond this it is not a question bank. */
const MAX_ITEM_FILES = 600;

/** Files inspected when a package has no manifest. */
const MAX_SCANNED_FILES = 1_000;

/**
 * Wall-clock budget for reading one package.
 *
 * The XML reader is linear in a bounded input and every loop in it is capped, so
 * the time a package can cost is already bounded by construction. This is the
 * belt to that pair of braces, and it lives HERE rather than in the engine for
 * the obvious reason: a clock is I/O. It is checked between ITEMS — the only
 * place a synchronous read can be interrupted — so a six-hundred-item package on
 * a loaded worker reports what it managed rather than holding the job for ever.
 */
const PARSE_BUDGET_MS = 60_000;

export interface QtiPackageNotes {
  /** Item files the package pointed at. */
  itemFiles: number;
  /** Items that produced a draft question. */
  mapped: number;
  /** Items that could not be read at all, with the reason. */
  skipped: Array<{ file: string; reason: string }>;
  manifestFound: boolean;
  /** True when the package also described an exam (an assessmentTest). */
  testFound: boolean;
}

export interface QtiPackageRead {
  rows: QtiMappedQuestion[];
  notes: QtiPackageNotes;
  issues: ImportIssue[];
}

export type QtiReadOutcome =
  | { ok: true; read: QtiPackageRead }
  /**
   * `unparseable` is about the PACKAGE and is an instruction to the reviewer;
   * `failed` is about US and is a bug report. Pass 6's distinction, kept: one of
   * them tells somebody to enter fifty questions by hand, and it must never be
   * our own defect that says so.
   */
  | { ok: false; kind: 'unparseable' | 'failed'; issues: ImportIssue[] };

const issue = (message: string): ImportIssue => ({ column: null, message });

/**
 * A QTI upload is a zip, or a single item/manifest XML file.
 *
 * A SPREADSHEET is also a zip, and it has its own importer further up the same
 * page. Recognising one here would send an examiner who picked the wrong box
 * round a long loop ending in "no assessment items were found", so the extension
 * is checked for exactly that case — and `readQtiPackage()` says so in as many
 * words if one reaches it anyway.
 */
export function sniffQti(file: { name: string; bytes: Uint8Array }): boolean {
  if (/\.(xlsx|xlsm|xls)$/i.test(file.name)) return false;
  if (sniffZip(file.bytes)) return true;
  if (!/\.xml$/i.test(file.name)) return false;
  return looksLikeXml(file.bytes);
}

function looksLikeXml(bytes: Uint8Array): boolean {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 512)).trim();
  return head.startsWith('<?xml') || head.startsWith('<');
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes);
}

/** `items/../q1.xml` relative to `a/imsmanifest.xml` → `q1.xml`. */
function resolveHref(base: string, href: string): string {
  const baseParts = base.split('/').slice(0, -1);
  const parts = [...baseParts, ...href.split('/')];
  const out: string[] = [];

  for (const part of parts) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      // A href that climbs out of the package is refused by returning something
      // no entry can match, rather than by silently clamping it to the root.
      if (out.length === 0) return '__outside_the_package__';
      out.pop();
      continue;
    }
    out.push(part);
  }

  return out.join('/');
}

/**
 * Reads a package into draft questions.
 *
 * Returns rows in the engine's text shape; the caller turns them into
 * `DraftQuestionRow`s and stores them for review. Nothing here writes anything,
 * and nothing here can publish — the only route into the bank is the review
 * screen's confirm button.
 */
export function readQtiPackage(file: { name: string; bytes: Uint8Array }): QtiReadOutcome {
  if (file.bytes.byteLength === 0) {
    return { ok: false, kind: 'unparseable', issues: [issue('the uploaded file is empty')] };
  }

  let entries: ZipEntry[];

  if (sniffZip(file.bytes)) {
    const archive = readZip(file.bytes);
    if (!archive.ok) {
      return {
        ok: false,
        kind: 'unparseable',
        issues: [
          issue(
            archive.hostile
              ? `This package was refused: ${archive.reason}. Nothing in it was read.`
              : `This package could not be opened: ${archive.reason}`,
          ),
        ],
      };
    }
    entries = archive.entries;
  } else if (looksLikeXml(file.bytes)) {
    // A single assessmentItem, which is how one question usually travels.
    entries = [{ path: file.name || 'item.xml', bytes: file.bytes }];
  } else {
    return {
      ok: false,
      kind: 'unparseable',
      issues: [
        issue(
          `"${file.name}" is neither a zip content package nor an XML file; export the ` +
            'questions as a QTI 2.1 content package and upload that.',
        ),
      ],
    };
  }

  // An Office file is a zip too, and the examiner who uploaded one here wants
  // the spreadsheet importer, not forty lines about assessment items.
  if (entries.some((entry) => /^xl\/(workbook|worksheets)/i.test(entry.path))) {
    return {
      ok: false,
      kind: 'unparseable',
      issues: [
        issue(
          'This is an Excel workbook, not a QTI content package. Use the XLSX template import ' +
            'instead — it previews every row before anything is written.',
        ),
      ],
    };
  }

  const byPath = new Map(entries.map((entry) => [entry.path, entry]));
  const notes: QtiPackageNotes = {
    itemFiles: 0,
    mapped: 0,
    skipped: [],
    manifestFound: false,
    testFound: false,
  };
  const issues: ImportIssue[] = [];

  // --- the manifest ------------------------------------------------------------
  const manifestEntry = entries.find((entry) =>
    /(^|\/)imsmanifest\.xml$/i.test(entry.path),
  );

  let itemPaths: string[] = [];

  if (manifestEntry !== undefined) {
    notes.manifestFound = true;
    const manifest = parseManifest(decode(manifestEntry.bytes));

    if (!manifest.ok) {
      if (isXmlSecurityRefusal(manifest.errors)) {
        return {
          ok: false,
          kind: 'unparseable',
          issues: [
            issue(
              `This package's manifest was refused: ${manifest.errors[0]?.message ?? 'unsafe XML'} ` +
                'Nothing in the package was read.',
            ),
          ],
        };
      }
      issues.push(
        issue(
          `imsmanifest.xml could not be read (${manifest.errors[0]?.message ?? 'malformed'}); ` +
            'every XML file in the package was examined instead.',
        ),
      );
    } else {
      for (const resource of manifest.value.resources) {
        if (isTestResource(resource.type)) notes.testFound = true;
        if (!isItemResource(resource.type) || resource.href === '') continue;
        const resolved = resolveHref(manifestEntry.path, resource.href);
        if (byPath.has(resolved)) itemPaths.push(resolved);
        else {
          notes.skipped.push({
            file: resource.href,
            reason: 'the manifest points at a file that is not in the package',
          });
        }
      }
    }
  }

  // --- no manifest, or a manifest that named nothing we have -------------------
  if (itemPaths.length === 0) {
    if (manifestEntry === undefined) {
      issues.push(
        issue(
          'This package has no imsmanifest.xml, so every XML file in it was examined and the ' +
            'ones that are assessment items were imported.',
        ),
      );
    } else if (notes.manifestFound && issues.length === 0) {
      issues.push(
        issue(
          'The manifest listed no QTI 2.1 item resources, so every XML file in the package was ' +
            'examined instead.',
        ),
      );
    }

    itemPaths = entries
      .slice(0, MAX_SCANNED_FILES)
      .filter((entry) => /\.xml$/i.test(entry.path) && entry !== manifestEntry)
      .map((entry) => entry.path);
  }

  // --- the items ----------------------------------------------------------------
  const rows: QtiMappedQuestion[] = [];
  const startedAt = Date.now();
  let examined = 0;
  let outOfTime = false;

  for (const path of itemPaths) {
    if (rows.length >= MAX_DRAFT_ROWS) break;
    if (examined >= MAX_ITEM_FILES) break;
    if (Date.now() - startedAt > PARSE_BUDGET_MS) {
      outOfTime = true;
      break;
    }

    const entry = byPath.get(path);
    if (entry === undefined) continue;
    examined += 1;

    const parsed = parseAssessmentItem(decode(entry.bytes));

    if (!parsed.ok) {
      /**
       * A HOSTILE item refuses the whole package.
       *
       * Importing the other forty-nine questions and mentioning in a footnote
       * that one of them tried to read /etc/passwd would be the wrong shape of
       * answer: the archive is not a question paper with a problem in it, it is
       * a payload with questions around it.
       */
      if (isXmlSecurityRefusal(parsed.errors)) {
        return {
          ok: false,
          kind: 'unparseable',
          issues: [
            issue(
              `This package was refused because "${path}" is not safe to parse: ` +
                `${parsed.errors[0]?.message ?? 'unsafe XML'} No question from this package was ` +
                'imported.',
            ),
          ],
        };
      }

      // Not an item (a stylesheet, a test file, a stray XML), or malformed.
      notes.skipped.push({
        file: path,
        reason: parsed.errors[0]?.message ?? 'this file could not be read',
      });
      continue;
    }

    notes.itemFiles += 1;
    rows.push(mapQtiItem(parsed.value, rows.length + 1));
  }

  notes.mapped = rows.length;

  if (rows.length === 0) {
    return {
      ok: false,
      kind: 'unparseable',
      issues: [
        ...issues,
        issue(
          'No QTI assessment items were found in this package. Check it is a QTI 2.1 content ' +
            'package (a zip holding imsmanifest.xml and one XML file per question); QTI 1.2 and ' +
            'QTI 3.0 packages are not read by this importer.',
        ),
        ...notes.skipped
          .slice(0, 10)
          .map((skipped) => issue(`${skipped.file}: ${skipped.reason}`)),
      ],
    };
  }

  if (notes.skipped.length > 0) {
    issues.push(
      issue(
        `${notes.skipped.length} file${notes.skipped.length === 1 ? '' : 's'} in this package ` +
          `could not be read as a question and ${notes.skipped.length === 1 ? 'was' : 'were'} ` +
          `not imported: ${notes.skipped
            .slice(0, 8)
            .map((skipped) => `${skipped.file} (${skipped.reason})`)
            .join('; ')}`,
      ),
    );
  }

  if (notes.testFound) {
    issues.push(
      issue(
        'This package also describes an exam (an assessmentTest). Only the QUESTIONS are ' +
          'imported — build the exam, its sections and its timing in the exam builder, where ' +
          'this platform owns the rules.',
      ),
    );
  }

  if (examined >= MAX_ITEM_FILES || rows.length >= MAX_DRAFT_ROWS) {
    issues.push(
      issue(
        `This import was capped at ${rows.length} questions; split the package to import the ` +
          'rest.',
      ),
    );
  }

  if (outOfTime) {
    issues.push(
      issue(
        `This package took longer than ${PARSE_BUDGET_MS / 1000}s to read, so only the first ` +
          `${rows.length} question${rows.length === 1 ? '' : 's'} were imported. Split it into ` +
          'smaller packages to import the rest.',
      ),
    );
  }

  return { ok: true, read: { rows, notes, issues } };
}
