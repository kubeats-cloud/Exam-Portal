import {
  BLOCKING_DRAFT_FLAGS,
  MAX_DRAFT_ROWS,
  type DraftFlag,
  type DraftQuestionRow,
  type ImportDraftNotes,
} from '@/lib/contracts';

/**
 * Assisted structuring: lines of text in, draft questions out
 * (docs/BUILD-SPEC.md §8 path 2).
 *
 * PURE. No I/O, no database, no PDF library — it is handed lines and returns
 * drafts, which is what lets the whole of it be unit-tested against the awkward
 * layouts a real question paper arrives in rather than against one happy sample.
 * The PDF reading itself lives in ./pdf-text.ts, which is the only part that
 * needs a worker.
 *
 * ## The rule this module exists to obey
 *
 * **Flag, never guess.** Where the document does not say something, the draft
 * says so too: a question with no printed answer comes back with an empty
 * `correct` and `needs_answer_key`, not with "A" because A is a common answer.
 * The reviewer is the one who decides, and a plausible-looking wrong key that
 * nobody questioned is a worse outcome than an obvious gap.
 *
 * Nothing here is clever. A question paper is a document written for a human
 * reader with a strong set of conventions — a number, a stem, lettered options,
 * sometimes an answer — and the honest approach is to recognise those
 * conventions and admit it when they are not there.
 */

/* ---------------------------------------------------------------------------
 * Line reconstruction
 * ------------------------------------------------------------------------- */

/** One text run from the PDF, in the shape `unpdf` hands them over. */
export interface TextItem {
  str: string;
  x: number;
  y: number;
  width: number;
  height: number;
  fontSize: number;
  hasEOL: boolean;
}

export interface SourceLine {
  text: string;
  /** 1-based page this line was on. */
  page: number;
  /** PDF user-space y, descending down the page. Kept for ordering only. */
  y: number;
}

/**
 * Rebuilds visual LINES from positioned text runs.
 *
 * Why not just use the extractor's own merged text: a real PDF splits one
 * printed line into many runs — per font change, per kerning pair, sometimes
 * per word — and whether it marks the end of a line (`hasEOL`) depends on the
 * producer. Grouping by vertical position is what the eye does, and it is the
 * only grouping that survives a document written by InDesign, LaTeX and Word
 * alike.
 *
 * A space is inserted between two runs when the horizontal gap between them is
 * wide enough to be one. Without that, "What is the SI unit" arrives as
 * "WhatistheSIunit" from any producer that emits a run per word.
 */
export function linesFromItems(pages: readonly (readonly TextItem[])[]): SourceLine[] {
  const lines: SourceLine[] = [];

  pages.forEach((items, pageIndex) => {
    const page = pageIndex + 1;
    const usable = items.filter((item) => item.str.length > 0);
    if (usable.length === 0) return;

    // Rows are grouped by y. The tolerance is a fraction of the text size, so a
    // superscript or a slightly raised run joins its line rather than becoming
    // one of its own.
    const sorted = [...usable].sort((a, b) => b.y - a.y || a.x - b.x);
    const rows: TextItem[][] = [];

    for (const item of sorted) {
      const tolerance = Math.max(1.5, (item.fontSize || item.height || 10) * 0.45);
      const current = rows[rows.length - 1];
      const reference = current?.[0];
      if (current && reference && Math.abs(reference.y - item.y) <= tolerance) {
        current.push(item);
      } else {
        rows.push([item]);
      }
    }

    for (const row of rows) {
      const ordered = [...row].sort((a, b) => a.x - b.x);
      let text = '';
      let cursor: number | null = null;

      for (const item of ordered) {
        if (cursor !== null) {
          const gap = item.x - cursor;
          const threshold = Math.max(1, (item.fontSize || item.height || 10) * 0.2);
          const needsSpace =
            gap > threshold && !/\s$/.test(text) && !/^\s/.test(item.str);
          if (needsSpace) text += ' ';
        }
        text += item.str;
        cursor = item.x + item.width;
      }

      const trimmed = text.replace(/\s+/g, ' ').trim();
      if (trimmed.length > 0) lines.push({ text: trimmed, page, y: ordered[0]?.y ?? 0 });
    }
  });

  return lines;
}

