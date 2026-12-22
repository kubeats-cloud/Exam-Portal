/**
 * What the PDF-assisted import can read, written down once.
 *
 * ## Why this is a contract and not a doc comment
 *
 * A tester uploaded a real PDF and got no questions out of it. The parser was
 * not silent — it wrote `unparseable` with a sentence saying so — but the
 * sentence described what was MISSING, and nobody had ever been shown what
 * present looks like: the conventions `lib/services/imports/pdf-structure.ts`
 * recognises lived only in its regular expressions.
 *
 * They are here instead because three things have to agree about them, and two
 * of those three cannot import the other's module:
 *
 *   * the upload screen, a Client Component, renders the rules and the example;
 *   * `lib/services/imports/sample-document.ts`, which is `server-only`, turns
 *     the same lines into a downloadable PDF and text document;
 *   * the unit test parses that document back and asserts it yields the four
 *     questions it advertises.
 *
 * So this file has no imports and no side effects — the same reason every other
 * module in `lib/contracts` has none. A layout not shown here is a layout this
 * importer does not promise to read.
 */

/**
 * The sample paper, as lines.
 *
 * Every convention the structurer looks for appears at least once: a numbered
 * stem, lettered options, an inline answer, an answer-key table at the end, and
 * a marks hint. Questions 2–4 deliberately have NO inline answer, so the key
 * table at the bottom is exercised rather than merely described.
 */
export const SAMPLE_DOCUMENT_LINES: readonly string[] = [
  'SAMPLE QUESTION PAPER',
  'This is what the PDF-assisted import expects. Upload this file to see it work.',
  '',
  '1. What is the capital of India? [4 marks]',
  '(A) Delhi',
  '(B) Mumbai',
  '(C) Kolkata',
  '(D) Chennai',
  'Answer: A',
  '',
  '2. Which gas do plants absorb during photosynthesis?',
  '(A) Oxygen',
  '(B) Carbon dioxide',
  '(C) Nitrogen',
  '(D) Hydrogen',
  '',
  'Q3. Which of these is a prime number?',
  '(A) 9',
  '(B) 15',
  '(C) 17',
  '(D) 21',
  '',
  'Question 4: The SI unit of electric current is which of the following?',
  '(A) volt',
  '(B) ampere',
  '(C) ohm',
  '(D) watt',
  '',
  'Answer Key',
  '2. B',
  '3. C',
  '4. B',
];

/** How many questions the sample contains — the unit test's expectation. */
export const SAMPLE_DOCUMENT_QUESTION_COUNT = 4;

/** The rules the sample demonstrates, for the screen beside the download. */
export const SAMPLE_DOCUMENT_RULES: readonly { rule: string; detail: string }[] = [
  {
    rule: 'Number every question',
    detail:
      '“1.”, “1)”, “Q1.” or “Question 7:” — the number, a separator, then the question text. A line with no number starts nothing, so a paper whose questions are unnumbered reads as prose.',
  },
  {
    rule: 'Put each option on its own line, lettered',
    detail:
      '“(A) Delhi”, “A. Delhi” or “A) Delhi”, running A, B, C … with no gaps. Four options on one line are one option.',
  },
  {
    rule: 'State the answer',
    detail:
      'Either “Answer: A” under the question, or an “Answer Key” heading at the end followed by “1. A” lines. A question whose answer the document never states is flagged and blocks the import until you choose one — it is never guessed.',
  },
  {
    rule: 'Marks are optional',
    detail: '“[4 marks]” or “(2 Marks)” at the end of a stem is read, and removed from the text.',
  },
  {
    rule: 'The pages must be text, not pictures',
    detail:
      'A scan, or a paper photographed on a phone, has no characters in it to read — there is no text recognition in this import. Export the original document to PDF, or use the spreadsheet template.',
  },
];
