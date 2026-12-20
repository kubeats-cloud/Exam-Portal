import 'server-only';

import { MAX_PDF_BYTES, MAX_PDF_PAGES, type DocumentSourceKind, type ImportIssue } from '@/lib/contracts';
import { sniffQti } from './qti-package';
import { linesFromItems, linesFromText, type SourceLine, type TextItem } from './pdf-structure';

/**
 * Reading a PDF (docs/BUILD-SPEC.md §8 path 2 — Pass 6).
 *
 * The ONLY module in the codebase that touches a PDF library, and the only one
 * that has to run in the worker. Everything downstream of it — the structuring,
 * the validation, the commit — works on lines of text and is pure.
 *
 * ## The library
 *
 * `unpdf`: Mozilla's pdf.js, packaged for servers by unjs. 2.5 MB unpacked,
 * **zero dependencies**, MIT, released this month.
 *
 * The two alternatives were both worse, and for reasons worth writing down:
 *
 *   * `pdfjs-dist` — the same engine, straight from Mozilla, but 37 MB unpacked
 *     because it ships the full web viewer, its WASM decoders, the CMap tables
 *     and the standard-font files. Fifteen times the weight in every image and
 *     every CI install, to call one function.
 *   * `pdf-parse` — depends on `@napi-rs/canvas`, a native binary, which text
 *     extraction has no use for at all. A compiled dependency on the API image
 *     for a feature that reads text is the wrong trade, and the Pass 1 note
 *     about `exceljs` pulling a vulnerable `unzipper` is the same lesson.
 *
 * `npm audit --audit-level=high` stays at **0**, which is the CI gate. If that
 * ever changes, the move is to vendor the text-extraction path or drop the
 * feature — not to accept a high-severity advisory, exactly as Pass 1 decided
 * for the spreadsheet reader.
 *
 * ## The file is DATA
 *
 * A PDF is a program format. It can carry JavaScript, embedded files, external
 * references, XFA forms and font programs, and none of that is wanted from a
 * question paper. The defences, in the order they matter:
 *
 *   * **Nothing is executed, because nothing is asked for.** Document JavaScript
 *     reaches a caller only through `getJSActions()` / OpenAction / annotation
 *     actions, and this module never reads any of them. `extractAttachments()`
 *     is never called either, so an embedded file stays embedded. That is the
 *     real guarantee; the options below are depth behind it.
 *   * `enableXfa: false` — an XFA document is detected and refused (§ below),
 *     never interpreted.
 *   * `useWorkerFetch: false` — no CMap, standard-font or ICC fetch over the
 *     network. A crafted document cannot make the worker reach for anything.
 *     (`useSystemFonts` is deliberately LEFT AT ITS DEFAULT. Turning it off was
 *     the first instinct — "do not read the host's fonts" sounds like
 *     hardening — but a local font-metrics read is not a vector worth closing,
 *     and without it pdf.js has no glyph widths for the non-embedded standard
 *     fonts almost every question paper uses: it warns, falls back, and the
 *     text it returns is the thing a reviewer has to trust. Security theatre
 *     that degrades extraction is a bad trade twice over.)
 *   * `useWasm: false`, `isOffscreenCanvasSupported: false`,
 *     `isImageDecoderSupported: false` — the JBIG2/JPX decoders and the canvas
 *     path are off. Nothing here renders, so nothing here decodes an image.
 *   * the source is always a `Uint8Array` — never a URL and never a path.
 *   * `stopAtErrors: false` — a damaged page is skipped, not fatal.
 *   * every loop is bounded (pages, items, characters) and the whole read is
 *     bounded in time, so one document cannot cost more than it is allowed to.
 *
 * Worth recording what is NOT in that list: `isEvalSupported`. Older pdf.js
 * compiled font programs with `new Function` and took that flag to turn it off;
 * the build behind `unpdf` has no such path left, and the option is gone from
 * `DocumentInitParameters` entirely. Setting it would be reassuring and inert —
 * which is the kind of security control this codebase has twice found and
 * removed (`current_user`, `revoke … from public`), so it is not added here.
 */

/** Items beyond this on one page are furniture, not questions. */
const MAX_ITEMS_PER_PAGE = 20_000;
/** Characters of text taken from the whole document. */
const MAX_TEXT_CHARS = 2_000_000;
/** The whole read, including pdf.js's own work. */
const PARSE_TIMEOUT_MS = 60_000;

export interface DocumentRead {
  lines: SourceLine[];
  pageCount: number;
  pagesParsed: number;
  pagesWithImages: number[];
  textLength: number;
  looksScanned: boolean;
  title: string | null;
}

export type DocumentReadOutcome =
  | { ok: true; read: DocumentRead }
  /**
   * `unparseable` is about the DOCUMENT and is the reviewer's cue to type the
   * questions in by hand. `failed` is about US. They are never collapsed: one of
   * them is an instruction and the other is a bug report.
   */
  | { ok: false; kind: 'unparseable' | 'failed'; issues: ImportIssue[] };

