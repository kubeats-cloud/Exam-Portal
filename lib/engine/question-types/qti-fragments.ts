import { fail, isOk, issue, ok, type Result } from '../result';
import { qtiIdentifier } from '../qti/export';
import type { QtiChoice, QtiExportFragment, QtiMapEntry } from '../qti/types';
import type {
  ChoicePayload,
  FillInBlankKey,
  FillInBlankPayload,
  MatchingKey,
  MatchingPayload,
  MultiChoiceKey,
  NumericKey,
  NumericPayload,
  OrderingKey,
  OrderingPayload,
  QuestionVersionLike,
} from '../types';
import { normaliseBlankText } from './fill-in-blank';

/**
 * The QTI export fragments, shared by the handlers (Pass 13).
 *
 * Each `toQtiExport` on a handler is one line pointing here, for the Pass 7
 * reason: two types that share a shape must share the function, or they drift.
 * `mcq_single` and `true_false` are the same QTI item in every respect except
 * the label that tells a re-import which of the two it was, and writing that
 * twice is how the two come to disagree about shuffling or about identifiers.
 *
 * Everything here is pure, and nothing here knows what a zip is.
 */

/* ---------------------------------------------------------------------------
 * Identifiers
 * ------------------------------------------------------------------------- */

/**
 * Portal ids → unique XML NCNames.
 *
 * Two distinct portal ids can normalise to the same NCName (`opt 1` and
 * `opt-1` both become `opt_1`), and a QTI item with two identical choice
 * identifiers is a broken item whose correct response is ambiguous. Collisions
 * are therefore resolved by suffix, and the MAP is what every other part of the
 * fragment is built from — so the correct response and the choices cannot
 * disagree about what a choice is called.
 */
export function identifierMap(ids: readonly string[], fallback: string): Map<string, string> {
  const map = new Map<string, string>();
  const used = new Set<string>();

  ids.forEach((id, index) => {
    let candidate = qtiIdentifier(id, `${fallback}${index + 1}`);
    if (used.has(candidate)) {
      let suffix = 2;
      while (used.has(`${candidate}_${suffix}`)) suffix += 1;
      candidate = `${candidate}_${suffix}`;
    }
    used.add(candidate);
    map.set(id, candidate);
  });

  return map;
}

function choicesFrom(
  entries: readonly { id: string; text: string }[],
  map: ReadonlyMap<string, string>,
): QtiChoice[] {
  return entries.map((entry) => ({
    identifier: map.get(entry.id) ?? qtiIdentifier(entry.id, 'CHOICE'),
    text: entry.text,
  }));
}

/** The notes every export carries about what the format cannot hold. */
function commonLossy(version: {
  negativeMarks: number;
  payload: { media?: unknown } | undefined;
}): string[] {
  const lossy: string[] = [];

  if (version.negativeMarks > 0) {
    lossy.push(
      `negative marking (−${version.negativeMarks}) is a portal policy with no QTI equivalent; ` +
        'it is written as a PORTAL_NEGATIVE_MARKS outcome that only this platform reads',
    );
  }

  const media = (version.payload ?? {}).media;
  if (media !== undefined && media !== null) {
    lossy.push(
      'the figure attached to this question is not included — the package carries XML only, ' +
        'and the image lives in private storage',
    );
  }

  return lossy;
}

/* ---------------------------------------------------------------------------
 * Choice types
 * ------------------------------------------------------------------------- */

export function choiceQtiExport(
  version: QuestionVersionLike<ChoicePayload, { correctOptionId: string }>,
): Result<QtiExportFragment> {
  const options = version.payload?.options ?? [];
  if (options.length === 0) {
    return fail(issue('payload.options', 'required', 'this question has no options to export'));
  }

  const map = identifierMap(
    options.map((option) => option.id),
    'CHOICE',
  );
  const correctId = map.get(version.answerKey?.correctOptionId ?? '');

  return ok({
    interaction: {
      kind: 'choice',
      maxChoices: 1,
      // Shuffling is an EXAM setting here, not a question one: the same question
      // may be shuffled in one paper and not in the next. Exporting `true` would
      // assert a property the question does not have.
      shuffle: false,
      choices: choicesFrom(options, map),
    },
    cardinality: 'single',
    baseType: 'identifier',
    correct: correctId === undefined ? null : [correctId],
    responseProcessing: 'match_correct',
    lossy: commonLossy(version),
  });
}

