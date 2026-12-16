/**
 * Minimal PDF writer, for fixtures.
 *
 * Pass 6 needs real PDFs to parse, and the project does not ship a PDF *writer*
 * — `unpdf` only reads. Rather than add a second multi-megabyte dependency for
 * test data, this emits PDF 1.4 by hand: uncompressed content streams of
 * `BT … Tj ET` text operators with one of the fourteen standard fonts, which
 * needs no font embedding and no compression.
 *
 * It is the same decision as `tests/fixtures/workbooks.ts`, which builds its
 * XLSX from the library the app already depends on: test data should not drag
 * in a dependency the product does not need.
 *
 * The output is deliberately plain. A fixture that exercised every PDF feature
 * would be testing pdf.js, which Mozilla already does; what these fixtures have
 * to exercise is the *structuring* of text that comes back out.
 */

/** Escapes a string for a PDF literal: `\`, `(`, `)` and non-ASCII. */
function pdfString(text: string): string {
  let out = '';
  for (const char of text) {
    const code = char.codePointAt(0) ?? 63;
    if (char === '\\' || char === '(' || char === ')') out += `\\${char}`;
    else if (code < 32 || code > 126) {
      // WinAnsi octal escape. Anything outside Latin-1 becomes '?', which is
      // honest: a fixture is not the place to test font encoding.
      out += code <= 255 ? `\\${code.toString(8).padStart(3, '0')}` : '?';
    } else out += char;
  }
  return out;
}

export interface PdfPageSpec {
  /** One entry per line, laid out top to bottom. */
  lines: readonly string[];
  /** Points from the top of the page to the first line. */
  top?: number;
  /** Points between baselines. */
  leading?: number;
  fontSize?: number;
  /**
   * Draws an opaque rectangle over part of the page, so `inspectPages()` reports
   * image coverage. Used to exercise the "there is a figure here, attach it by
   * hand" flag — a filled rectangle is not an image XObject, so this covers the
   * *geometry* half; `imageOnPage` in the fixtures below is the flag itself.
   */
  filledBox?: { x: number; y: number; width: number; height: number };
}

const PAGE_WIDTH = 595; // A4 at 72dpi
const PAGE_HEIGHT = 842;

function contentStream(page: PdfPageSpec): string {
  const fontSize = page.fontSize ?? 11;
  const leading = page.leading ?? fontSize * 1.6;
  const top = page.top ?? 60;

  const parts: string[] = [];

  if (page.filledBox) {
    const { x, y, width, height } = page.filledBox;
    parts.push(`0.8 0.8 0.8 rg`, `${x} ${y} ${width} ${height} re`, `f`);
  }

  parts.push('BT', `/F1 ${fontSize} Tf`, `${leading} TL`, `1 0 0 1 56 ${PAGE_HEIGHT - top} Tm`);

  page.lines.forEach((line, index) => {
    // T* moves to the next line; the first line is already positioned.
    if (index > 0) parts.push('T*');
    parts.push(`(${pdfString(line)}) Tj`);
  });

  parts.push('ET');
  return parts.join('\n');
}

/**
 * Builds a PDF from page specs.
 *
 * Objects are laid out in a fixed order and the xref offsets measured from the
 * bytes actually written, so the file is structurally valid rather than
 * approximately so — pdf.js rebuilds a broken xref, and a fixture that only
 * worked because of that recovery would be testing the wrong thing.
 */