const issue = (message: string): ImportIssue => ({ column: null, message });

/** `%PDF-` at the start. The claimed content type is not evidence. */
export function sniffPdf(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 5) return false;
  return (
    bytes[0] === 0x25 && // %
    bytes[1] === 0x50 && // P
    bytes[2] === 0x44 && // D
    bytes[3] === 0x46 && // F
    bytes[4] === 0x2d //   -
  );
}

/** Rejects a file before any parser sees it. */
export function validateDocumentUpload(file: {
  name: string;
  bytes: Uint8Array;
  type?: string | undefined;
}): ImportIssue[] {
  const issues: ImportIssue[] = [];

  if (file.bytes.byteLength === 0) {
    issues.push(issue('the uploaded file is empty'));
    return issues;
  }

  if (file.bytes.byteLength > MAX_PDF_BYTES) {
    issues.push(
      issue(
        `file is ${(file.bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${
          MAX_PDF_BYTES / 1024 / 1024
        } MB`,
      ),
    );
  }

  const looksPdf = sniffPdf(file.bytes);
  const namedPdf = /\.pdf$/i.test(file.name);
  const namedText = /\.(txt|md|text)$/i.test(file.name);

  if (namedPdf && !looksPdf) {
    issues.push(
      issue(`"${file.name}" is named as a PDF but does not begin with %PDF- — it is not a PDF`),
    );
  }

  // Pass 13 — a QTI 2.1 content package (a zip) or a single assessmentItem XML.
  // Decided from the BYTES, like everything else here: a browser's content type
  // for a .zip is whatever the operating system told it.
  if (!namedPdf && !namedText && !looksPdf && !sniffQti(file)) {
    issues.push(issue(`"${file.name}" is not a .pdf, .txt, .zip (QTI package) or .xml file`));
  }

  return issues;
}

export function documentKindOf(file: { name: string; bytes: Uint8Array }): DocumentSourceKind {
  if (sniffPdf(file.bytes)) return 'pdf';
  // A zip, or an XML file: both are read by the QTI reader, which says so
  // clearly when the contents turn out not to be QTI at all.
  if (sniffQti(file)) return 'qti';
  return 'text';
}

/**
 * Reads a document into lines.
 *
 * Runs in the WORKER. §8 and the Pass 6 brief are explicit that parsing is not
 * done in a request, and the reason is visible in the constants above: this can
 * legitimately take a minute on a hundred-page paper, and a request thread
 * holding a PDF parser is how an exam-day API falls over.
 */
export async function readDocument(file: {
  name: string;
  bytes: Uint8Array;
}): Promise<DocumentReadOutcome> {
  const uploadIssues = validateDocumentUpload(file);
  if (uploadIssues.length > 0) {
    return { ok: false, kind: 'unparseable', issues: uploadIssues };
  }

  if (!sniffPdf(file.bytes)) return readPlainText(file.bytes);

  try {
    return await withTimeout(readPdf(file.bytes), PARSE_TIMEOUT_MS);
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const name = cause instanceof Error ? cause.name : '';

    // pdf.js's own vocabulary for "this file is not readable", as opposed to
    // "something broke". Both are reported honestly.
    if (/InvalidPDF|Invalid PDF structure|stream must have data|XRef/i.test(`${name} ${message}`)) {
      return {
        ok: false,
        kind: 'unparseable',
        issues: [
          issue(
            'this file could not be read as a PDF — it may be damaged, truncated, or not a PDF at all',
          ),
        ],
      };
    }

    if (/Password|Encrypt/i.test(`${name} ${message}`)) {
      return {
        ok: false,
        kind: 'unparseable',
        issues: [issue('this PDF is password-protected; remove the password and upload it again')],
      };
    }

    if (/timed out/i.test(message)) {
      return {
        ok: false,
        kind: 'unparseable',
        issues: [
          issue(
            `this document took longer than ${PARSE_TIMEOUT_MS / 1000}s to read; try splitting it into smaller files`,
          ),
        ],
      };
    }

    console.error('[imports.pdf] read failed', cause);
    return {
      ok: false,
      kind: 'failed',
      issues: [issue(`the document could not be read: ${message}`)],
    };
  }
}

