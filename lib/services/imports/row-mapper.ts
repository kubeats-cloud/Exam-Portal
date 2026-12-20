import {
  OPTION_LETTERS,
  QuestionDefinitionInput,
  QuestionMetaInput,
  type ImportIssue,
  type OptionLetter,
  type QuestionMetaInput as QuestionMeta,
  type QuestionType,
} from '@/lib/contracts';
import { blankMarkersIn, trueFalsePayload, validateDefinition } from '@/lib/engine';
import { cellText, type ColumnMap } from './header-map';

/**
 * Turns one spreadsheet row into a validated question definition, or into a list
 * of per-column problems. Pure: no I/O, no database, no engine mutation — which
 * is what lets the dry-run preview and the commit share exactly one code path.
 *
 * Validation runs in three layers and every layer's errors are reported:
 *   1. this mapper        — can the cells be read at all (type known? marks numeric?)
 *   2. Zod contracts      — is the shape right (option ids, marks precision, limits)
 *   3. lib/engine         — is it semantically sound (key among options, sane tolerance)
 */

export interface MappedRow {
  rowNumber: number;
  definition: QuestionDefinitionInput | null;
  meta: QuestionMeta | null;
  /**
   * The externalRef cell as written, kept even when the row fails validation.
   * Duplicate-ref detection runs across every row, so a duplicate is still
   * reported on a row that is broken for some unrelated reason.
   */
  externalRef: string | null;
  /** Letter → option id, so a preview can echo the author's own labels. */
  optionIds: Record<string, string>;
  answerSummary: string;
  issues: ImportIssue[];
}

/**
 * Image references a sheet names, already resolved to assets (Pass 7).
 *
 * Keyed by the reference text as the sheet spells it, lowercased. The mapper
 * stays PURE — resolving a reference needs a database, and a database in here
 * would be the end of "the preview and the commit run one code path" — so the
 * caller resolves every distinct reference once and hands the answers down. An
 * entry may be an error, because "this id is not an image in your organisation"
 * is a per-row problem that belongs in the row's issue list beside the others.
 */
export type MediaLookup = ReadonlyMap<string, { assetId: string; alt: string } | { error: string }>;

const TYPE_ALIASES: Record<string, QuestionType> = {
  mcqsingle: 'mcq_single',
  single: 'mcq_single',
  mcq: 'mcq_single',
  singlechoice: 'mcq_single',
  singleselect: 'mcq_single',
  radio: 'mcq_single',
  mcqmulti: 'mcq_multi',
  multi: 'mcq_multi',
  multiple: 'mcq_multi',
  multichoice: 'mcq_multi',
  multiselect: 'mcq_multi',
  checkbox: 'mcq_multi',
  truefalse: 'true_false',
  tf: 'true_false',
  boolean: 'true_false',
  numeric: 'numeric',
  number: 'numeric',
  numericentry: 'numeric',
  integer: 'numeric',
  fillintheblank: 'fill_in_blank',
  fillinblank: 'fill_in_blank',
  fillblank: 'fill_in_blank',
  fillblanks: 'fill_in_blank',
  fib: 'fill_in_blank',
  blanks: 'fill_in_blank',
  blank: 'fill_in_blank',
  gapfill: 'fill_in_blank',
  cloze: 'fill_in_blank',
  matching: 'matching',
  match: 'matching',
  matchthefollowing: 'matching',
  pairing: 'matching',
  ordering: 'ordering',
  order: 'ordering',
  sequence: 'ordering',
  sequencing: 'ordering',
  arrange: 'ordering',
  sort: 'ordering',
  /*
   * Pass 13 — the manually marked types.
   *
   * Added for the QTI source (extendedTextInteraction and uploadInteraction map
   * straight onto them), and therefore available to the spreadsheet too, because
   * there is ONE mapper. That is the right outcome rather than a side effect: a
   * cell can carry an essay question faithfully — a stem, a mark, and no key —
   * which is exactly why `coding` is refused below and these are not.
   */
  essay: 'essay',
  descriptive: 'essay',
  longanswer: 'essay',
  subjective: 'essay',
  written: 'essay',
  fileupload: 'file_upload',
  file: 'file_upload',
  upload: 'file_upload',
  document: 'file_upload',
  photoupload: 'photo_upload',
  photo: 'photo_upload',
  photoanswer: 'photo_upload',
  handwritten: 'photo_upload',
};

