import { describe, expect, it } from 'vitest';
import {
  SAMPLE_DOCUMENT_LINES,
  SAMPLE_DOCUMENT_QUESTION_COUNT,
  SAMPLE_DOCUMENT_RULES,
} from '@/lib/contracts';
import { sampleDocumentPdf, sampleDocumentText } from '@/lib/services/imports/sample-document';
import { readDocument } from '@/lib/services/imports/pdf-text';
import { structureQuestions } from '@/lib/services/imports/pdf-structure';

/**
 * The PDF-assisted import's worked example, checked against the parser it
 * describes.
 *
 * ## Why this test exists at all
 *
 * A sample that drifts from the parser is worse than no sample: somebody
 * compares their own paper against a layout we no longer read and concludes
 * their file is wrong. The whole value of the download is that it is TRUE, and
 * the only way it stays true is for the suite to upload it, parse it, and
 * assert the four questions come back with their answer keys — through
 * `readDocument()`, the same function the worker calls, not through a shortcut.
 *
 * It also covers both halves of the claim on the screen: the PDF and the text
 * document are the same content and import identically, which is what makes
 * "either file imports as it stands" something a reader can rely on.
 */

/** Runs a document through the real read → structure pipeline. */
async function importSample(name: string, bytes: Uint8Array) {
  const read = await readDocument({ name, bytes });
  if (!read.ok) throw new Error(`sample did not read: ${read.issues.map((i) => i.message).join('; ')}`);

  const structured = structureQuestions({
    lines: read.read.lines,
    pagesWithImages: read.read.pagesWithImages,
    pageCount: read.read.pageCount,
    textLength: read.read.textLength,
    looksScanned: read.read.looksScanned,
  });

  return { read: read.read, ...structured };
}

describe('the sample question paper', () => {
  it('is a real PDF', () => {
    const bytes = sampleDocumentPdf();
    expect(new TextDecoder().decode(bytes.slice(0, 5))).toBe('%PDF-');
    expect(new TextDecoder().decode(bytes.slice(-7))).toContain('%%EOF');
  });

  it('parses into the questions it advertises, as a PDF', async () => {
    const { rows, notes } = await importSample('sample.pdf', sampleDocumentPdf());

    expect(rows).toHaveLength(SAMPLE_DOCUMENT_QUESTION_COUNT);
    expect(notes.looksScanned).toBe(false);
  });

  it('parses into the same questions as a plain text document', async () => {
    const text = new TextEncoder().encode(sampleDocumentText());
    const fromText = await importSample('sample.txt', text);
    const fromPdf = await importSample('sample.pdf', sampleDocumentPdf());

    const shape = (rows: Awaited<ReturnType<typeof importSample>>['rows']) =>
      rows.map((row) => ({ stem: row.stem, options: row.options, correct: row.correct }));

    expect(shape(fromText.rows)).toEqual(shape(fromPdf.rows));
  });

  /**
   * The point of the sample is that it DEMONSTRATES an answer key — both ways
   * the parser can find one. Question 1 states its answer inline; 2, 3 and 4
   * get theirs from the table at the end. A sample whose questions all came
   * back flagged `needs_answer_key` would be teaching the wrong lesson.
   */
  it('exercises both answer-key routes and leaves nothing blocking', async () => {
    const { rows, notes } = await importSample('sample.txt', new TextEncoder().encode(sampleDocumentText()));

    expect(notes.answerKeySource).toBe('mixed');
    expect(rows.map((row) => row.correct)).toEqual(['A', 'B', 'C', 'B']);

    const blocking = rows.flatMap((row) =>
      row.flags.filter((flag) => flag === 'needs_answer_key' || flag === 'needs_options'),
    );
    expect(blocking).toEqual([]);
  });

  it('reads the marks hint off the first question and out of its stem', async () => {
    const { rows } = await importSample('sample.txt', new TextEncoder().encode(sampleDocumentText()));

    expect(rows[0]?.marks).toBe('4');
    expect(rows[0]?.stem).toBe('What is the capital of India?');
  });

  /**
   * The rules on the screen and the lines in the sample are two descriptions of
   * one thing, so a rule nobody demonstrates is a rule nobody can check.
   */
  it('demonstrates every rule the screen states', () => {
    const body = SAMPLE_DOCUMENT_LINES.join('\n');

    expect(SAMPLE_DOCUMENT_RULES.length).toBeGreaterThanOrEqual(5);
    expect(body).toMatch(/^1\. /mu); //            numbered stem
    expect(body).toMatch(/^Q3\. /mu); //           the "Q" form
    expect(body).toMatch(/^Question 4: /mu); //    the long form
    expect(body).toMatch(/^\(A\) /mu); //          lettered options
    expect(body).toMatch(/^Answer: A$/mu); //      an inline answer
    expect(body).toMatch(/^Answer Key$/mu); //     the table at the end
    expect(body).toMatch(/\[4 marks\]/u); //       a marks hint
  });
});