export function multiChoiceQtiExport(
  version: QuestionVersionLike<ChoicePayload, MultiChoiceKey>,
): Result<QtiExportFragment> {
  const options = version.payload?.options ?? [];
  if (options.length === 0) {
    return fail(issue('payload.options', 'required', 'this question has no options to export'));
  }

  const map = identifierMap(
    options.map((option) => option.id),
    'CHOICE',
  );
  const correct = (version.answerKey?.correctOptionIds ?? [])
    .map((id) => map.get(id))
    .filter((id): id is string => id !== undefined);

  return ok({
    interaction: {
      kind: 'choice',
      // 0 is QTI's "no limit", which is what a portal multi-select is.
      maxChoices: 0,
      shuffle: false,
      choices: choicesFrom(options, map),
    },
    cardinality: 'multiple',
    baseType: 'identifier',
    correct: correct.length === 0 ? null : correct,
    responseProcessing: 'match_correct',
    lossy: [
      ...commonLossy(version),
      'partial credit is a SECTION setting in this platform, not a property of the question, ' +
        'so the exported item scores all-or-nothing against its correct response',
    ],
  });
}

/* ---------------------------------------------------------------------------
 * numeric
 * ------------------------------------------------------------------------- */

export function numericQtiExport(
  version: QuestionVersionLike<NumericPayload, NumericKey>,
): Result<QtiExportFragment> {
  const expected = version.answerKey?.expected;
  if (typeof expected !== 'number' || !Number.isFinite(expected)) {
    return fail(issue('answerKey.expected', 'required', 'this question has no expected value'));
  }

  const tolerance = version.payload?.tolerance;
  const unit = version.payload?.unit;

  return ok({
    interaction: { kind: 'textEntry', expectedLength: 12 },
    cardinality: 'single',
    baseType: 'float',
    correct: [String(expected)],
    ...(tolerance === undefined ? {} : { tolerance }),
    ...(unit === undefined || unit === '' ? {} : { unit }),
    responseProcessing: 'numeric_tolerance',
    lossy: [
      ...commonLossy(version),
      ...(unit === undefined || unit === ''
        ? []
        : [
            `the unit "${unit}" is carried in this platform's own label attribute; QTI 2.1 has ` +
              'no field for it',
          ]),
    ],
  });
}

/* ---------------------------------------------------------------------------
 * fill in the blank (Pass 15)
 * ------------------------------------------------------------------------- */

/**
 * A ONE-BLANK fill-in-the-blank item, as a `textEntryInteraction`.
 *
 * ## Why only one blank
 *
 * QTI 2.1 expresses a multi-gap sentence as SEVERAL `textEntryInteraction`
 * elements inline in the item body, each with its own `responseIdentifier` and
 * its own `responseDeclaration`. This platform's serialiser writes one
 * interaction and one response per item (`QtiExportItem`), which is all the ten
 * types before this one ever needed.
 *
 * A two-blank item is therefore REFUSED, with the reason, rather than exported
 * as its first blank — the Pass 13 rule that an export a type cannot support is
 * a refusal and never an approximation. Teaching the serialiser about inline
 * multi-response items is a real piece of work and belongs in its own pass; what
 * must not happen in the meantime is a package that silently loses two thirds of
 * a question.
 *
 * ## Why `map_response` rather than `match_correct`
 *
 * A blank accepts a LIST. `match_correct` compares against one correct response,
 * so it would make "colour" right and "color" wrong on an item authored to take
 * both. `<mapping>` with one `mapEntry` per accepted answer is QTI's own way of
 * saying "any of these", and it is what another system will read correctly.
 *
 * The map keys are written NORMALISED, because mapping lookup in QTI is a plain
 * string comparison with a single `caseSensitive` attribute and has no notion of
 * collapsing internal spaces. Normalising the keys here is the closest faithful
 * thing; the `lossy` list says so rather than leaving a reader to discover it.
 */