/** The types a human marks: no options, no answer key, no penalty. */
const MANUAL_TYPES: readonly QuestionType[] = ['essay', 'file_upload', 'photo_upload'];

/**
 * Pass 12. Types a spreadsheet NAMES but cannot carry.
 *
 * Deliberately not in `TYPE_ALIASES`: these do not resolve to a question, they
 * resolve to an instruction. A coding item's tests are multi-line stdin and
 * expected stdout, often with trailing newlines that decide whether a correct
 * program passes — which is exactly what a spreadsheet cell mangles. An author
 * who writes `coding` in the type column has made a reasonable mistake and is
 * told where to go instead, rather than reading "unknown type" about a type this
 * system plainly has.
 */
const REFUSED_TYPES: Record<string, string> = {
  coding:
    'a coding question cannot be imported from a spreadsheet — its test cases are multi-line ' +
    'input and output, which a cell cannot hold faithfully. Author it in the question bank ' +
    'console instead.',
};
REFUSED_TYPES.code = REFUSED_TYPES.coding as string;
REFUSED_TYPES.program = REFUSED_TYPES.coding as string;
REFUSED_TYPES.programming = REFUSED_TYPES.coding as string;

/** The same normalisation `resolveType` uses, so an alias and a refusal agree. */
function typeKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function resolveType(raw: string): QuestionType | null {
  return TYPE_ALIASES[typeKey(raw)] ?? null;
}

