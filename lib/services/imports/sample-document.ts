import 'server-only';

/**
 * The PDF-assisted import's worked example (§8 path 2).
 *
 * ## Why this exists
 *
 * A tester uploaded a real PDF and got no questions out of it. The parser was
 * not silent — it wrote `unparseable` with a sentence saying so — but the
 * sentence described what was MISSING, and nobody had ever been shown what
 * present looks like. `lib/services/imports/pdf-structure.ts` recognises a
 * small, deliberate set of conventions, and until now those conventions lived
 * only in its regular expressions.
 *
 * So this module is the specification, in the form of a document a person can
 * open, read, and upload. The SAME content is served two ways:
 *
 *   * `.pdf` — what the help text calls a sample paper, and what somebody
 *     compares their own file against;
 *   * `.txt` — a plain Q&A document, which this importer also accepts, so the
 *     sample is a legitimate input and not merely a picture of one.
 *
 * Uploading either one produces four draft questions with their answer keys, so
 * "does the import work at all?" is answerable in thirty seconds without anyone
 * having to find a question paper first.
 *
 * ## Why the PDF is written by hand
 *
 * `unpdf` reads PDFs; it does not write them. The alternative was a second
 * multi-megabyte dependency to emit four pages of Helvetica, which is the trade
 * Pass 6 declined when it chose `unpdf` over `pdfjs-dist` in the first place.
 * What is written here is PDF 1.4 with uncompressed content streams and one of
 * the fourteen standard fonts, so there is no font embedding and no compression
 * to get wrong. `tests/fixtures/pdfs.ts` made the same decision for the same
 * reason; this is the product-side copy, and the unit test asserts that what it
 * emits parses back into the four questions it claims.
 */

import { SAMPLE_DOCUMENT_LINES } from '@/lib/contracts';

/**
 * The sample as a plain Q&A document — itself a valid upload to this importer.
 *
 * The lines themselves live in `lib/contracts/import-sample.ts`, because the
 * upload screen is a Client Component and cannot import anything from here.
 */
export function sampleDocumentText(): string {
  return `${SAMPLE_DOCUMENT_LINES.join('\n')}\n`;
}

/* ---------------------------------------------------------------------------
 * A minimal PDF writer
 * ------------------------------------------------------------------------- */

const PAGE_WIDTH = 595; // A4 at 72dpi
const PAGE_HEIGHT = 842;
const FONT_SIZE = 11;
const LEADING = 17;
const TOP_MARGIN = 64;
const LEFT_MARGIN = 56;
/** Lines that fit on one page between the margins. */
const LINES_PER_PAGE = Math.floor((PAGE_HEIGHT - TOP_MARGIN * 2) / LEADING);

/** Escapes a string for a PDF literal: `\`, `(`, `)` and anything non-ASCII. */
function pdfString(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 63;
    if (char === '\\' || char === '(' || char === ')') out += `\\${char}`;
    else if (code < 32 || code > 126) {
      // WinAnsi octal escape; anything outside Latin-1 becomes '?'. The sample
      // is deliberately plain ASCII, so this is a guard and not a conversion.
      out += code <= 255 ? `\\${code.toString(8).padStart(3, '0')}` : '?';
    } else out += char;
  }
  return out;
}

function contentStream(lines: readonly string[]): string {
  const parts: string[] = [
    'BT',
    `/F1 ${FONT_SIZE} Tf`,
    `${LEADING} TL`,
    `1 0 0 1 ${LEFT_MARGIN} ${PAGE_HEIGHT - TOP_MARGIN} Tm`,
  ];

  lines.forEach((line, index) => {
    // T* moves to the next line; the first line is already positioned.
    if (index > 0) parts.push('T*');
    parts.push(`(${pdfString(line)}) Tj`);
  });

  parts.push('ET');
  return parts.join('\n');
}

/**
 * The sample, as a PDF.
 *
 * Object offsets are measured from the bytes actually written rather than
 * computed, because pdf.js silently REBUILDS a broken cross-reference table —
 * a file that only opened because of that recovery would be a sample that works
 * here and fails in every other reader.
 */
export function sampleDocumentPdf(): Uint8Array {
  const pages: string[][] = [];
  for (let index = 0; index < SAMPLE_DOCUMENT_LINES.length; index += LINES_PER_PAGE) {
    pages.push([...SAMPLE_DOCUMENT_LINES.slice(index, index + LINES_PER_PAGE)]);
  }
  if (pages.length === 0) pages.push(['']);

  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;

  const push = (text: string) => {
    const bytes = encoder.encode(text);
    chunks.push(bytes);
    length += bytes.byteLength;
  };

  const object = (id: number, body: string) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\nendobj\n`);
  };

  push('%PDF-1.4\n');
  // A binary comment marks the file as binary for tools that sniff it.
  push('%âãÏÓ\n');

  // 1 catalog, 2 pages, 3 font, 4 info, then (page, content) per page.
  const pageObjectId = (index: number) => 5 + index * 2;
  const contentObjectId = (index: number) => 6 + index * 2;
  const kids = pages.map((_, index) => `${pageObjectId(index)} 0 R`).join(' ');

  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pages.length} /Kids [ ${kids} ] >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  object(
    4,
    '<< /Title (Sample question paper for PDF-assisted import) ' +
      '/Producer (KU Exam360 examination portal) >>',
  );

  pages.forEach((lines, index) => {
    const stream = contentStream(lines);
    object(
      pageObjectId(index),
      `<< /Type /Page /Parent 2 0 R /MediaBox [ 0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT} ] ` +
        `/Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjectId(index)} 0 R >>`,
    );
    object(
      contentObjectId(index),
      `<< /Length ${encoder.encode(stream).byteLength} >>\nstream\n${stream}\nendstream`,
    );
  });

  const maxId = 4 + pages.length * 2;
  const xrefOffset = length;

  let xref = `xref\n0 ${maxId + 1}\n0000000000 65535 f \n`;
  for (let id = 1; id <= maxId; id += 1) {
    xref += `${String(offsets[id] ?? 0).padStart(10, '0')} 00000 n \n`;
  }
  push(xref);
  push(
    `trailer\n<< /Size ${maxId + 1} /Root 1 0 R /Info 4 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
  );

  const out = new Uint8Array(length);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}
