import { describe, expect, it } from 'vitest';
import { readDocument, sniffPdf, validateDocumentUpload } from '@/lib/services/imports/pdf-text';
import { structureQuestions } from '@/lib/services/imports/pdf-structure';
import {
  buildPdf,
  inlineKeyPdfQuestionPaper,
  notAPdf,
  prosePdf,
  samplePdfQuestionPaper,
  scannedPdf,
  truncatedPdf,
} from '@/tests/fixtures/pdfs';

/**
 * The real PDF reader, against real PDFs.
 *
 * `pdf-structure.test.ts` tests the structuring in isolation, on lines. This one
 * runs the actual library over actual bytes, because the awkward part of PDF
 * extraction is what the text looks like when it comes back out — leading
 * whitespace gone, a line split into runs, a page break in the middle of a
 * question — and no amount of testing against hand-written lines proves that.
 *
 * The fixtures are built by `tests/fixtures/pdfs.ts`, which writes PDF 1.4 by
 * hand so that test data does not drag in a PDF writer the product has no use
 * for — the same decision `tests/fixtures/workbooks.ts` makes for XLSX.
 */

describe('sniffing and upload validation', () => {
  it('recognises a PDF by its magic number, not by its name', () => {
    expect(sniffPdf(samplePdfQuestionPaper())).toBe(true);
    expect(sniffPdf(notAPdf())).toBe(false);
    expect(sniffPdf(new Uint8Array([0x25, 0x50]))).toBe(false);
  });

  it('rejects a renamed text file that claims to be a PDF', () => {
    // The browser's content type is a claim; the first five bytes are evidence.
    const issues = validateDocumentUpload({ name: 'paper.pdf', bytes: notAPdf() });
    expect(issues).toHaveLength(1);
    expect(issues[0]?.message).toMatch(/does not begin with %PDF/);
  });

  it('accepts a plain .txt Q&A document', () => {
    expect(validateDocumentUpload({ name: 'paper.txt', bytes: notAPdf() })).toEqual([]);
  });

  it('rejects an empty upload and an oversized one', () => {
    expect(validateDocumentUpload({ name: 'a.pdf', bytes: new Uint8Array(0) })[0]?.message).toMatch(
      /empty/,
    );

    const huge = new Uint8Array(11 * 1024 * 1024);
    huge.set(samplePdfQuestionPaper().slice(0, 100));
    expect(validateDocumentUpload({ name: 'a.pdf', bytes: huge })[0]?.message).toMatch(/limit/);
  });

  it('rejects a file that is neither named nor shaped like a document we read', () => {
    const issues = validateDocumentUpload({ name: 'bank.xlsx', bytes: notAPdf() });
    // Pass 13 widened this uploader to QTI packages, so the sentence now lists
    // .zip and .xml too — and a spreadsheet is still refused here by name,
    // because it has its own importer with its own row-by-row preview.
    expect(issues[0]?.message).toMatch(/not a \.pdf, \.txt, \.zip \(QTI package\) or \.xml file/);
  });
});