export function buildPdf(pages: readonly PdfPageSpec[], options?: { title?: string }): Uint8Array {
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];
  const offsets: number[] = [];
  let length = 0;

  const push = (text: string) => {
    const bytes = encoder.encode(text);
    chunks.push(bytes);
    length += bytes.byteLength;
  };

  /** Records where this object starts, then writes it. */
  const object = (id: number, body: string) => {
    offsets[id] = length;
    push(`${id} 0 obj\n${body}\nendobj\n`);
  };

  push('%PDF-1.4\n');
  // A binary comment marks the file as binary for tools that sniff it.
  push('%âãÏÓ\n');

  const pageCount = pages.length;
  // 1 catalog, 2 pages, 3 font, 4 info, then (page, content) per page.
  const pageObjectId = (index: number) => 5 + index * 2;
  const contentObjectId = (index: number) => 6 + index * 2;

  const kids = pages.map((_, index) => `${pageObjectId(index)} 0 R`).join(' ');

  object(1, '<< /Type /Catalog /Pages 2 0 R >>');
  object(2, `<< /Type /Pages /Count ${pageCount} /Kids [ ${kids} ] >>`);
  object(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  object(
    4,
    `<< /Title (${pdfString(options?.title ?? 'Question paper')}) /Producer (exam-portal test fixture) >>`,
  );

  pages.forEach((page, index) => {
    const stream = contentStream(page);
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

  const maxId = 4 + pageCount * 2;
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

/* ---------------------------------------------------------------------------
 * The fixtures themselves
 * ------------------------------------------------------------------------- */

/**
 * A well-formed question paper: numbered questions, lettered options, and an
 * answer key section at the end — the shape a university question bank actually
 * arrives in.
 */
export function samplePdfQuestionPaper(): Uint8Array {
  return buildPdf(
    [
      {
        lines: [
          'MID-SEMESTER EXAMINATION 2026',
          'Physics I  -  Section A  -  4 marks each',
          '',
          '1. Which planet is closest to the Sun?',
          '   (A) Venus',
          '   (B) Mercury',
          '   (C) Mars',
          '   (D) Earth',
          '',
          '2. What is the SI unit of force?',
          '   (A) Joule',
          '   (B) Pascal',
          '   (C) Newton',
          '   (D) Watt',
          '',
          '3. Which gas do plants absorb during photosynthesis?',
          '   (A) Oxygen',
          '   (B) Nitrogen',
          '   (C) Carbon dioxide',
          '   (D) Helium',
        ],
      },
      {
        lines: [
          '4. The acceleration due to gravity at sea level is closest to:',
          '   (A) 7.8 m/s2',
          '   (B) 8.8 m/s2',
          '   (C) 9.8 m/s2',
          '   (D) 10.8 m/s2',
          '',
          '',
          'ANSWER KEY',
          '1. B    2. C    3. C    4. C',
        ],
      },
    ],
    { title: 'Physics I mid-semester' },
  );
}

/**
 * The same four questions with the key written INLINE after each question —
 * the other common layout — plus one question with no key at all, which must
 * come back flagged rather than guessed.
 */
export function inlineKeyPdfQuestionPaper(): Uint8Array {
  return buildPdf([
    {
      lines: [
        'Chemistry quiz',
        '',
        'Q1. Which of these is a noble gas?',
        'A) Hydrogen',
        'B) Helium',
        'C) Lithium',
        'D) Sodium',
        'Ans: B',
        '',
        'Q2. What is the chemical symbol for gold?',
        'A) Ag',
        'B) Au',
        'C) Gd',
        'D) Go',
        'Answer: B',
        '',
        'Q3. Which acid is found in vinegar? [2 marks]',
        'A) Citric acid',
        'B) Acetic acid',
        'C) Sulphuric acid',
        'D) Nitric acid',
      ],
    },
  ]);
}

/** A PDF with no text layer at all — the shape a scan has. */
export function scannedPdf(): Uint8Array {
  return buildPdf([
    { lines: [], filledBox: { x: 40, y: 40, width: 515, height: 762 } },
    { lines: [], filledBox: { x: 40, y: 40, width: 515, height: 762 } },
  ]);
}

/** Text, but nothing that looks like a question. */
export function prosePdf(): Uint8Array {
  return buildPdf([
    {
      lines: [
        'Department of Physics',
        'Minutes of the examination committee meeting',
        '',
        'The committee met on Tuesday to review the moderation policy. It was agreed',
        'that the second examiner would review a ten per cent sample of scripts, and',
        'that borderline cases would be referred to the external examiner.',
      ],
    },
  ]);
}

/** Not a PDF at all. */
export function notAPdf(): Uint8Array {
  return new TextEncoder().encode(
    'This is a plain text file that someone renamed to .pdf, which happens.',
  );
}

/** A PDF header followed by rubbish — truncated in transit, or a bad export. */
export function truncatedPdf(): Uint8Array {
  const whole = samplePdfQuestionPaper();
  return whole.slice(0, Math.min(400, whole.byteLength));
}