export function fillInBlankQtiExport(
  version: QuestionVersionLike<FillInBlankPayload, FillInBlankKey>,
): Result<QtiExportFragment> {
  const blanks = version.payload?.blanks ?? [];
  const keyed = version.answerKey?.blanks ?? [];

  if (blanks.length === 0) {
    return fail(issue('payload.blanks', 'required', 'this question has no blanks'));
  }

  if (blanks.length > 1) {
    return fail(
      issue(
        'payload.blanks',
        'not_allowed',
        `QTI 2.1 writes a ${blanks.length}-blank sentence as ${blanks.length} inline text-entry ` +
          'interactions, and this package writes one interaction per item — so this question ' +
          'cannot be exported without losing its other blanks. Export it as a single-blank ' +
          'question, or keep it in this platform.',
      ),
    );
  }

  const blank = blanks[0];
  const answer = keyed.find((entry) => entry.id === blank?.id);

  if (blank === undefined || answer === undefined) {
    return fail(issue('answerKey.blanks', 'required', 'this blank has no accepted answers'));
  }

  /*
    Deduplicated after normalisation: two accepted answers that normalise to the
    same key would otherwise become two mapEntries with the same mapKey, which
    is an invalid mapping and which some readers score twice.
  */
  const seen = new Set<string>();
  const entries: QtiMapEntry[] = [];
  for (const accepted of answer.accepted) {
    const key = normaliseBlankText(accepted, blank.normalization);
    if (key === '' || seen.has(key)) continue;
    seen.add(key);
    entries.push({ mapKey: key, mappedValue: version.defaultMarks });
  }

  if (entries.length === 0) {
    return fail(
      issue(
        'answerKey.blanks',
        'required',
        'this blank accepts only a pattern, and QTI 2.1 mapping compares literal strings — ' +
          'there is nothing to write as an accepted answer',
      ),
    );
  }

  const longest = entries.reduce((max, entry) => Math.max(max, entry.mapKey.length), 0);

  const lossy = [
    ...commonLossy(version),
    "the blank's normalisation (" +
      [
        blank.normalization.trim ? 'trimmed' : 'untrimmed',
        blank.normalization.caseSensitive ? 'case-sensitive' : 'case-insensitive',
        blank.normalization.collapseSpaces ? 'internal spaces collapsed' : 'spaces kept',
      ].join(', ') +
      ') is applied to the accepted answers before they are written; QTI 2.1 mapping ' +
      'compares plain strings and cannot re-apply it to what a candidate types',
  ];

  if (answer.pattern !== undefined && answer.pattern !== '') {
    lossy.push(
      `the regular-expression alternative (${answer.pattern}) is not included — QTI 2.1 ` +
        'mapping has no pattern form, so an answer that only the expression would have ' +
        'accepted will be marked wrong by another system',
    );
  }

  if (blank.weight !== 1) {
    lossy.push(
      `this blank's weight (${blank.weight}) is a portal setting; a single-blank item is worth ` +
        'its full marks either way',
    );
  }

  return ok({
    interaction: { kind: 'textEntry', expectedLength: Math.max(longest, 8) },
    cardinality: 'single',
    // 'string', NOT 'float': this is what tells a re-import it is text rather
    // than a numeric-entry item, which is the distinction the importer keys on.
    baseType: 'string',
    correct: entries.map((entry) => entry.mapKey),
    mapping: {
      defaultValue: 0,
      lowerBound: 0,
      upperBound: version.defaultMarks,
      entries,
    },
    responseProcessing: 'map_response',
    lossy,
  });
}

/* ---------------------------------------------------------------------------
 * matching and ordering
 * ------------------------------------------------------------------------- */