describe('reading a real question paper', () => {
  it('extracts every line, in reading order, across pages', async () => {
    const outcome = await readDocument({ name: 'paper.pdf', bytes: samplePdfQuestionPaper() });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.read.pageCount).toBe(2);
    const text = outcome.read.lines.map((line) => line.text);

    expect(text).toContain('1. Which planet is closest to the Sun?');
    expect(text).toContain('(B) Mercury');
    // Page 2 is read too, and its lines are attributed to it.
    expect(text).toContain('ANSWER KEY');
    expect(outcome.read.lines.find((line) => line.text === 'ANSWER KEY')?.page).toBe(2);
  }, 30_000);

  it('structures it into the questions a reviewer would expect', async () => {
    const outcome = await readDocument({ name: 'paper.pdf', bytes: samplePdfQuestionPaper() });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const { rows, notes } = structureQuestions({
      lines: outcome.read.lines,
      pagesWithImages: outcome.read.pagesWithImages,
      pageCount: outcome.read.pageCount,
    });

    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({
      ordinal: 1,
      sourceNumber: '1',
      sourcePage: 1,
      stem: 'Which planet is closest to the Sun?',
      options: ['Venus', 'Mercury', 'Mars', 'Earth'],
      correct: 'B',
      flags: [],
    });

    // Question 4 is on page 2, and its answer comes from the key table there.
    expect(rows[3]).toMatchObject({ sourcePage: 2, correct: 'C' });
    expect(notes.answerKeySource).toBe('key_section');
    expect(rows.every((row) => row.flags.length === 0)).toBe(true);
  }, 30_000);

  it('reads the inline-answer layout, and flags the question that has none', async () => {
    const outcome = await readDocument({ name: 'quiz.pdf', bytes: inlineKeyPdfQuestionPaper() });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const { rows, notes } = structureQuestions({ lines: outcome.read.lines });

    expect(rows).toHaveLength(3);
    expect(rows[0]?.correct).toBe('B');
    expect(rows[1]?.correct).toBe('B');
    // The third question's answer is simply not printed anywhere.
    expect(rows[2]?.correct).toBe('');
    expect(rows[2]?.flags).toContain('needs_answer_key');
    // …and its marks hint was lifted out of the stem.
    expect(rows[2]?.marks).toBe('2');
    expect(rows[2]?.stem).toBe('Which acid is found in vinegar?');
    expect(notes.answerKeySource).toBe('inline');
  }, 30_000);

  it('reads a plain .txt Q&A document the same way', async () => {
    const text = new TextEncoder().encode(
      ['1. What is 2 + 2?', 'A) 3', 'B) 4', 'C) 5', 'D) 6', 'Ans: B'].join('\n'),
    );

    const outcome = await readDocument({ name: 'quiz.txt', bytes: text });
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const { rows } = structureQuestions({ lines: outcome.read.lines });
    expect(rows[0]).toMatchObject({ stem: 'What is 2 + 2?', correct: 'B' });
  });
});

describe('the documents that cannot be imported', () => {
  it('a scan is UNPARSEABLE, and says why', async () => {
    const outcome = await readDocument({ name: 'scan.pdf', bytes: scannedPdf() });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    // Unparseable, not failed: this is the reviewer's cue to type them in, not
    // a bug report.
    expect(outcome.kind).toBe('unparseable');
    expect(outcome.issues[0]?.message).toMatch(/no text layer/i);
    // …and names the way out rather than stopping at the diagnosis.
    expect(outcome.issues[0]?.message).toMatch(/by hand|XLSX|original document/i);
  }, 30_000);

  it('a renamed text file is refused before the parser sees it', async () => {
    const outcome = await readDocument({ name: 'paper.pdf', bytes: notAPdf() });
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe('unparseable');
  });

  it('a truncated PDF is unparseable rather than a crash', async () => {
    const outcome = await readDocument({ name: 'half.pdf', bytes: truncatedPdf() });

    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.kind).toBe('unparseable');
    expect(outcome.issues[0]?.message).toMatch(/damaged|truncated|not a PDF/i);
  }, 30_000);

  it('prose reads fine but structures to nothing — the worker turns that into "enter manually"', async () => {
    const outcome = await readDocument({ name: 'minutes.pdf', bytes: prosePdf() });

    // The READ succeeded: there is text. It is the STRUCTURING that finds no
    // questions, and that distinction is what lets the reviewer be told the
    // difference between "we could not open this" and "this is not a paper".
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const { rows } = structureQuestions({ lines: outcome.read.lines });
    expect(rows).toEqual([]);
  }, 30_000);

  it('an empty PDF with pages but no text is unparseable', async () => {
    const outcome = await readDocument({ name: 'blank.pdf', bytes: buildPdf([{ lines: [] }]) });
    expect(outcome.ok).toBe(false);
  }, 30_000);
});