/** Splits already-joined page text into lines — the plain-text document path. */
export function linesFromText(pages: readonly string[]): SourceLine[] {
  const lines: SourceLine[] = [];
  pages.forEach((pageText, pageIndex) => {
    pageText.split(/\r?\n/).forEach((raw, lineIndex) => {
      const text = raw.replace(/\s+/g, ' ').trim();
      if (text.length > 0) {
        lines.push({ text, page: pageIndex + 1, y: -lineIndex });
      }
    });
  });
  return lines;
}

/* ---------------------------------------------------------------------------
 * The patterns a question paper is written with
 * ------------------------------------------------------------------------- */

/**
 * `1.` · `1)` · `Q1.` · `Q 1)` · `Question 7:` · `1.What is …`
 *
 * The number must be followed by a separator AND text, so a bare "2024" in a
 * header is not read as question 2024, and a price list is not read as a paper.
 *
 * ## Why the space after the separator is optional, conditionally
 *
 * The first draft required one, and a tester's real question paper produced
 * ZERO questions because of it. A PDF does not store spaces — a space is a
 * horizontal GAP, reconstructed by `linesFromItems()` from a threshold — so a
 * paper typeset with tight numbering comes back as `1.What is the capital of
 * India?` and matched nothing at all.
 *
 * It is optional only when the character after the separator is a LETTER. That
 * keeps the refusal this pattern was written for: `12.5 kg of sodium` would
 * otherwise become question 12 with the stem "5 kg of sodium", which is a wrong
 * question rather than a missing one — and the whole module exists to prefer
 * the second. A decimal point is always followed by a digit; a question stem
 * never is.
 */
const QUESTION_START =
  /^(?:q(?:ues(?:tion)?)?\s*\.?\s*)?(\d{1,3})\s*[.):\]\-–—](?:\s+(\S.*)|([A-Za-z].*))$/i;

/**
 * `(A) text` · `A. text` · `A) text` · `[a] text` · `(A)text`
 *
 * The same conditional space, for the same reason and with the same guard: an
 * option body must start with a letter, a digit or an opening bracket for the
 * space to be omitted, so `A.5` (an option whose text is a number) still needs
 * its space and a stray `B.2.3` in prose is not an option.
 */
