import { describe, expect, it } from 'vitest';
import {
  blockingFlagsOf,
  confidenceOf,
  linesFromItems,
  linesFromText,
  structureQuestions,
  type SourceLine,
  type TextItem,
} from '@/lib/services/imports/pdf-structure';

/**
 * The assisted structuring step (docs/BUILD-SPEC.md §8 path 2).
 *
 * Pure, so it can be tested against the layouts real question papers arrive in
 * rather than against one well-behaved sample. The cases that matter most are
 * the ones where the document does NOT say something: the rule this module is
 * built around is **flag, never guess**, and a test suite full of happy paths
 * would not notice it being broken.
 */

/** Lines on one page, as the reader hands them over. */
const page = (...text: string[]): SourceLine[] =>
  text.map((line, index) => ({ text: line, page: 1, y: 800 - index * 18 }));

const structure = (lines: SourceLine[], extra: Partial<Parameters<typeof structureQuestions>[0]> = {}) =>
  structureQuestions({ lines, ...extra });

/**
 * Tight typesetting — the shape a real PDF arrives in.
 *
 * A PDF does not store spaces: a space is a horizontal GAP that
 * `linesFromItems()` reconstructs from a threshold. A paper numbered tightly
 * therefore comes back as "1.What is …", which the original patterns matched
 * not at all — and that is how a tester's real question paper produced zero
 * questions. The space is now optional, but only before a LETTER, so a
 * measurement keeps being prose.
 */
