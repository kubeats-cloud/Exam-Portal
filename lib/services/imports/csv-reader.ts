import 'server-only';

import { MAX_IMPORT_ROWS, type ImportIssue } from '@/lib/contracts';

/**
 * CSV, as the SECOND input format for the one structured import.
 *
 * The prototype's structured-import card has always said "CSV / XLSX" and
 * offered `accept=".csv,.xlsx"`; the port implemented the XLSX half (Pass 1)
 * and the card was a promise the parser did not keep. This closes it.
 *
 * ## Why a parser and not a dependency
 *
 * The same judgement Pass 13 made about the zip reader. A CSV is a handful of
 * rules — quoted fields, a doubled quote inside one, embedded commas and
 * newlines — and the whole of it is below. A dependency would add a package to
 * the `npm audit --audit-level=high` gate and a configuration surface, for
 * ninety lines. `@e965/xlsx` can in fact read a CSV, and is deliberately not
 * used for it: its reader would guess at types, so `0012345` in a roll-number
 * column would arrive as the number 12345.
 *
 * ## Every cell comes out as a STRING, and that is the point
 *
 * `cellText()` turns an XLSX numeric cell into the same string this reader
 * produces for the same characters — `9.8` from a float cell and `"9.8"` from a
 * comma-separated one both reach `mapRow()` as `9.8`. That is what makes "a
 * .csv and the equivalent .xlsx import identically" a provable claim rather
 * than a hope, and `tests/integration/import-csv.test.ts` asserts it by
 * comparing the rows that reach the RPC.
 *
 * ## What it refuses
 *
 * The row cap is `MAX_IMPORT_ROWS`, shared with the XLSX path. The byte cap is
 * the caller's (`validateUpload`), applied before anything here runs. There is
 * no formula evaluation to disable because a CSV has no formulas — a leading
 * `=` is a cell whose text begins with `=`, and it is handed on as text.
 */

export interface CsvSheet {
  /** Row 0 is the header row. Every cell is a trimmed string. */
  rows: string[][];
  /** The separator that was detected, for the preview to report. */
  delimiter: string;
}

export type CsvReadResult = { ok: true; data: CsvSheet } | { ok: false; issues: ImportIssue[] };

/** Separators a real spreadsheet export uses. Comma first: it is the default. */
const DELIMITERS = [',', ';', '\t', '|'] as const;

/**
 * Decodes the bytes, rejecting anything that is not text.
 *
 * `fatal: true` is the whole check: a zip, a PDF or a UTF-16 file reaches here
 * only by being named `.csv`, and a decoder that silently substituted U+FFFD
 * would hand the mapper a sheet of replacement characters and report a hundred
 * mystifying per-row errors instead of one sentence about the file.
 */
function decode(bytes: Uint8Array): { text: string } | { issue: string } {
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    /* Strip the BOM Excel writes in front of a UTF-8 CSV. Left in place it
       becomes part of the first header's text and `type` stops matching. */
    return { text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text };
  } catch {
    return {
      issue:
        'the file is not valid UTF-8 text. Save it again as "CSV UTF-8" from your spreadsheet ' +
        'program, or upload the .xlsx instead',
    };
  }
}

/**
 * Picks the separator from the HEADER LINE only.
 *
 * Counting over the whole document would let a question stem full of commas
 * outvote a semicolon-separated header. Quoted sections are skipped, so a
 * heading like `"Marks, total"` does not cast a vote for the comma — which is
 * the case that makes counting naively wrong rather than merely crude.
 */
export function detectDelimiter(text: string): string {
  const line = headerLine(text);
  let best: string = DELIMITERS[0];
  let bestCount = 0;

  for (const delimiter of DELIMITERS) {
    let count = 0;
    let quoted = false;
    for (let i = 0; i < line.length; i += 1) {
      const char = line[i];
      if (char === '"') {
        quoted = !quoted;
      } else if (!quoted && char === delimiter) {
        count += 1;
      }
    }
    if (count > bestCount) {
      best = delimiter;
      bestCount = count;
    }
  }

  return best;
}

/** The first line, respecting a quoted field that contains a newline. */
function headerLine(text: string): string {
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '"') quoted = !quoted;
    else if (!quoted && (char === '\n' || char === '\r')) return text.slice(0, i);
  }
  return text;
}

/**
 * RFC 4180, with the two tolerances every real file needs: any of CRLF / LF / CR
 * as a record separator, and a trailing newline that does not produce a phantom
 * final row.
 */
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;

  const endField = () => {
    row.push(field.trim());
    field = '';
  };
  const endRow = () => {
    endField();
    rows.push(row);
    row = [];
  };

  while (i < text.length) {
    const char = text[i]!;

    if (quoted) {
      if (char === '"') {
        /* A doubled quote inside a quoted field is one literal quote. */
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i += 1;
        continue;
      }
      field += char;
      i += 1;
      continue;
    }

    if (char === '"' && field === '') {
      quoted = true;
      i += 1;
      continue;
    }

    if (char === delimiter) {
      endField();
      i += 1;
      continue;
    }

    if (char === '\r' || char === '\n') {
      endRow();
      /* CRLF is one separator, not two. */
      i += char === '\r' && text[i + 1] === '\n' ? 2 : 1;
      continue;
    }

    field += char;
    i += 1;
  }

  /* A file that does not end in a newline still has a last row; one that does
     must not gain an empty one. */
  if (field !== '' || row.length > 0) endRow();

  return rows;
}

/**
 * Reads a CSV into the same shape `readSheet()` returns for a workbook.
 *
 * Leading title and blank rows are skipped exactly as the XLSX path skips them:
 * the header is the first row with two or more filled cells, which is what
 * somebody who pasted a heading above their table produces.
 */
export function readCsv(bytes: Uint8Array): CsvReadResult {
  const decoded = decode(bytes);
  if ('issue' in decoded) return { ok: false, issues: [{ column: null, message: decoded.issue }] };

  const delimiter = detectDelimiter(decoded.text);
  const all = parseCsv(decoded.text, delimiter);

  const headerIndex = all.findIndex((row) => row.filter((cell) => cell !== '').length >= 2);
  if (headerIndex === -1) {
    return {
      ok: false,
      issues: [
        {
          column: null,
          message:
            'the file has no header row; the first filled row must name the columns. Download ' +
            'the CSV template to see the expected headers',
        },
      ],
    };
  }

  const rows = all.slice(headerIndex).filter((row) => row.some((cell) => cell !== ''));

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

  return { ok: true, data: { rows, delimiter } };
}

/** The template as a CSV, from the same headers and examples the workbook uses. */
export function buildTemplateCsv(
  headers: readonly string[],
  examples: readonly (readonly (string | number)[])[],
): Uint8Array {
  const quote = (value: string | number) => `"${String(value).replace(/"/gu, '""')}"`;
  const text =
    /*
      The BOM is written on purpose. Excel opens a BOM-less UTF-8 CSV in the
      system code page, so "m/s²" in the numeric example arrives as "m/sÂ²" —
      and `readCsv` strips it again on the way back in, which is what makes the
      round trip through a spreadsheet program lossless.
    */
    '﻿' +
    [headers, ...examples].map((row) => row.map(quote).join(',')).join('\r\n') +
    '\r\n';

  return new TextEncoder().encode(text);
}