const OPTION_LINE = /^[([]?\s*([A-Ha-h])\s*[.)\]:\-–—](?:\s+(\S.*)|([A-Za-z(\[].*))$/;

/**
 * `Ans: B` · `Answer - C` · `Correct answer: (D)` · `Key: B`
 *
 * Bounded to a short tail so a sentence beginning "Answer the following
 * questions in the space provided" is not read as an answer of 'T'.
 */
const INLINE_ANSWER =
  /^(?:ans(?:wer)?|correct\s*(?:ans(?:wer)?|option)?|key|soln?|solution)\s*[.:\-–—]?\s*[([]?\s*([A-Ha-h](?:\s*[,;/&]\s*[A-Ha-h])*)\s*[)\]]?\s*\.?$/i;

/** The heading that introduces a table of answers at the end of a paper. */
const ANSWER_KEY_HEADING =
  /^(?:answer\s*key|answers?|key\s*to\s*answers?|solutions?)\s*[:.\-–—]?\s*$/i;

/** `12. B`, `12) B`, `12 - B`, `12 B` — one entry of an answer-key table. */
const KEY_ENTRY = /(\d{1,3})\s*[.):\-–—]?\s*([A-Ha-h])(?![A-Za-z0-9])/g;

/** `[4 marks]` · `(2 Marks)` · `– 4 marks`. */
const MARKS_HINT = /[[(\-–—]\s*(\d{1,3}(?:\.\d{1,2})?)\s*marks?\s*[\])]?/i;

/** Page furniture that should never become part of a stem. */
const NOISE_LINE =
  /^(?:page\s*\d+(?:\s*of\s*\d+)?|\d{1,3}\s*\|\s*page|p\.\s*\d+|-\s*\d+\s*-|continued\.{0,3}|\[?turn\s*over\]?)$/i;

/* ---------------------------------------------------------------------------
 * Structuring
 * ------------------------------------------------------------------------- */

interface WorkingQuestion {
  sourceNumber: string;
  sourcePage: number;
  stemLines: string[];
  options: Array<{ letter: string; lines: string[] }>;
  /** Letters found after this question, in the order they were found. */
  inlineAnswers: string[];
  /** The longest single line seen, to spot two printed lines run together. */
  longestLine: number;
}

export interface StructureInput {
  lines: readonly SourceLine[];
  /** Pages the document reader found a figure on. */
  pagesWithImages?: readonly number[];
  pageCount?: number;
  textLength?: number;
  looksScanned?: boolean;
}

export interface StructureResult {
  rows: DraftQuestionRow[];
  notes: ImportDraftNotes;
}

/**
 * Turns lines into draft questions.
 *
 * A single forward pass with three states — reading a stem, reading an option,
 * reading the answer-key table — because that is how the document is laid out.
 * Anything it cannot place is dropped rather than appended somewhere plausible:
 * a stray header glued onto question 4's stem is harder for a reviewer to spot
 * than a missing line.
 */
export function structureQuestions(input: StructureInput): StructureResult {
  const pagesWithImages = new Set(input.pagesWithImages ?? []);

  const questions: WorkingQuestion[] = [];
  let current: WorkingQuestion | null = null;
  let currentOption: { letter: string; lines: string[] } | null = null;
  let inKeySection = false;
  /** question number (as printed) → letters, from the key table at the end. */
  const keyTable = new Map<string, string[]>();

  const finishOption = () => {
    currentOption = null;
  };

  for (const line of input.lines) {
    const text = line.text;

    if (NOISE_LINE.test(text)) continue;

    // --- the answer-key table at the end ------------------------------------
    if (ANSWER_KEY_HEADING.test(text)) {
      inKeySection = true;
      finishOption();
      current = null;
      continue;
    }

    if (inKeySection) {
      // A key section runs to the end of the document. Lines inside it that are
      // not answer pairs (a footer, a signature) simply contribute nothing.
      for (const match of text.matchAll(KEY_ENTRY)) {
        const number = match[1];
        const letter = (match[2] ?? '').toUpperCase();
        if (!number) continue;
        const existing = keyTable.get(number) ?? [];
        if (!existing.includes(letter)) existing.push(letter);
        keyTable.set(number, existing);
      }
      continue;
    }

    // --- a new question -------------------------------------------------------
    const start = QUESTION_START.exec(text);
    if (start) {
      finishOption();
      const number = start[1] ?? '';
      /* Group 2 is the spaced form, group 3 the tight one. Exactly one matches. */
      const rest = start[2] ?? start[3] ?? '';
      current = {
        sourceNumber: number,
        sourcePage: line.page,
        stemLines: rest.length > 0 ? [rest] : [],
        options: [],
        inlineAnswers: [],
        longestLine: text.length,
      };
      questions.push(current);
      continue;
    }

    if (!current) continue; // preamble before the first question

    current.longestLine = Math.max(current.longestLine, text.length);

    // --- an inline answer ------------------------------------------------------
    const answer = INLINE_ANSWER.exec(text);
    if (answer) {
      finishOption();
      for (const letter of (answer[1] ?? '').split(/[,;/&\s]+/)) {
        const upper = letter.trim().toUpperCase();
        if (upper.length === 1 && !current.inlineAnswers.includes(upper)) {
          current.inlineAnswers.push(upper);
        }
      }
      continue;
    }

    // --- an option --------------------------------------------------------------
    const option = OPTION_LINE.exec(text);
    if (option) {
      const letter = (option[1] ?? '').toUpperCase();
      /* Group 2 is the spaced form, group 3 the tight one. See OPTION_LINE. */
      const body = option[2] ?? option[3] ?? '';
      /**
       * A letter already seen is NOT a second option — it is prose that happens
       * to start "A. " inside an option's continuation, or a second column of a
       * two-column layout the line grouping could not separate. Appending it to
       * the option it repeats is the least destructive reading.
       */
      const existing = current.options.find((o) => o.letter === letter);
      if (existing) {
        existing.lines.push(body);
        currentOption = existing;
      } else {
        currentOption = { letter, lines: [body] };
        current.options.push(currentOption);
      }
      continue;
    }

    // --- a continuation ---------------------------------------------------------
    if (currentOption) currentOption.lines.push(text);
    else current.stemLines.push(text);
  }

  // --- assemble ----------------------------------------------------------------
  const keySectionUsed = { value: false };
  const inlineUsed = { value: false };

  const rows: DraftQuestionRow[] = questions
    .slice(0, MAX_DRAFT_ROWS)
    .map((question, index) =>
      toDraftRow(question, index + 1, keyTable, pagesWithImages, keySectionUsed, inlineUsed),
    );

  const answerKeySource: ImportDraftNotes['answerKeySource'] =
    inlineUsed.value && keySectionUsed.value
      ? 'mixed'
      : inlineUsed.value
        ? 'inline'
        : keySectionUsed.value
          ? 'key_section'
          : 'none';

  return {
    rows,
    notes: {
      pageCount: input.pageCount ?? 0,
      pagesParsed: input.pageCount ?? 0,
      pagesWithImages: [...pagesWithImages].sort((a, b) => a - b),
      textLength: input.textLength ?? input.lines.reduce((sum, line) => sum + line.text.length, 0),
      looksScanned: input.looksScanned ?? false,
      answerKeySource,
      issues: [],
    },
  };
}

function toDraftRow(
  question: WorkingQuestion,
  ordinal: number,
  keyTable: Map<string, string[]>,
  pagesWithImages: ReadonlySet<number>,
  keySectionUsed: { value: boolean },
  inlineUsed: { value: boolean },
): DraftQuestionRow {
  const flags = new Set<DraftFlag>();

  let stem = question.stemLines.join(' ').replace(/\s+/g, ' ').trim();

  // A marks hint belongs to the paper's layout, not to the question's text.
  let marks = '';
  const marksMatch = MARKS_HINT.exec(stem);
  if (marksMatch?.[1]) {
    marks = marksMatch[1];
    stem = stem.replace(MARKS_HINT, ' ').replace(/\s+/g, ' ').trim();
  }

  const options = question.options
    .slice()
    .sort((a, b) => a.letter.localeCompare(b.letter))
    .map((option) => ({
      letter: option.letter,
      text: option.lines.join(' ').replace(/\s+/g, ' ').trim(),
    }))
    .filter((option) => option.text.length > 0);

  // --- the answer ---------------------------------------------------------------
  const fromKeyTable = keyTable.get(question.sourceNumber) ?? [];
  const inline = question.inlineAnswers;

  let answers: string[] = [];
  if (inline.length > 0 && fromKeyTable.length > 0) {
    const same =
      inline.length === fromKeyTable.length &&
      inline.every((letter) => fromKeyTable.includes(letter));
    if (same) {
      answers = inline;
      inlineUsed.value = true;
      keySectionUsed.value = true;
    } else {
      /**
       * The paper says two different things. Neither is used.
       *
       * This is the case the "flag, never guess" rule is really about: picking
       * the inline one because it is nearer, or the table because it is later,
       * would silently resolve a contradiction in the source document that a
       * human is far better placed to resolve — usually by looking at the
       * original.
       */
      flags.add('ambiguous_answer_key');
    }
  } else if (inline.length > 0) {
    answers = inline;
    inlineUsed.value = true;
  } else if (fromKeyTable.length > 0) {
    answers = fromKeyTable;
    keySectionUsed.value = true;
  }

  const letters = options.map((option) => option.letter);
  const unknown = answers.filter((letter) => !letters.includes(letter));
  if (answers.length > 0 && unknown.length > 0) {
    flags.add('answer_not_in_options');
  }

  /**
   * `needs_answer_key` is about the OUTCOME, not about whether a marker was
   * found. An answer naming an option the paper does not list — "Ans: D" above
   * four options A to C, usually a mis-wrapped line — leaves `correct` empty
   * just as surely as no marker at all, and it is the blocking flag that stops a
   * row like that reaching the commit with an empty answer and a confusing
   * "correct is required" from three layers down.
   */
  const usable = answers.length > 0 && unknown.length === 0;
  if (!usable) flags.add('needs_answer_key');
  if (answers.length > 1) flags.add('multiple_answers');

  // --- shape checks ---------------------------------------------------------------
  if (options.length < 2) flags.add('needs_options');
  if (options.length > 6) flags.add('many_options');

  // A gap in the letters usually means a mis-wrapped line rather than a paper
  // that genuinely jumps from B to D.
  const expected = 'ABCDEFGH'.slice(0, options.length).split('');
  if (options.length >= 2 && letters.join('') !== expected.join('')) {
    flags.add('option_gap');
  }

  if (stem.length > 0 && stem.length < 12) flags.add('short_stem');
  if (stem.length === 0) flags.add('short_stem');
  if (question.longestLine > 400) flags.add('possible_merged_lines');
  if (pagesWithImages.has(question.sourcePage)) flags.add('image_on_page');

  const ordered: DraftFlag[] = [...flags];

  return {
    ordinal,
    sourceNumber: question.sourceNumber,
    sourcePage: question.sourcePage,
    // Every parsed row starts as single-answer. A reviewer who sees two correct
    // options changes the type; the parser does not infer a marking scheme from
    // a layout.
    type: 'mcq_single',
    stem,
    options: options.map((option) => option.text),
    correct: unknown.length > 0 ? '' : answers.join(','),
    marks,
    negative: '',
    // Pass 7. Both are the REVIEWER's to fill in, never the parser's: turning
    // extracted text into a matching grid, or lifting a figure out of a PDF,
    // would be exactly the guesswork §8 forbids. `image_on_page` is the flag
    // that tells them a figure is there to go and look at.
    prompts: '',
    stemImage: '',
    // Pass 13 added these columns for the QTI source, which states a tolerance
    // explicitly. A document does not, and guessing one would quietly change
    // what counts as a correct answer — so the parser leaves them empty.
    tolerance: '',
    toleranceMode: '',
    unit: '',
    tags: '',
    difficulty: '',
    externalRef: '',
    flags: ordered,
    confidence: confidenceOf(ordered, stem, options.length),
    reviewed: false,
    notes: [],
    excluded: false,
  };
}

/**
 * A number between 0 and 100 for how cleanly this row came out.
 *
 * ADVISORY. It is shown to the reviewer to sort their attention and is used for
 * nothing else — it does not gate the commit, it does not pre-tick anything, and
 * a row at 100 still has to be read. A confidence score that *decided* something
 * would be this pass quietly auto-publishing after all.
 */
export function confidenceOf(
  flags: readonly DraftFlag[],
  stem: string,
  optionCount: number,
): number {
  let score = 100;

  const penalties: Partial<Record<DraftFlag, number>> = {
    needs_answer_key: 40,
    needs_options: 40,
    ambiguous_answer_key: 35,
    answer_not_in_options: 30,
    option_gap: 20,
    short_stem: 20,
    multiple_answers: 15,
    possible_merged_lines: 15,
    many_options: 10,
    // A figure on the page says nothing about how well the TEXT parsed.
    image_on_page: 0,
  };

  for (const flag of flags) score -= penalties[flag] ?? 10;

  // A clean row with a thin stem or an odd number of options is still worth a
  // second look, so it loses a little even with no flag of its own.
  if (flags.length === 0 && (stem.length <= 25 || optionCount !== 4)) score -= 5;

  return Math.max(0, Math.min(100, score));
}

/** Rows a reviewer still has to deal with before the import can be committed. */
export function blockingFlagsOf(row: DraftQuestionRow): DraftFlag[] {
  return row.flags.filter((flag) => BLOCKING_DRAFT_FLAGS.includes(flag));
}