/** Parses a decimal, rejecting blanks and anything non-numeric. */
function parseNumber(raw: string): number | null {
  if (raw === '') return null;
  const cleaned = raw.replace(/,/g, '');
  const parsed = Number(cleaned);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseTags(raw: string): string[] {
  if (raw === '') return [];
  return [
    ...new Set(
      raw
        .split(/[,;|]/)
        .map((tag) => tag.trim())
        .filter((tag) => tag.length > 0),
    ),
  ];
}

/**
 * Splits the `correct` cell into option tokens. Accepts 'A', 'A,C', 'A C',
 * 'A;C' and the contiguous form 'AC'. The contiguous form is only used when
 * every character maps to a present option, so a free-text answer is not
 * silently shredded into letters.
 */
function parseCorrectTokens(raw: string, availableLetters: readonly string[]): string[] {
  const separated = raw
    .split(/[,;|/\s]+/)
    .map((token) => token.trim().toUpperCase())
    .filter((token) => token.length > 0);

  if (separated.length > 1) return separated;

  const single = separated[0] ?? '';
  if (single.length > 1 && [...single].every((ch) => availableLetters.includes(ch))) {
    return [...single];
  }
  return single === '' ? [] : [single];
}

/**
 * Splits the `prompts` cell of a matching row.
 *
 * On `|` and line breaks ONLY — never on a comma. "Which gas, at STP, is inert?"
 * is one prompt; splitting it on commas would silently turn one question into
 * three fragments and then complain that the answer key is the wrong length.
 */
function parsePromptList(raw: string): string[] {
  return raw
    .split(/[|\r\n]+/)
    .map((prompt) => prompt.trim())
    .filter((prompt) => prompt.length > 0);
}

/**
 * Splits a per-blank settings cell.
 *
 * Returns one entry per blank. A cell holding a SINGLE value applies it to
 * every blank — the common case is one rule for the whole sentence, and making
 * an author write "no | no | no" to say so is how a template stops being used.
 * An empty cell yields the fallback for every blank.
 */
function perBlank(raw: string, count: number, fallback: string): string[] {
  const parts = raw
    .split(/[|\r\n]/)
    .map((part) => part.trim());

  const meaningful = parts.filter((part) => part.length > 0);
  if (meaningful.length === 0) return Array.from({ length: count }, () => fallback);
  if (parts.length === 1) return Array.from({ length: count }, () => meaningful[0] as string);

  // Keep empties: "yes || no" means the middle blank takes the fallback.
  return Array.from({ length: count }, (_unused, index) => {
    const value = parts[index];
    return value === undefined || value === '' ? fallback : value;
  });
}

/** Reads a spreadsheet yes/no cell. Returns null when it is neither. */
function parseFlag(raw: string): boolean | null {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (['yes', 'y', 'true', 't', '1', 'on'].includes(cleaned)) return true;
  if (['no', 'n', 'false', 'f', '0', 'off'].includes(cleaned)) return false;
  return null;
}

export function mapRow(
  rowNumber: number,
  row: readonly unknown[],
  columnMap: ColumnMap,
  media?: MediaLookup,
): MappedRow {
  const issues: ImportIssue[] = [];
  const push = (column: string | null, message: string) => issues.push({ column, message });

  const get = (key: keyof ColumnMap['fields']) => cellText(row, columnMap.fields[key]);

  const externalRefRaw = get('externalRef');
  const externalRef = externalRefRaw === '' ? null : externalRefRaw;

  const typeRaw = get('type');
  const stem = get('stem');
  const correctRaw = get('correct');

  const type = resolveType(typeRaw);
  const refusal = REFUSED_TYPES[typeKey(typeRaw)];
  if (typeRaw === '') push('type', 'type is required');
  else if (refusal !== undefined) push('type', refusal);
  else if (type === null) {
    push(
      'type',
      `unknown type "${typeRaw}"; use mcq_single, mcq_multi, true_false, numeric, ` +
        'fill_in_blank, matching, ordering, essay, file_upload or photo_upload',
    );
  }

  if (stem === '') push('stem', 'stem is required');

  // --- options ---------------------------------------------------------------
  const presentLetters: OptionLetter[] = [];
  const options: Array<{ id: string; text: string }> = [];
  const optionIds: Record<string, string> = {};

  for (const letter of OPTION_LETTERS) {
    const index = columnMap.options[letter];
    if (index === undefined) continue;
    const text = cellText(row, index);
    if (text === '') continue;
    presentLetters.push(letter);
    options.push({ id: letter, text });
    optionIds[letter] = letter;
  }

  // Present letters must be contiguous from A. A gap (A, B, D) usually means a
  // mis-pasted row, so flag it rather than quietly renumbering the options.
  const firstGap = OPTION_LETTERS.findIndex(
    (letter, index) => index < presentLetters.length && !presentLetters.includes(letter),
  );
  if (presentLetters.length > 0 && firstGap !== -1) {
    push(
      `option${OPTION_LETTERS[firstGap]}`,
      `option ${OPTION_LETTERS[firstGap]} is empty but a later option is filled in`,
    );
  }

  // --- marks -----------------------------------------------------------------
  const marksRaw = get('marks');
  const negativeRaw = get('negative');

  const marks = marksRaw === '' ? 1 : parseNumber(marksRaw);
  if (marks === null) push('marks', `marks must be a number (got "${marksRaw}")`);
  else if (marks <= 0) push('marks', 'marks must be greater than 0');

  const negative = negativeRaw === '' ? 0 : parseNumber(negativeRaw);
  if (negative === null) push('negative', `negative must be a number (got "${negativeRaw}")`);
  else if (negative < 0) push('negative', 'negative must be 0 or greater (it is applied as a penalty)');

  // --- metadata ---------------------------------------------------------------
  const difficultyRaw = get('difficulty');
  let difficulty: number | null = null;
  if (difficultyRaw !== '') {
    const parsed = parseNumber(difficultyRaw);
    if (parsed === null || !Number.isInteger(parsed) || parsed < 1 || parsed > 5) {
      push('difficulty', `difficulty must be a whole number from 1 to 5 (got "${difficultyRaw}")`);
    } else {
      difficulty = parsed;
    }
  }

  const metaParsed = QuestionMetaInput.safeParse({
    tags: parseTags(get('tags')),
    difficulty,
    section: get('section') === '' ? null : get('section'),
    externalRef,
  });
  if (!metaParsed.success) {
    for (const issue of metaParsed.error.issues) {
      push(issue.path.join('.') || null, issue.message);
    }
  }

  // --- the stem's image (Pass 7) ------------------------------------------------
  // A reference to something already uploaded, resolved by the caller. Blank is
  // the ordinary case and means exactly what it says: no image.
  const stemImageRaw = get('stemImage');
  let stemMedia: { stem: { assetId: string; alt: string } } | undefined;

  if (stemImageRaw !== '') {
    const resolved = media?.get(stemImageRaw.toLowerCase());
    if (resolved === undefined) {
      push('stemImage', `"${stemImageRaw}" could not be resolved to an image`);
    } else if ('error' in resolved) {
      push('stemImage', resolved.error);
    } else {
      stemMedia = { stem: resolved };
    }
  }

  // --- answer key -------------------------------------------------------------
  let answerSummary = '';
  let payload: unknown = null;
  let answerKey: unknown = null;

  if (type === 'numeric') {
    const expected = parseNumber(correctRaw);
    if (correctRaw === '') push('correct', 'correct is required');
    else if (expected === null) push('correct', `correct must be a number (got "${correctRaw}")`);

    const toleranceRaw = get('tolerance');
    const toleranceModeRaw = get('toleranceMode').toLowerCase().replace(/[^a-z]/g, '');

    const toleranceValue = toleranceRaw === '' ? 0 : parseNumber(toleranceRaw);
    if (toleranceValue === null) {
      push('tolerance', `tolerance must be a number (got "${toleranceRaw}")`);
    } else if (toleranceValue < 0) {
      push('tolerance', 'tolerance must be 0 or greater');
    }

    let mode: 'absolute' | 'relative' = 'absolute';
    if (toleranceModeRaw !== '') {
      if (toleranceModeRaw === 'absolute' || toleranceModeRaw === 'abs') mode = 'absolute';
      else if (toleranceModeRaw === 'relative' || toleranceModeRaw === 'rel' || toleranceModeRaw === 'percent') {
        mode = 'relative';
      } else {
        push('toleranceMode', `tolerance mode must be "absolute" or "relative" (got "${get('toleranceMode')}")`);
      }
    }

    const unit = get('unit');
    payload = {
      tolerance: { mode, value: toleranceValue ?? 0 },
      ...(unit === '' ? {} : { unit }),
    };
    answerKey = { expected: expected ?? 0 };
    answerSummary =
      expected === null
        ? correctRaw
        : `${expected}${toleranceValue ? ` ±${toleranceValue}${mode === 'relative' ? ' (rel)' : ''}` : ''}${unit ? ` ${unit}` : ''}`;

    if (options.length > 0) {
      push(null, 'numeric questions must not have option columns filled in');
    }
  } else if (type !== null && MANUAL_TYPES.includes(type)) {
    /**
     * essay, file_upload, photo_upload — marked by a person (Pass 8, Pass 13).
     *
     * The payload's fields (word limit, accepted extensions, how many images)
     * are presentation hints with sensible engine defaults, and the import
     * template has no columns for them: an author who needs them writes the
     * question in the authoring form. What the import must get right is the
     * three things that are STRUCTURAL — no options, no answer key, and no
     * negative marking — because each of them is refused further down the
     * pipeline anyway and a silent default here would turn a clear refusal into
     * a confusing one.
     */
    if (options.length > 0) {
      push('optionA', `a ${type} question is marked by a person and has no options`);
    }
    if (correctRaw !== '') {
      push(
        'correct',
        `a ${type} question is marked by a person, so it has no answer key — leave this empty`,
      );
    }
    if ((negative ?? 0) > 0) {
      push(
        'negative',
        'a question marked by a person has no wrong-answer event for a penalty to attach to; ' +
          'negative must be 0',
      );
    }

    payload = { ...(stemMedia ? { media: stemMedia } : {}) };
    answerKey = {};
    answerSummary = 'marked by a person';
  } else if (type === 'fill_in_blank') {
    /**
     * Pass 15 — fill in the blank.
     *
     * The STEM carries the `[[1]]`, `[[2]]` … markers, so the number of blanks
     * is read from the sentence rather than from a count column: the author
     * cannot then write a sentence with three gaps and a count of two. The
     * `correct` cell carries one GROUP per blank, groups separated by `|` and
     * alternatives within a group by `;`.
     *
     *     stem     The capital of France is [[1]] and its currency is the [[2]].
     *     correct  Paris | euro; EUR
     */
    const markers = blankMarkersIn(stem);
    const count = markers.length;

    if (count === 0) {
      push(
        'stem',
        'a fill-in-the-blank stem needs at least one gap: write [[1]] where the answer goes',
      );
    }

    if (options.length > 0) {
      push('optionA', 'a fill-in-the-blank question has no options — put the answers in "correct"');
    }
    if (get('prompts') !== '') {
      push('prompts', 'a fill-in-the-blank question uses the stem markers, not prompts');
    }

    /*
      Groups are split WITHOUT dropping empties, so "Paris || euro" is reported
      as a blank with no answer rather than silently shifting "euro" onto the
      second gap — which would mark a whole cohort against the wrong key.
    */
    const groups =
      correctRaw === ''
        ? []
        : correctRaw.split(/[|\r\n]/).map((group) => group.trim());

    if (correctRaw === '') {
      push('correct', 'correct is required: the accepted answers for each gap, separated by |');
    } else if (count > 0 && groups.length !== count) {
      push(
        'correct',
        `correct has ${groups.length} group${groups.length === 1 ? '' : 's'} for ${count} ` +
          `gap${count === 1 ? '' : 's'}; separate each gap's answers with | in gap order`,
      );
    }

    const labels = perBlank(get('blankLabels'), count, '');
    const weights = perBlank(get('blankWeights'), count, '1');
    const caseFlags = perBlank(get('blankCase'), count, 'no');
    const trimFlags = perBlank(get('blankTrim'), count, 'yes');
    const spaceFlags = perBlank(get('blankSpaces'), count, 'yes');
    const patterns = perBlank(get('blankPatterns'), count, '');

    const blanks: Array<{
      id: string;
      label?: string;
      weight: number;
      normalization: { trim: boolean; caseSensitive: boolean; collapseSpaces: boolean };
    }> = [];
    const keyBlanks: Array<{ id: string; accepted: string[]; pattern?: string }> = [];

    for (let index = 0; index < count; index += 1) {
      const id = `B${index + 1}`;

      const weight = parseNumber(weights[index] ?? '1');
      if (weight === null || weight <= 0) {
        push('blankWeights', `gap ${index + 1}: weight must be a number greater than 0`);
      }

      const caseSensitive = parseFlag(caseFlags[index] ?? 'no');
      if (caseSensitive === null) {
        push('blankCase', `gap ${index + 1}: write yes or no`);
      }
      const trim = parseFlag(trimFlags[index] ?? 'yes');
      if (trim === null) push('blankTrim', `gap ${index + 1}: write yes or no`);
      const collapseSpaces = parseFlag(spaceFlags[index] ?? 'yes');
      if (collapseSpaces === null) push('blankSpaces', `gap ${index + 1}: write yes or no`);

      const label = (labels[index] ?? '').trim();

      blanks.push({
        id,
        ...(label === '' ? {} : { label }),
        weight: weight ?? 1,
        normalization: {
          trim: trim ?? true,
          caseSensitive: caseSensitive ?? false,
          collapseSpaces: collapseSpaces ?? true,
        },
      });

      const accepted = (groups[index] ?? '')
        .split(';')
        .map((answer) => answer.trim())
        .filter((answer) => answer.length > 0);

      const pattern = (patterns[index] ?? '').trim();

      keyBlanks.push({
        id,
        accepted,
        ...(pattern === '' ? {} : { pattern }),
      });
    }

    payload = { blanks, ...(stemMedia ? { media: stemMedia } : {}) };
    answerKey = { blanks: keyBlanks };
    answerSummary = keyBlanks
      .map((entry, index) => {
        const shown = entry.accepted.join(' / ');
        const withPattern = entry.pattern === undefined ? shown : `${shown || '—'} ~ /${entry.pattern}/`;
        return `${index + 1}: ${withPattern || '—'}`;
      })
      .join(' · ');

    for (const entry of blanks) optionIds[entry.id] = entry.id;
  } else if (type === 'matching') {
    /**
     * matching. The option columns carry the TARGETS — they are already the
     * labelled right-hand column — and the `prompts` cell carries the left-hand
     * one, separated by `|` or a line break. `correct` is then one target letter
     * per prompt, IN PROMPT ORDER: "A, C, B, D" reads as "the first prompt
     * matches A, the second C…", which is how a mark scheme is written out.
     */
    const prompts = parsePromptList(get('prompts'));

    if (prompts.length === 0) {
      push('prompts', 'prompts are required; separate them with | or a line break');
    } else if (prompts.length < 2) {
      push('prompts', 'at least two prompts are required');
    }

    if (options.length < 2) {
      push('optionA', 'at least two targets are required (use the option columns)');
    }

    const letters = options.map((option) => option.id.toUpperCase());
    const tokens = parseCorrectTokens(correctRaw, letters);

    if (tokens.length === 0) {
      push('correct', 'correct is required: one target letter per prompt, in prompt order');
    } else if (prompts.length > 0 && tokens.length !== prompts.length) {
      push(
        'correct',
        `correct has ${tokens.length} answer${tokens.length === 1 ? '' : 's'} for ` +
          `${prompts.length} prompt${prompts.length === 1 ? '' : 's'}; give one target letter per prompt`,
      );
    }

    const promptEntries = prompts.map((text, index) => ({ id: `P${index + 1}`, text }));
    const pairs: Array<{ promptId: string; targetId: string }> = [];

    tokens.forEach((token, index) => {
      const target = options.find((option) => option.id.toUpperCase() === token);
      const prompt = promptEntries[index];
      if (!target) {
        push(
          'correct',
          `"${token}" is not one of the targets (${letters.join(', ') || 'none provided'})`,
        );
        return;
      }
      if (!prompt) return; // the count mismatch above already reported this
      pairs.push({ promptId: prompt.id, targetId: target.id });
    });

    payload = {
      prompts: promptEntries,
      targets: options,
      ...(stemMedia ? { media: stemMedia } : {}),
    };
    answerKey = { pairs };
    answerSummary = pairs.map((pair) => `${pair.promptId}→${pair.targetId}`).join(', ');

    for (const entry of promptEntries) optionIds[entry.id] = entry.id;
  } else if (type === 'ordering') {
    /**
     * ordering. The option columns carry the ITEMS and `correct` is those
     * letters in the correct sequence — "C, A, D, B". Every item must appear
     * exactly once: a sequence missing an item is not a harder question, it is
     * an incomplete mark scheme.
     */
    if (options.length < 2) {
      push('optionA', 'at least two items are required (use the option columns)');
    }

    if (get('prompts') !== '') {
      push('prompts', 'ordering questions use the option columns for their items, not prompts');
    }

    const letters = options.map((option) => option.id.toUpperCase());
    const tokens = parseCorrectTokens(correctRaw, letters);

    if (tokens.length === 0) {
      push('correct', 'correct is required: the item letters in the correct order');
    }

    const order: string[] = [];
    const seen = new Set<string>();

    for (const token of tokens) {
      const item = options.find((option) => option.id.toUpperCase() === token);
      if (!item) {
        push(
          'correct',
          `"${token}" is not one of the items (${letters.join(', ') || 'none provided'})`,
        );
        continue;
      }
      if (seen.has(item.id)) {
        push('correct', `item "${item.id}" appears twice in the correct order`);
        continue;
      }
      seen.add(item.id);
      order.push(item.id);
    }

    if (options.length >= 2 && tokens.length > 0 && order.length !== options.length) {
      const missing = options.filter((option) => !seen.has(option.id)).map((o) => o.id);
      if (missing.length > 0) {
        push('correct', `the correct order leaves out ${missing.join(', ')}`);
      }
    }

    payload = {
      items: options,
      ...(stemMedia ? { media: stemMedia } : {}),
    };
    answerKey = { order };
    answerSummary = order.join(' → ');
  } else if (type !== null) {
    // Choice types. true_false falls back to a synthesised True/False pair.
    let effectiveOptions = options;
    if (type === 'true_false' && options.length === 0) {
      effectiveOptions = trueFalsePayload().options;
    }

    if (effectiveOptions.length < 2) {
      push('optionA', 'at least two options are required');
    }

    const letters = effectiveOptions.map((option) => option.id.toUpperCase());
    const tokens = parseCorrectTokens(correctRaw, letters);

    if (tokens.length === 0) push('correct', 'correct is required');

    // Map each token to an option id: a letter, or the option's own id
    // (so true_false accepts TRUE/FALSE as well as A/B).
    const resolved: string[] = [];
    for (const token of tokens) {
      const byId = effectiveOptions.find((option) => option.id.toUpperCase() === token);
      if (byId) {
        resolved.push(byId.id);
        continue;
      }
      if (type === 'true_false') {
        if (token === 'T' || token === 'TRUE' || token === 'Y' || token === 'YES') {
          const match = effectiveOptions[0];
          if (match) {
            resolved.push(match.id);
            continue;
          }
        }
        if (token === 'F' || token === 'FALSE' || token === 'N' || token === 'NO') {
          const match = effectiveOptions[1];
          if (match) {
            resolved.push(match.id);
            continue;
          }
        }
      }
      push(
        'correct',
        `"${token}" is not one of the options (${letters.join(', ') || 'none provided'})`,
      );
    }

    if (type === 'mcq_multi') {
      // A multi-select item is allowed exactly one correct option.
      answerKey = { correctOptionIds: [...new Set(resolved)] };
      answerSummary = [...new Set(resolved)].join(', ');
    } else {
      if (resolved.length > 1) {
        push('correct', `${type} accepts exactly one correct option (got ${resolved.length})`);
      }
      answerKey = { correctOptionId: resolved[0] ?? '' };
      answerSummary = resolved[0] ?? correctRaw;
    }

    payload = { options: effectiveOptions, ...(stemMedia ? { media: stemMedia } : {}) };
    for (const option of effectiveOptions) optionIds[option.id] = option.id;
  }

  // numeric is the only type whose payload is built before the media block runs.
  if (type === 'numeric' && stemMedia && payload !== null) {
    payload = { ...(payload as object), media: stemMedia };
  }

  if (issues.length > 0 || type === null) {
    return { rowNumber, definition: null, meta: null, externalRef, optionIds, answerSummary, issues };
  }

  // --- layer 2: Zod shape ------------------------------------------------------
  const candidate = {
    type,
    stemRich: stem,
    payload,
    answerKey,
    defaultMarks: marks ?? 1,
    negativeMarks: negative ?? 0,
  };

  const parsed = QuestionDefinitionInput.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      push(issue.path.join('.') || null, issue.message);
    }
    return { rowNumber, definition: null, meta: null, externalRef, optionIds, answerSummary, issues };
  }

  // --- layer 3: engine semantics ------------------------------------------------
  const semantic = validateDefinition(parsed.data);
  if (!semantic.ok) {
    for (const error of semantic.errors) {
      push(enginePathToColumn(error.path, parsed.data.type), error.message);
    }
    return { rowNumber, definition: null, meta: null, externalRef, optionIds, answerSummary, issues };
  }

  return {
    rowNumber,
    definition: parsed.data,
    meta: metaParsed.success ? metaParsed.data : null,
    externalRef,
    optionIds,
    answerSummary,
    issues,
  };
}