describe('structureQuestions — a space the typesetter did not leave', () => {
  it('reads a question whose number touches its stem', () => {
    const { rows } = structure(
      page('1.What is the capital of India?', '(A)Delhi', '(B)Mumbai', 'Answer: A'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.stem).toBe('What is the capital of India?');
    expect(rows[0]?.options).toEqual(['Delhi', 'Mumbai']);
    expect(rows[0]?.correct).toBe('A');
  });

  it('reads the spaced form identically', () => {
    const tight = structure(page('2.Name a noble gas.', '(A)Neon', '(B)Oxygen'));
    const spaced = structure(page('2. Name a noble gas.', '(A) Neon', '(B) Oxygen'));
    expect(tight.rows[0]?.stem).toBe(spaced.rows[0]?.stem);
    expect(tight.rows[0]?.options).toEqual(spaced.rows[0]?.options);
  });

  /**
   * The refusal the original pattern was written for, kept.
   *
   * "12.5 kg" must not become question 12 with the stem "5 kg" — a wrong
   * question is worse than a missing one, which is the rule this whole module
   * is built around. A decimal point is always followed by a digit; a question
   * stem never is.
   */
  it('does not read a decimal number as a question', () => {
    const { rows } = structure(
      page('1. How much sodium is used?', '(A) 12.5 kg of sodium', '(B) 2.4 kg of sodium'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.options).toEqual(['12.5 kg of sodium', '2.4 kg of sodium']);
  });

  it('does not read a numbered sub-clause in prose as an option', () => {
    const { rows } = structure(page('1. Consider the ratio.', 'B.2.3 of the standard applies.'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.options).toEqual([]);
    expect(rows[0]?.stem).toContain('B.2.3 of the standard applies.');
  });
});

describe('linesFromItems — rebuilding visual lines', () => {
  const item = (str: string, x: number, y: number, width = str.length * 5): TextItem => ({
    str,
    x,
    y,
    width,
    height: 11,
    fontSize: 11,
    hasEOL: false,
  });

  it('joins runs that sit on the same baseline', () => {
    const lines = linesFromItems([[item('What is', 56, 700), item('the answer?', 100, 700)]]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.text).toBe('What is the answer?');
  });

  it('inserts the space a word-per-run producer leaves out', () => {
    // This is the whole reason the extractor's merged text is not used: a PDF
    // that emits one run per word arrives as "Whatistheanswer" without this.
    const lines = linesFromItems([
      [item('What', 56, 700, 20), item('is', 80, 700, 8), item('it', 92, 700, 8)],
    ]);
    expect(lines[0]?.text).toBe('What is it');
  });

  it('does not insert a space where the runs are already touching', () => {
    const lines = linesFromItems([[item('co', 56, 700, 10), item('-operate', 66, 700, 30)]]);
    expect(lines[0]?.text).toBe('co-operate');
  });

  it('separates lines by vertical position, top first', () => {
    const lines = linesFromItems([[item('second', 56, 680), item('first', 56, 700)]]);
    expect(lines.map((line) => line.text)).toEqual(['first', 'second']);
  });

  it('keeps a slightly raised run on its own line', () => {
    // A superscript sits a point or two above the baseline and belongs to it.
    const lines = linesFromItems([[item('x', 56, 700), item('2', 62, 703)]]);
    expect(lines).toHaveLength(1);
  });

  it('orders runs within a line by x, not by the order the PDF emitted them', () => {
    const lines = linesFromItems([[item('world', 100, 700), item('hello', 56, 700, 40)]]);
    expect(lines[0]?.text).toBe('hello world');
  });

  it('numbers pages from 1', () => {
    const lines = linesFromItems([[item('one', 56, 700)], [item('two', 56, 700)]]);
    expect(lines.map((line) => line.page)).toEqual([1, 2]);
  });

  it('drops empty runs rather than emitting blank lines', () => {
    expect(linesFromItems([[item('', 56, 700), item('   ', 60, 700)]])).toEqual([]);
  });
});

describe('linesFromText — the plain Q&A document path', () => {
  it('splits on newlines and collapses whitespace', () => {
    const lines = linesFromText(['1. First\n\n   A)  Yes  \nB) No']);
    expect(lines.map((line) => line.text)).toEqual(['1. First', 'A) Yes', 'B) No']);
  });
});

describe('structureQuestions — the layouts a paper arrives in', () => {
  it('reads numbered questions with lettered options and a key section', () => {
    const { rows, notes } = structure(
      page(
        'PHYSICS I',
        '1. Which planet is closest to the Sun?',
        '(A) Venus',
        '(B) Mercury',
        '(C) Mars',
        '(D) Earth',
        '2. What is the SI unit of force?',
        '(A) Joule',
        '(B) Newton',
        'ANSWER KEY',
        '1. B   2. B',
      ),
    );

    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      ordinal: 1,
      sourceNumber: '1',
      stem: 'Which planet is closest to the Sun?',
      options: ['Venus', 'Mercury', 'Mars', 'Earth'],
      correct: 'B',
      flags: [],
    });
    expect(rows[1]?.correct).toBe('B');
    expect(notes.answerKeySource).toBe('key_section');
  });

  it('reads an inline answer in any of its usual spellings', () => {
    for (const marker of ['Ans: B', 'Answer - B', 'Correct answer: (B)', 'Key: B', 'ANS B']) {
      const { rows } = structure(page('1. Pick one', 'A) no', 'B) yes', marker));
      expect(rows[0]?.correct, marker).toBe('B');
    }
  });

  it('reads the question-number forms a paper uses', () => {
    for (const start of ['1. Stem here', '1) Stem here', 'Q1. Stem here', 'Q 1) Stem here', 'Question 1: Stem here']) {
      const { rows } = structure(page(start, 'A) one', 'B) two', 'Ans: A'));
      expect(rows, start).toHaveLength(1);
      expect(rows[0]?.stem, start).toBe('Stem here');
    }
  });

  it('reads the option forms a paper uses', () => {
    for (const option of ['(A) first', 'A. first', 'A) first', '[A] first', 'a) first']) {
      const { rows } = structure(page('1. Stem', option, 'B) second', 'Ans: A'));
      expect(rows[0]?.options[0], option).toBe('first');
    }
  });

  it('joins a stem that wraps over several lines', () => {
    const { rows } = structure(
      page(
        '1. A long question that runs on',
        'to a second line and then',
        'a third.',
        'A) yes',
        'B) no',
        'Ans: A',
      ),
    );
    expect(rows[0]?.stem).toBe('A long question that runs on to a second line and then a third.');
  });

  it('joins an option that wraps', () => {
    const { rows } = structure(
      page('1. Stem', 'A) a long option that', 'continues here', 'B) short', 'Ans: A'),
    );
    expect(rows[0]?.options[0]).toBe('a long option that continues here');
  });

  it('lifts a marks hint out of the stem', () => {
    const { rows } = structure(page('1. What is 2+2? [4 marks]', 'A) 3', 'B) 4', 'Ans: B'));
    expect(rows[0]?.stem).toBe('What is 2+2?');
    expect(rows[0]?.marks).toBe('4');
  });

  it('ignores page furniture rather than gluing it to a stem', () => {
    const { rows } = structure(
      page('1. Stem', 'Page 2 of 7', 'A) yes', '- 3 -', 'B) no', '[Turn over]', 'Ans: A'),
    );
    expect(rows[0]?.stem).toBe('Stem');
    expect(rows[0]?.options).toEqual(['yes', 'no']);
  });

  it('drops a preamble before the first question instead of inventing one', () => {
    const { rows } = structure(
      page('UNIVERSITY OF SOMEWHERE', 'Answer all questions.', '1. Real question', 'A) a', 'B) b', 'Ans: A'),
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.stem).toBe('Real question');
  });

  it('does not read a bare year or a price as a question number', () => {
    const { rows } = structure(page('2026', 'Total marks 70', 'Rs. 2,000'));
    expect(rows).toEqual([]);
  });
});

describe('flag, never guess', () => {
  it('leaves `correct` EMPTY when the document never says the answer', () => {
    const { rows } = structure(page('1. Which is it?', 'A) one', 'B) two', 'C) three', 'D) four'));

    expect(rows[0]?.correct).toBe('');
    expect(rows[0]?.flags).toContain('needs_answer_key');
    expect(blockingFlagsOf(rows[0]!)).toContain('needs_answer_key');
  });

  it('refuses to pick a side when the inline answer and the key table disagree', () => {
    // The single most important case in this file: the paper contradicts itself,
    // and resolving that silently would put a wrong key in a bank nobody checked.
    const { rows } = structure(
      page('1. Which is it?', 'A) one', 'B) two', 'Ans: A', 'ANSWER KEY', '1. B'),
    );

    expect(rows[0]?.correct).toBe('');
    expect(rows[0]?.flags).toContain('ambiguous_answer_key');
  });

  it('accepts them when they agree, and says so', () => {
    const { rows, notes } = structure(
      page('1. Which is it?', 'A) one', 'B) two', 'Ans: B', 'ANSWER KEY', '1. B'),
    );
    expect(rows[0]?.correct).toBe('B');
    expect(rows[0]?.flags).not.toContain('ambiguous_answer_key');
    expect(notes.answerKeySource).toBe('mixed');
  });

  it('clears an answer that names an option the paper does not list', () => {
    const { rows } = structure(page('1. Which is it?', 'A) one', 'B) two', 'Ans: D'));
    expect(rows[0]?.correct).toBe('');
    expect(rows[0]?.flags).toContain('answer_not_in_options');
    expect(rows[0]?.flags).toContain('needs_answer_key');
  });

  it('flags a question with too few options', () => {
    const { rows } = structure(page('1. An essay prompt, really', 'Ans: A'));
    expect(rows[0]?.flags).toContain('needs_options');
    expect(blockingFlagsOf(rows[0]!)).toContain('needs_options');
  });

  it('flags a gap in the option letters', () => {
    const { rows } = structure(page('1. Stem', 'A) one', 'B) two', 'D) four', 'Ans: A'));
    expect(rows[0]?.flags).toContain('option_gap');
  });

  it('flags a stem that is suspiciously short', () => {
    const { rows } = structure(page('1. Why?', 'A) one', 'B) two', 'Ans: A'));
    expect(rows[0]?.flags).toContain('short_stem');
  });

  it('flags more than one answer for a single-answer shape', () => {
    const { rows } = structure(page('1. Which two apply here?', 'A) one', 'B) two', 'Ans: A, B'));
    expect(rows[0]?.correct).toBe('A,B');
    expect(rows[0]?.flags).toContain('multiple_answers');
    // The TYPE is not changed to mcq_multi: a marking scheme is the examiner's
    // decision, not something to infer from a layout.
    expect(rows[0]?.type).toBe('mcq_single');
  });

  it('flags a page with a figure, for manual attachment', () => {
    const { rows, notes } = structure(
      page('1. What does the diagram show?', 'A) one', 'B) two', 'Ans: A'),
      { pagesWithImages: [1] },
    );
    expect(rows[0]?.flags).toContain('image_on_page');
    expect(notes.pagesWithImages).toEqual([1]);
  });

  it('never flags an image as a parsing problem', () => {
    // A figure says nothing about how well the TEXT came out, so it must not
    // push an otherwise clean question down the reviewer's list.
    const clean = confidenceOf([], 'A long enough stem to be believable', 4);
    const withImage = confidenceOf(['image_on_page'], 'A long enough stem to be believable', 4);
    expect(withImage).toBe(clean);
  });
});

describe('confidence is advisory', () => {
  it('is 100 for a textbook question', () => {
    const { rows } = structure(
      page('1. Which planet is closest to the Sun?', 'A) Venus', 'B) Mercury', 'C) Mars', 'D) Earth', 'Ans: B'),
    );
    expect(rows[0]?.confidence).toBe(100);
  });

  it('falls as flags accumulate, and never below 0', () => {
    expect(confidenceOf(['needs_answer_key'], 'A reasonable stem here', 4)).toBeLessThan(100);
    expect(
      confidenceOf(
        ['needs_answer_key', 'needs_options', 'ambiguous_answer_key', 'option_gap', 'short_stem'],
        '',
        0,
      ),
    ).toBe(0);
  });

  it('is never the thing that decides anything', () => {
    // A row at 100 is still unreviewed, and a row at 0 is still editable. The
    // only gate is the BLOCKING flags, which are about missing facts rather
    // than about a score.
    const { rows } = structure(
      page('1. Which planet is closest to the Sun?', 'A) Venus', 'B) Mercury', 'C) Mars', 'D) Earth', 'Ans: B'),
    );
    expect(rows[0]?.confidence).toBe(100);
    expect(rows[0]?.reviewed).toBe(false);
    expect(blockingFlagsOf(rows[0]!)).toEqual([]);
  });
});

describe('what it refuses to do', () => {
  it('returns nothing at all for prose', () => {
    const { rows } = structure(
      page(
        'Minutes of the examination committee',
        'The committee met on Tuesday to review the moderation policy.',
        'It was agreed that a ten per cent sample would be reviewed.',
      ),
    );
    expect(rows).toEqual([]);
  });

  it('returns nothing for an empty document', () => {
    expect(structure([]).rows).toEqual([]);
  });

  it('does not treat "Answer the following questions" as an answer', () => {
    const { rows } = structure(
      page('1. A real question with a reasonable length', 'A) one', 'B) two', 'Answer the following in the space provided'),
    );
    // The instruction became part of the question rather than an answer of 'T'.
    expect(rows[0]?.correct).toBe('');
    expect(rows[0]?.flags).toContain('needs_answer_key');
  });

  it('caps the number of questions it will produce', () => {
    const many: SourceLine[] = [];
    for (let n = 1; n <= 600; n += 1) {
      many.push(
        { text: `${n}. Question number ${n} goes here`, page: 1, y: -n * 4 },
        { text: 'A) one', page: 1, y: -n * 4 - 1 },
        { text: 'B) two', page: 1, y: -n * 4 - 2 },
        { text: 'Ans: A', page: 1, y: -n * 4 - 3 },
      );
    }
    expect(structure(many).rows.length).toBe(500);
  });
});