async function readPdf(bytes: Uint8Array): Promise<DocumentReadOutcome> {
  // Imported lazily so the Next.js app never pulls a PDF engine into a route
  // it does not use; only the worker ever reaches this line.
  const { extractTextItems, getDocumentProxy, getMeta, inspectPages } = await import('unpdf');

  const document = await getDocumentProxy(
    // A COPY. pdf.js transfers the buffer it is given and leaves the caller's
    // view detached — and the caller here is a job that still holds those bytes.
    new Uint8Array(bytes),
    {
      // A damaged page is skipped rather than killing the document: half a paper
      // a reviewer can work with beats nothing at all.
      stopAtErrors: false,
      // XFA is detected and refused below, never interpreted.
      enableXfa: false,
      // Nothing is fetched over the network for this document — no CMaps, no
      // standard-font files, no ICC profiles.
      useWorkerFetch: false,
      // No @font-face is installed anywhere; this path renders nothing.
      disableFontFace: true,
      // No image decoding and no canvas. This path reads text.
      useWasm: false,
      isOffscreenCanvasSupported: false,
      isImageDecoderSupported: false,
    },
  );

  const meta = await getMeta(document).catch(() => null);

  if (meta?.info.EncryptFilterName) {
    return {
      ok: false,
      kind: 'unparseable',
      issues: [
        issue(
          'this PDF is encrypted; save an unprotected copy and upload that (the parser does not try passwords)',
        ),
      ],
    };
  }

  if (meta?.info.IsXFAPresent) {
    return {
      ok: false,
      kind: 'unparseable',
      issues: [
        issue(
          'this is an XFA form rather than a normal PDF; print it to PDF and upload the result',
        ),
      ],
    };
  }

  const pageCount = document.numPages;
  if (pageCount === 0) {
    return { ok: false, kind: 'unparseable', issues: [issue('this PDF has no pages')] };
  }

  const pagesParsed = Math.min(pageCount, MAX_PDF_PAGES);
  const pageNumbers = Array.from({ length: pagesParsed }, (_, index) => index + 1);

  const inspected = await inspectPages(document, { pages: pageNumbers }).catch(() => null);
  const pagesWithImages: number[] = [];
  let imageCoverage = 0;

  inspected?.pages.forEach((page, index) => {
    if (page.imageCount > 0) pagesWithImages.push(index + 1);
    imageCoverage = Math.max(imageCoverage, page.imageCoverage);
  });

  const extracted = await extractTextItems(document, { pages: pageNumbers });

  let budget = MAX_TEXT_CHARS;
  const pages: TextItem[][] = extracted.items.map((items) => {
    const kept: TextItem[] = [];
    for (const item of items.slice(0, MAX_ITEMS_PER_PAGE)) {
      if (budget <= 0) break;
      budget -= item.str.length;
      kept.push({
        str: item.str,
        x: item.x,
        y: item.y,
        width: item.width,
        height: item.height,
        fontSize: item.fontSize,
        hasEOL: item.hasEOL,
      });
    }
    return kept;
  });

  const lines = linesFromItems(pages);
  const textLength = lines.reduce((sum, line) => sum + line.text.length, 0);

  /**
   * A scan: pixels where there should be characters.
   *
   * Reported as `unparseable` rather than attempted, because OCR is not in this
   * pass and a reviewer staring at an empty review screen deserves to be told
   * why. The threshold is deliberately generous — a paper with a handful of
   * stray characters from a header stamp is still a scan.
   */
  const looksScanned = textLength < 40 && (pagesWithImages.length > 0 || imageCoverage > 0.2);

  if (textLength === 0) {
    /**
     * Pages, but no characters on them.
     *
     * The ADVICE is the same whether or not the images are detectable, so the
     * message says it either way. A scan is the usual cause and shows up as
     * image XObjects; a vector export or a PDF whose fonts were converted to
     * outlines looks identical to a reader and carries none. An earlier draft
     * of this branch only gave the useful sentence when it could see images,
     * and left everyone else with "no text could be extracted" — true, and a
     * dead end.
     */
    const detail = pagesWithImages.length > 0 || imageCoverage > 0 ? ' or a set of images' : '';
    return {
      ok: false,
      kind: 'unparseable',
      issues: [
        issue(
          `this PDF has no text layer — the pages are a picture${detail}, not characters. ` +
            'Text recognition is not part of this import: enter the questions by hand, use the ' +
            'XLSX template, or upload a PDF exported from the original document.',
        ),
      ],
    };
  }

  return {
    ok: true,
    read: {
      lines,
      pageCount,
      pagesParsed,
      pagesWithImages,
      textLength,
      looksScanned,
      title: meta?.info.Title ?? null,
    },
  };
}

/**
 * The plain Q&A document path. §8 says "PDF / Q-A document", and a .txt paper
 * pasted out of Word is the easiest thing in the world to structure — the line
 * breaks are already there, so there is nothing to reconstruct.
 */
function readPlainText(bytes: Uint8Array): DocumentReadOutcome {
  const text = new TextDecoder('utf-8', { fatal: false })
    .decode(bytes)
    .slice(0, MAX_TEXT_CHARS)
    // A lone \r (classic Mac, and some exports) is still a line break.
    .replace(/\r\n?/g, '\n');

  const lines = linesFromText([text]);
  const textLength = lines.reduce((sum, line) => sum + line.text.length, 0);

  if (textLength === 0) {
    return {
      ok: false,
      kind: 'unparseable',
      issues: [issue('this file contains no readable text')],
    };
  }

  return {
    ok: true,
    read: {
      lines,
      pageCount: 1,
      pagesParsed: 1,
      pagesWithImages: [],
      textLength,
      looksScanned: false,
      title: null,
    },
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`reading the document timed out`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause: unknown) => {
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });
}