/** Maps an engine issue path back to the spreadsheet column that caused it. */
function enginePathToColumn(path: string, _type: QuestionType): string | null {
  if (path.startsWith('answerKey')) return 'correct';
  if (path.startsWith('payload.tolerance')) return 'tolerance';
  if (path.startsWith('payload.unit')) return 'unit';
  if (path.startsWith('payload.media')) return 'stemImage';
  if (path.startsWith('payload.prompts')) return 'prompts';
  // Pass 15. A blank's own settings point at the column that set them; the
  // accepted answers and the markers point at `correct` and `stem`.
  if (path.startsWith('payload.blanks') && path.endsWith('.weight')) return 'blankWeights';
  if (path.startsWith('payload.blanks') && path.includes('.normalization')) return 'blankCase';
  if (path.startsWith('payload.blanks') && path.endsWith('.label')) return 'blankLabels';
  if (path.startsWith('payload.blanks')) return 'stem';
  if (path.startsWith('answerKey.blanks') && path.endsWith('.pattern')) return 'blankPatterns';
  // A matching item's targets and an ordering item's items both live in the
  // option columns, so an engine complaint about either points back there.
  if (
    path.startsWith('payload.options') ||
    path.startsWith('payload.targets') ||
    path.startsWith('payload.items')
  ) {
    const index = /payload\.(?:options|targets|items)\.(\d+)/.exec(path)?.[1];
    if (index !== undefined) {
      const letter = OPTION_LETTERS[Number(index)];
      if (letter) return `option${letter}`;
    }
    return 'optionA';
  }
  if (path === 'stemRich') return 'stem';
  if (path === 'defaultMarks') return 'marks';
  if (path === 'negativeMarks') return 'negative';
  return null;
}