export function matchingQtiExport(
  version: QuestionVersionLike<MatchingPayload, MatchingKey>,
): Result<QtiExportFragment> {
  const prompts = version.payload?.prompts ?? [];
  const targets = version.payload?.targets ?? [];

  if (prompts.length === 0 || targets.length === 0) {
    return fail(issue('payload', 'required', 'this matching question has no prompts or targets'));
  }

  const promptMap = identifierMap(
    prompts.map((prompt) => prompt.id),
    'PROMPT',
  );
  const targetMap = identifierMap(
    targets.map((target) => target.id),
    'TARGET',
  );

  const correct = (version.answerKey?.pairs ?? [])
    .map((pair) => {
      const left = promptMap.get(pair.promptId);
      const right = targetMap.get(pair.targetId);
      return left === undefined || right === undefined ? null : `${left} ${right}`;
    })
    .filter((value): value is string => value !== null);

  return ok({
    interaction: {
      kind: 'match',
      prompts: choicesFrom(prompts, promptMap),
      targets: choicesFrom(targets, targetMap),
    },
    cardinality: 'multiple',
    baseType: 'directedPair',
    correct: correct.length === 0 ? null : correct,
    responseProcessing: 'match_correct',
    lossy: [
      ...commonLossy(version),
      'per-pair partial credit is a section setting in this platform; the exported item ' +
        'scores all-or-nothing',
    ],
  });
}

export function orderingQtiExport(
  version: QuestionVersionLike<OrderingPayload, OrderingKey>,
): Result<QtiExportFragment> {
  const items = version.payload?.items ?? [];
  if (items.length === 0) {
    return fail(issue('payload.items', 'required', 'this ordering question has no items'));
  }

  const map = identifierMap(
    items.map((item) => item.id),
    'ITEM',
  );
  const correct = (version.answerKey?.order ?? [])
    .map((id) => map.get(id))
    .filter((id): id is string => id !== undefined);

  return ok({
    interaction: { kind: 'order', shuffle: false, choices: choicesFrom(items, map) },
    cardinality: 'ordered',
    baseType: 'identifier',
    correct: correct.length === 0 ? null : correct,
    responseProcessing: 'match_correct',
    lossy: [
      ...commonLossy(version),
      'this platform scores a wrong order by pairwise concordance; QTI 2.1 has no template ' +
        'for that, so the exported item scores all-or-nothing',
    ],
  });
}

/* ---------------------------------------------------------------------------
 * The manually marked types
 * ------------------------------------------------------------------------- */

/**
 * essay, file_upload and photo_upload.
 *
 * All three export WITHOUT response processing, which is QTI's own way of
 * saying "a human decides this" — and is exactly what `grade()` returning
 * NEEDS_MANUAL says in this engine. The rubric is NOT exported: it lives in
 * `rubric_jsonb`, a column no candidate-facing query can read, and a rubric
 * spells out most of a good answer. A zip that leaves the building must not
 * carry one.
 */
export function manualQtiExport(
  version: QuestionVersionLike<Record<string, unknown>, unknown>,
  kind: 'essay' | 'file' | 'photo',
): Result<QtiExportFragment> {
  const lossy = [
    ...commonLossy(version as { negativeMarks: number; payload: { media?: unknown } }),
    'the marking rubric is not exported — it is held where no candidate-facing query can ' +
      'read it, and it describes most of a good answer',
  ];

  if (kind === 'essay') {
    const payload = version.payload as { wordLimit?: number; rows?: number } | undefined;
    const expectedLength = payload?.wordLimit === undefined ? undefined : payload.wordLimit * 6;
    const expectedLines = payload?.rows;

    return ok({
      interaction: {
        kind: 'extendedText',
        ...(expectedLength === undefined ? {} : { expectedLength }),
        ...(expectedLines === undefined ? {} : { expectedLines }),
      },
      cardinality: 'single',
      baseType: 'string',
      correct: null,
      responseProcessing: 'manual',
      lossy,
    });
  }

  return ok({
    interaction: { kind: 'upload', mediaType: kind === 'photo' ? 'image/*' : 'application/*' },
    cardinality: 'single',
    baseType: 'file',
    correct: null,
    responseProcessing: 'manual',
    lossy,
  });
}

/** Narrows a handler result for the callers that only need the fragment. */
export function fragmentOrNull(result: Result<QtiExportFragment>): QtiExportFragment | null {
  return isOk(result) ? result.value : null;
}
