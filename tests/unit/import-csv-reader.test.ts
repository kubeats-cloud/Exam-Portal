import { describe, expect, it } from 'vitest';
import { detectDelimiter, parseCsv, readCsv } from '@/lib/services/imports/csv-reader';
import { detectFormat, readTabular } from '@/lib/services/imports/tabular';
import { guardWorkbook } from '@/lib/services/imports/workbook-guard';
import { importTemplateBytes, importTemplateCsvBytes, TEMPLATE_HEADERS } from '@/lib/services/imports';
import { sheetToBytes, SAMPLE_HEADERS, SAMPLE_ROWS } from '@/tests/fixtures/workbooks';
import { csvFromRows, macroWorkbook, zipBombWorkbook } from '@/tests/fixtures/spreadsheets';

const bytes = (text: string) => new TextEncoder().encode(text);

describe('CSV parsing', () => {
  it('reads quoted fields, doubled quotes and embedded commas', () => {
    const rows = parseCsv('a,"b,c","he said ""hi""",d', ',');
    expect(rows).toEqual([['a', 'b,c', 'he said "hi"', 'd']]);
  });

  it('reads a newline inside a quoted field as part of the field', () => {
    const rows = parseCsv('stem,marks\r\n"line one\nline two",4\r\n', ',');
    expect(rows).toEqual([
      ['stem', 'marks'],
      ['line one\nline two', '4'],
    ]);
  });

  it.each([
    ['CRLF', 'a,b\r\nc,d\r\n'],
    ['LF', 'a,b\nc,d\n'],
    ['CR', 'a,b\rc,d\r'],
    ['no trailing newline', 'a,b\nc,d'],
  ])('treats %s as a record separator without inventing a final row', (_label, text) => {
    expect(parseCsv(text, ',')).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('detects the delimiter from the header line, ignoring quoted headers', () => {
    expect(detectDelimiter('type;stem;correct\nmcq_single;Is it?;A')).toBe(';');
    expect(detectDelimiter('type\tstem\tcorrect')).toBe('\t');
    /* A quoted heading containing commas must not outvote the real separator. */
    expect(detectDelimiter('"Marks, total";stem;correct')).toBe(';');
  });

  it('does not let a comma-rich data row outvote a semicolon header', () => {
    const text = 'type;stem;correct\nmcq_single;"Delhi, Mumbai, Kolkata, Chennai — which?";A';
    const out = readCsv(bytes(text));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.delimiter).toBe(';');
    expect(out.data.rows[1]).toEqual([
      'mcq_single',
      'Delhi, Mumbai, Kolkata, Chennai — which?',
      'A',
    ]);
  });

  it('strips the BOM Excel writes, so the first header still matches', () => {
    const out = readCsv(bytes('﻿type,stem,correct\nmcq_single,Is it?,A\n'));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.rows[0]?.[0], 'a BOM left in place breaks the `type` column').toBe('type');
  });

  it('skips a pasted title row and finds the real header', () => {
    const out = readCsv(bytes('Semester V question paper\n\ntype,stem,correct\nmcq_single,Q,A\n'));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.rows[0]).toEqual(['type', 'stem', 'correct']);
    expect(out.data.rows).toHaveLength(2);
  });

  it('refuses bytes that are not UTF-8 text with one sentence, not a hundred', () => {
    /* A UTF-16 file, which is what "Unicode text" means in some Save As menus. */
    const utf16 = new Uint8Array([0xff, 0xfe, 0x74, 0x00, 0x79, 0x00, 0x70, 0x00, 0x65, 0x00]);
    const out = readCsv(utf16);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues).toHaveLength(1);
    expect(out.issues[0]?.message).toMatch(/not valid UTF-8/iu);
  });

  it('refuses a file with no header row', () => {
    const out = readCsv(bytes('\n\n\n'));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/no header row/iu);
  });

  it('refuses more rows than one import may carry', () => {
    const rows = ['type,stem,correct', ...Array.from({ length: 2001 }, () => 'mcq_single,Q,A')];
    const out = readCsv(bytes(rows.join('\n')));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/exceeds the 2000-row limit/iu);
  });
});

/**
 * Which reader a file gets, and why it is decided from the bytes.
 *
 * `file.name` is whatever the browser sent. Pass 7's rule about mime types,
 * applied to a spreadsheet: decide from the content.
 */
describe('format detection', () => {
  it('reads a zip as a workbook however it is named', () => {
    expect(detectFormat(sheetToBytes([['type', 'stem']]), 'paper.csv')).toBe('xlsx');
    expect(detectFormat(sheetToBytes([['type', 'stem']]), 'paper.xlsx')).toBe('xlsx');
  });

  it('reads text as a CSV however it is named', () => {
    expect(detectFormat(bytes('type,stem\n'), 'paper.csv')).toBe('csv');
  });

  it('tells the author when a .csv is really a workbook, rather than failing to decode it', () => {
    const out = readTabular(sheetToBytes([['type', 'stem']]), 'paper.csv');
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/named \.csv but its contents are a spreadsheet/iu);
  });

  it('refuses a sheet name on a CSV rather than silently ignoring it', () => {
    const out = readTabular(bytes('type,stem,correct\nmcq_single,Q,A\n'), 'paper.csv', 'Questions');
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/only one sheet/iu);
  });

  it('names a CSV by its separator where a workbook names its sheet', () => {
    const out = readTabular(bytes('type;stem;correct\nmcq_single;Q;A\n'), 'paper.csv');
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.sheetName).toBe('CSV (semicolon-separated)');
    expect(out.data.format).toBe('csv');
  });
});

/**
 * The container, before the library.
 *
 * An .xlsx is a zip from a stranger, and Pass 13 established the rule for that:
 * decide from the central directory before inflating. These are the three
 * refusals, each proved against a fixture built independently of the guard.
 */
describe('workbook container guard', () => {
  it('accepts an ordinary workbook', () => {
    expect(guardWorkbook(sheetToBytes([SAMPLE_HEADERS, ...SAMPLE_ROWS])).ok).toBe(true);
  });

  it('refuses a macro-bearing workbook by its ENTRY, not by its extension', () => {
    const out = guardWorkbook(macroWorkbook());
    expect(out.ok, 'xl/vbaProject.bin must be refused even inside a file named .xlsx').toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/contains macros/iu);
  });

  it('refuses a zip bomb from its DECLARED sizes', () => {
    const out = guardWorkbook(zipBombWorkbook());
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/refused|could not be read/iu);
  });

  it('names a password-protected or legacy workbook as what it is', () => {
    /* An encrypted .xlsx is an OLE2 compound document, not a zip. */
    const ole2 = new Uint8Array(512);
    ole2.set([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
    const out = guardWorkbook(ole2);
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/password-protected or legacy/iu);
  });

  it('refuses a file that is not an archive at all', () => {
    const out = guardWorkbook(bytes('type,stem,correct\n'));
    expect(out.ok).toBe(false);
    if (out.ok) return;
    expect(out.issues[0]?.message).toMatch(/not an \.xlsx workbook/iu);
  });
});

/**
 * One template definition, two files.
 *
 * The claim is "identical column meaning", and the cheapest way for it to stop
 * being true is a second list of headers. There is none — both are generated
 * from `TEMPLATE_HEADERS` — and this reads the CSV back through the real reader
 * to prove the round trip.
 */
describe('the template in both formats', () => {
  it('offers the same columns, in the same order', () => {
    const out = readCsv(importTemplateCsvBytes());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.data.rows[0]).toEqual([...TEMPLATE_HEADERS]);
  });

  it('carries the same example rows as the workbook', () => {
    const csv = readCsv(importTemplateCsvBytes());
    const xlsx = readTabular(importTemplateBytes(), 'template.xlsx');
    expect(csv.ok && xlsx.ok).toBe(true);
    if (!csv.ok || !xlsx.ok) return;

    expect(csv.data.rows).toHaveLength(xlsx.data.rows.length);
    /* Compared as TEXT: a workbook's `4` and a CSV's `"4"` must be the same cell
       once they reach the mapper, which is the whole equivalence claim. */
    expect(csv.data.rows.map((row) => row.join(''))).toEqual(
      xlsx.data.rows.map((row) => row.map((cell) => String(cell ?? '').trim()).join('')),
    );
  });

  it('writes a BOM so Excel opens it as UTF-8', () => {
    /* Without it "m/s²" in the numeric example arrives as "m/sÂ²". */
    expect(importTemplateCsvBytes().slice(0, 3)).toEqual(new Uint8Array([0xef, 0xbb, 0xbf]));
  });
});

/**
 * The same grid from both formats.
 *
 * Asserted at the READER boundary here and again, end to end against the
 * database, in `tests/integration/import-csv.test.ts`. This is the cheap half
 * and it runs in milliseconds.
 */
describe('a CSV and the equivalent workbook produce the same grid', () => {
  it('matches cell for cell across every sample row', () => {
    const rows = [SAMPLE_HEADERS, ...SAMPLE_ROWS];
    const fromCsv = readTabular(csvFromRows(rows), 'sample.csv');
    const fromXlsx = readTabular(sheetToBytes(rows), 'sample.xlsx');

    expect(fromCsv.ok && fromXlsx.ok).toBe(true);
    if (!fromCsv.ok || !fromXlsx.ok) return;

    const normalise = (grid: readonly (readonly unknown[])[]) =>
      grid.map((row) =>
        [...SAMPLE_HEADERS.keys()].map((index) => String(row[index] ?? '').trim()),
      );

    expect(normalise(fromCsv.data.rows)).toEqual(normalise(fromXlsx.data.rows));
  });
});
