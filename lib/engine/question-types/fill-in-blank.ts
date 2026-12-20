import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type {
  BlankAnswer,
  BlankNormalization,
  BlankSpec,
  CandidateView,
  FillInBlankKey,
  FillInBlankPayload,
  FillInBlankValue,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  ScoringPolicy,
} from '../types';
import {
  isFiniteNumber,
  mediaTargetIds,
  scoreFromCredit,
  validatePolicy,
  validateQuestionMedia,
  withMedia,
} from './shared';
import { fillInBlankQtiExport } from './qti-fragments';

/**
 * fill_in_blank — a sentence with ordered gaps the candidate types into.
 *
 * ## The item
 *
 * The stem carries `[[1]]`, `[[2]]` … markers; `payload.blanks` lists the
 * blanks those markers stand for, in reading order, and `answerKey.blanks`
 * holds what each one accepts. Marker `[[n]]` is the nth entry of
 * `payload.blanks` — position, not id, because the author writes the sentence
 * first and the ids are generated.
 *
 * Every index from 1 to N must appear exactly once. A stem with two `[[2]]`s
 * has two inputs writing to one blank; a stem missing `[[3]]` has an accepted
 * answer no candidate can ever earn. Both are authoring defects rather than
 * interesting questions, so both are refused.
 *
 * ## Where the answers live
 *
 * `accepted` and `pattern` are in the ANSWER KEY, never the payload, so the
 * Pass 1 protection applies unchanged: `authenticated` has no SELECT grant on
 * `question_versions.answer_key_jsonb`, and the only read path is
 * `get_answer_key()`. `toCandidatePayload` therefore cannot leak them by
 * construction — it never sees them — and it additionally strips any
 * accepted/pattern key that has somehow reached the payload, so a hand-edited
 * or imported row cannot smuggle one into a candidate's paper.
 *
 * NORMALISATION is in the payload on purpose. "Capitalisation does not matter"
 * is something a candidate should know before they answer, not a secret.
 *
 * ## Scoring
 *
 * Let W be the total weight of the blanks, `c` the weight of those answered
 * correctly and `w` the weight of those answered incorrectly. A blank left
 * empty counts in neither.
 *
 *   'none'                  all-or-nothing
 *     nothing typed      →  0
 *     every blank right  → +maxMarks
 *     otherwise          → −negativeMarks
 *
 *   'partial'               per correct blank, no penalty
 *     nothing typed      →  0
 *     otherwise          → +maxMarks × c / W
 *
 *   'partial_with_penalty'  per correct blank, penalty per wrong one
 *     nothing typed      →  0
 *     otherwise          → +maxMarks × c / W − negativeMarks × w / W
 *
 * With the default weight of 1 on every blank this is exactly "the fraction of
 * blanks correct". It goes through `scoreFromCredit()`, the same function
 * matching and ordering use, so the three types cannot drift apart about what
 * "partial" means (Pass 7).
 *
 * An unanswered item scores 0 and is NEVER penalised — the rule every
 * auto-marked type in this engine follows.
 */

export type FillInBlankDefinition = QuestionDefinition<FillInBlankPayload, FillInBlankKey>;
export type FillInBlankVersion = QuestionVersionLike<FillInBlankPayload, FillInBlankKey>;

export const MIN_BLANKS = 1;
export const MAX_BLANKS = 20;
export const MAX_ACCEPTED_PER_BLANK = 20;
export const MAX_ACCEPTED_LENGTH = 200;
export const MAX_BLANK_LABEL = 120;

/**
 * The longest answer a blank will accept from a candidate.
 *
 * A blank is a word or a short phrase; anything longer is either the wrong
 * question type or an attempt to make the regex matcher work hard. This bound
 * is half of what makes a user-supplied pattern safe to run — see
 * `screenBlankPattern()`.
 */
export const MAX_BLANK_RESPONSE = 200;

/** The longest regular expression an author may attach to a blank. */
export const MAX_PATTERN_LENGTH = 200;

/** `[[1]]`, `[[12]]` — the marker that stands for a blank in the stem. */
const BLANK_MARKER = /\[\[(\d{1,2})\]\]/g;

export const DEFAULT_NORMALIZATION: BlankNormalization = Object.freeze({
  trim: true,
  caseSensitive: false,
  collapseSpaces: true,
});

/* ---------------------------------------------------------------------------
 * The stem
 * ------------------------------------------------------------------------- */

/** One piece of a stem split around its blank markers. */
export type StemSegment =
  | { kind: 'text'; text: string }
  /** `index` is 1-based, as written in the marker. */
  | { kind: 'blank'; index: number };

/**
 * Splits a stem into literal text and blank markers, in order.
 *
 * Shared by the runner (which renders an input per blank), the authoring
 * preview and validation, so there is exactly one answer to "where are the
 * gaps in this sentence". Pure string work: it belongs in the engine for the
 * same reason `hasAnswer()` does (Pass 10) — a predicate used for decoration in
 * one place and for a refusal in another must not be written twice.
 */
export function splitStemByBlanks(stem: string): StemSegment[] {
  const segments: StemSegment[] = [];
  let cursor = 0;

  // A fresh RegExp per call: a module-level /g regex carries lastIndex between
  // calls, which would make the second call on the same string return nothing.
  const marker = new RegExp(BLANK_MARKER.source, 'g');

  let match = marker.exec(stem);
  while (match !== null) {
    if (match.index > cursor) {
      segments.push({ kind: 'text', text: stem.slice(cursor, match.index) });
    }
    segments.push({ kind: 'blank', index: Number(match[1]) });
    cursor = match.index + match[0].length;
    match = marker.exec(stem);
  }

  if (cursor < stem.length) segments.push({ kind: 'text', text: stem.slice(cursor) });
  return segments;
}

/** The marker indices a stem contains, in the order they appear. */
export function blankMarkersIn(stem: string): number[] {
  return splitStemByBlanks(stem)
    .filter((segment): segment is { kind: 'blank'; index: number } => segment.kind === 'blank')
    .map((segment) => segment.index);
}

/** The marker text for a blank. The authoring UI inserts these. */
export function blankMarker(index: number): string {
  return `[[${index}]]`;
}

/* ---------------------------------------------------------------------------
 * Normalisation and matching
 * ------------------------------------------------------------------------- */

/**
 * Applies a blank's normalisation to one piece of text.
 *
 * Order matters and is fixed: collapse first, then trim, then case-fold.
 * Collapsing before trimming means "  Paris   City  " reaches the trim as
 * " Paris City " and comes out "Paris City" — collapsing after trimming would
 * leave the same result here but differ whenever the string is entirely
 * whitespace, which must normalise to empty (and therefore "unanswered").
 *
 * Case folding uses `toLowerCase()` on both sides, so it is symmetric: the
 * accepted answer and the response are put through this same function.
 *
 * Unicode is normalised to NFC first, so a composed "é" and a decomposed
 * "e + combining acute" — which look identical on screen and arrive differently
 * from different keyboards and phones — are the same answer.
 */
export function normaliseBlankText(text: string, rules: BlankNormalization): string {
  let out = text.normalize('NFC');
  // \s covers the non-breaking space a paste from a word processor leaves behind.
  if (rules.collapseSpaces) out = out.replace(/\s+/gu, ' ');
  if (rules.trim) out = out.trim();
  if (!rules.caseSensitive) out = out.toLowerCase();
  return out;
}

/**
 * Whether a user-supplied regular expression is safe for the grading worker.
 *
 * ## Why this exists
 *
 * A pattern is authored by staff and run by the WORKER while it grades a whole
 * cohort. A catastrophically backtracking expression — the classic `(a+)+$` —
 * would not leak anything, but it would hang the process that marks every other
 * paper. The engine is pure and has no timeout of its own, so the defence has
 * to be at authoring time plus a bound on the input.
 *
 * ## What it refuses
 *
 *   * anything over `MAX_PATTERN_LENGTH`
 *   * a quantifier applied to a group that itself contains an unbounded
 *     quantifier — `(a+)+`, `(\d*)*`, `(x+|y)+` — which is the shape that makes
 *     backtracking exponential
 *   * backreferences (`\1`), which make matching NP-hard in general
 *   * lookbehind, which is costly and never needed to accept a short answer
 *   * a pattern that does not compile
 *
 * ## What it does NOT claim
 *
 * This is a conservative screen, not a proof. It is paired with
 * `MAX_BLANK_RESPONSE`, which caps the matched input at 200 characters —
 * together they make the worst case small enough to be uninteresting rather
 * than impossible. A pattern is also matched ANCHORED against a single
 * normalised blank, never scanned across a document.
 */
export function screenBlankPattern(pattern: string): Result<string> {
  if (typeof pattern !== 'string' || pattern.trim().length === 0) {
    return fail(issue('pattern', 'required', 'a pattern must be a non-empty string'));
  }
  if (pattern.length > MAX_PATTERN_LENGTH) {
    return fail(
      issue(
        'pattern',
        'out_of_range',
        `a pattern must be at most ${MAX_PATTERN_LENGTH} characters`,
      ),
    );
  }
  if (/\\\d/.test(pattern)) {
    return fail(
      issue('pattern', 'not_allowed', 'a pattern may not use a backreference such as \\1'),
    );
  }
  if (/\(\?<[=!]/.test(pattern)) {
    return fail(issue('pattern', 'not_allowed', 'a pattern may not use look-behind'));
  }
  // A group containing an unbounded quantifier, itself quantified.
  if (/\([^)]*[*+][^)]*\)\s*[*+{]/.test(pattern)) {
    return fail(
      issue(
        'pattern',
        'not_allowed',
        'a pattern may not repeat a group that already repeats (such as "(a+)+") — ' +
          'that can take effectively forever to match',
      ),
    );
  }

  try {
    // Anchored exactly as `blankPatternMatches` will compile it, so a pattern
    // that passes here cannot fail to compile at grading time.
    new RegExp(`^(?:${pattern})$`, 'u');
  } catch {
    return fail(issue('pattern', 'invalid_type', 'that is not a valid regular expression'));
  }

  return ok(pattern);
}

/**
 * Whether a normalised response matches a blank's pattern.
 *
 * ANCHORED: the pattern must match the whole answer. An unanchored `cat` would
 * accept "concatenate", which is never what an author who typed `cat` meant.
 * The case flag follows the blank's own normalisation, and the response is
 * already normalised — so a case-insensitive blank has already been lowercased
 * and the `i` flag covers the pattern's own literals.
 *
 * Returns false rather than throwing on a bad pattern: a definition is screened
 * at authoring time, and a key that somehow reached the database malformed must
 * mark the answer wrong, not abort the grading of the whole paper.
 */
export function blankPatternMatches(
  pattern: string,
  normalisedResponse: string,
  rules: BlankNormalization,
): boolean {
  if (normalisedResponse.length > MAX_BLANK_RESPONSE) return false;
  try {
    const flags = rules.caseSensitive ? 'u' : 'iu';
    return new RegExp(`^(?:${pattern})$`, flags).test(normalisedResponse);
  } catch {
    return false;
  }
}

/**
 * Whether one typed answer satisfies one blank.
 *
 * Exported because the authoring screen uses it to show an author what their
 * own sample answer would score, and a second implementation of "is this right"
 * is the last thing this type needs.
 */
export function blankIsCorrect(
  typed: string,
  answer: BlankAnswer,
  rules: BlankNormalization,
): boolean {
  const normalised = normaliseBlankText(typed, rules);
  if (normalised === '') return false;

  for (const accepted of answer.accepted) {
    if (normaliseBlankText(accepted, rules) === normalised) return true;
  }

  if (answer.pattern !== undefined && answer.pattern !== '') {
    return blankPatternMatches(answer.pattern, normalised, rules);
  }

  return false;
}

/* ---------------------------------------------------------------------------
 * Validation
 * ------------------------------------------------------------------------- */

function validateNormalization(
  value: unknown,
  path: string,
  issues: EngineIssue[],
): BlankNormalization {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    issues.push(issue(path, 'required', 'normalisation settings are required'));
    return DEFAULT_NORMALIZATION;
  }
  const raw = value as Partial<BlankNormalization>;
  const rules: BlankNormalization = {
    trim: raw.trim ?? DEFAULT_NORMALIZATION.trim,
    caseSensitive: raw.caseSensitive ?? DEFAULT_NORMALIZATION.caseSensitive,
    collapseSpaces: raw.collapseSpaces ?? DEFAULT_NORMALIZATION.collapseSpaces,
  };
  for (const flag of ['trim', 'caseSensitive', 'collapseSpaces'] as const) {
    if (raw[flag] !== undefined && typeof raw[flag] !== 'boolean') {
      issues.push(issue(`${path}.${flag}`, 'invalid_type', `${flag} must be true or false`));
    }
  }
  return rules;
}

/** Validates the payload alone — the shape both authoring and delivery need. */
export function validateFillInBlankPayload(
  payload: unknown,
  path = 'payload',
): Result<FillInBlankPayload> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];
  const raw = (payload as { blanks?: unknown }).blanks;

  if (!Array.isArray(raw)) {
    return fail(issue(`${path}.blanks`, 'required', 'payload.blanks must be an array'));
  }
  if (raw.length < MIN_BLANKS) {
    issues.push(issue(`${path}.blanks`, 'out_of_range', 'at least one blank is required'));
  }
  if (raw.length > MAX_BLANKS) {
    issues.push(
      issue(`${path}.blanks`, 'out_of_range', `at most ${MAX_BLANKS} blanks are allowed`),
    );
  }

  const seen = new Set<string>();
  const blanks: BlankSpec[] = [];

  raw.forEach((entry, index) => {
    const at = `${path}.blanks.${index}`;
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      issues.push(issue(at, 'invalid_type', 'a blank must be an object'));
      return;
    }
    const { id, label, weight, normalization } = entry as {
      id?: unknown;
      label?: unknown;
      weight?: unknown;
      normalization?: unknown;
    };

    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(issue(`${at}.id`, 'required', 'blank id is required'));
      return;
    }
    if (seen.has(id)) {
      issues.push(issue(`${at}.id`, 'duplicate', `duplicate blank id "${id}"`));
      return;
    }
    seen.add(id);

    if (label !== undefined && label !== null) {
      if (typeof label !== 'string') {
        issues.push(issue(`${at}.label`, 'invalid_type', 'label must be a string'));
      } else if (label.trim().length > MAX_BLANK_LABEL) {
        issues.push(
          issue(`${at}.label`, 'out_of_range', `label must be at most ${MAX_BLANK_LABEL} characters`),
        );
      }
    }

    // A weight of 0 would make the blank unscoreable while still being asked —
    // a question worth nothing, which is an authoring mistake, not a design.
    let resolvedWeight = 1;
    if (weight !== undefined && weight !== null) {
      if (!isFiniteNumber(weight) || weight <= 0) {
        issues.push(issue(`${at}.weight`, 'out_of_range', 'weight must be greater than 0'));
      } else {
        resolvedWeight = weight;
      }
    }

    const rules = validateNormalization(normalization, `${at}.normalization`, issues);

    blanks.push({
      id: id.trim(),
      ...(typeof label === 'string' && label.trim().length > 0 ? { label: label.trim() } : {}),
      weight: resolvedWeight,
      normalization: rules,
    });
  });

  const media = validateQuestionMedia(payload, mediaTargetIds(blanks), `${path}.media`);
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);
  return ok(withMedia({ blanks }, isOk(media) ? media.value : undefined));
}

export function validateFillInBlankDefinition(
  definition: FillInBlankDefinition,
): Result<FillInBlankDefinition> {
  const issues: EngineIssue[] = [];

  const stem = definition.stemRich;
  if (typeof stem !== 'string' || stem.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const payload = validateFillInBlankPayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  const blanks = isOk(payload) ? payload.value.blanks : [];

  /* --- the stem's markers must line up with the blanks ---------------------- */
  if (typeof stem === 'string' && blanks.length > 0) {
    const markers = blankMarkersIn(stem);
    const expected = blanks.length;

    const counts = new Map<number, number>();
    for (const marker of markers) counts.set(marker, (counts.get(marker) ?? 0) + 1);

    for (const [marker, count] of [...counts].sort((a, b) => a[0] - b[0])) {
      if (marker < 1 || marker > expected) {
        issues.push(
          issue(
            'stemRich',
            'inconsistent',
            `the stem has a marker ${blankMarker(marker)} but this question has ${expected} ` +
              `blank${expected === 1 ? '' : 's'}`,
          ),
        );
      } else if (count > 1) {
        issues.push(
          issue(
            'stemRich',
            'duplicate',
            `the stem uses ${blankMarker(marker)} ${count} times; each blank appears once`,
          ),
        );
      }
    }

    const missing: number[] = [];
    for (let index = 1; index <= expected; index += 1) {
      if (!counts.has(index)) missing.push(index);
    }
    if (missing.length > 0) {
      issues.push(
        issue(
          'stemRich',
          'inconsistent',
          `the stem is missing ${missing.map(blankMarker).join(', ')} — every blank must appear ` +
            'in the sentence',
        ),
      );
    }
  }

  /* --- the answer key ------------------------------------------------------- */
  const key = definition.answerKey as FillInBlankKey | undefined;
  const keyBlanks = key?.blanks;

  if (!Array.isArray(keyBlanks)) {
    issues.push(issue('answerKey.blanks', 'required', 'answerKey.blanks must be an array'));
  } else {
    if (blanks.length > 0 && keyBlanks.length !== blanks.length) {
      issues.push(
        issue(
          'answerKey.blanks',
          'inconsistent',
          `the answer key has ${keyBlanks.length} entr${keyBlanks.length === 1 ? 'y' : 'ies'} ` +
            `for ${blanks.length} blank${blanks.length === 1 ? '' : 's'}`,
        ),
      );
    }

    const blankIds = new Set(blanks.map((blank) => blank.id));
    const keyed = new Set<string>();

    keyBlanks.forEach((entry, index) => {
      const at = `answerKey.blanks.${index}`;
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        issues.push(issue(at, 'invalid_type', 'an answer entry must be an object'));
        return;
      }
      const { id, accepted, pattern } = entry as {
        id?: unknown;
        accepted?: unknown;
        pattern?: unknown;
      };

      if (typeof id !== 'string' || id.trim().length === 0) {
        issues.push(issue(`${at}.id`, 'required', 'answer entry id is required'));
        return;
      }
      if (blanks.length > 0 && !blankIds.has(id)) {
        issues.push(
          issue(`${at}.id`, 'inconsistent', `"${id}" is not one of this question's blanks`),
        );
        return;
      }
      if (keyed.has(id)) {
        issues.push(issue(`${at}.id`, 'duplicate', `blank "${id}" is answered twice`));
        return;
      }
      keyed.add(id);

      const hasPattern = typeof pattern === 'string' && pattern.trim().length > 0;

      if (!Array.isArray(accepted)) {
        issues.push(issue(`${at}.accepted`, 'required', 'accepted must be an array'));
      } else {
        const cleaned = accepted.filter(
          (value): value is string => typeof value === 'string' && value.trim().length > 0,
        );
        if (cleaned.length !== accepted.length) {
          issues.push(
            issue(`${at}.accepted`, 'invalid_type', 'every accepted answer must be a non-empty string'),
          );
        }
        // A blank with neither a list nor a pattern accepts nothing at all —
        // every candidate loses the mark and no error is ever raised. That is
        // the "flag, never guess" rule (Pass 6) pointed at an empty key.
        if (cleaned.length === 0 && !hasPattern) {
          issues.push(
            issue(
              `${at}.accepted`,
              'required',
              'give at least one accepted answer, or a pattern — a blank that accepts nothing ' +
                'can never be answered correctly',
            ),
          );
        }
        if (cleaned.length > MAX_ACCEPTED_PER_BLANK) {
          issues.push(
            issue(
              `${at}.accepted`,
              'out_of_range',
              `at most ${MAX_ACCEPTED_PER_BLANK} accepted answers per blank`,
            ),
          );
        }
        for (const value of cleaned) {
          if (value.length > MAX_ACCEPTED_LENGTH) {
            issues.push(
              issue(
                `${at}.accepted`,
                'out_of_range',
                `an accepted answer must be at most ${MAX_ACCEPTED_LENGTH} characters`,
              ),
            );
            break;
          }
        }

        /*
          Two accepted answers that normalise to the same string are not an
          error — "Paris" and "paris" on a case-insensitive blank is a
          reasonable thing for an author to type — but they are worth saying,
          because an author who wrote them probably believed the blank was
          case-sensitive.
        */
        const blank = blanks.find((candidate) => candidate.id === id);
        if (blank !== undefined) {
          const normalised = new Set<string>();
          for (const value of cleaned) {
            const form = normaliseBlankText(value, blank.normalization);
            if (normalised.has(form)) {
              issues.push(
                issue(
                  `${at}.accepted`,
                  'duplicate',
                  `"${value}" is already accepted by this blank once its normalisation is applied`,
                ),
              );
              break;
            }
            normalised.add(form);
          }
        }
      }

      if (pattern !== undefined && pattern !== null && pattern !== '') {
        if (typeof pattern !== 'string') {
          issues.push(issue(`${at}.pattern`, 'invalid_type', 'pattern must be a string'));
        } else {
          const screened = screenBlankPattern(pattern);
          if (!isOk(screened)) {
            issues.push(
              ...screened.errors.map((error) => issue(`${at}.pattern`, error.code, error.message)),
            );
          }
        }
      }
    });

    for (const blank of blanks) {
      if (!keyed.has(blank.id)) {
        issues.push(
          issue(
            'answerKey.blanks',
            'inconsistent',
            `blank "${blank.id}" has no accepted answers`,
          ),
        );
      }
    }
  }

  const policy = validatePolicy(
    {
      maxMarks: definition.defaultMarks,
      negativeMarks: definition.negativeMarks,
      partialCredit: 'none',
    },
    'marks',
  );
  if (!isOk(policy)) {
    issues.push(
      ...policy.errors.map((e) =>
        issue(
          e.path.replace('marks.maxMarks', 'defaultMarks').replace('marks.', ''),
          e.code,
          e.message,
        ),
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

/* ---------------------------------------------------------------------------
 * Delivery
 * ------------------------------------------------------------------------- */

export function toFillInBlankCandidatePayload(
  version: FillInBlankVersion,
): Result<CandidateView<FillInBlankPayload>> {
  const payload = validateFillInBlankPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  /*
    Rebuilt field by field rather than spread.

    `accepted` and `pattern` belong to the answer key and are never in a
    well-formed payload — but a payload is JSONB, and a hand-edited row or a
    future import could put anything in one. Listing the four fields a blank is
    allowed to show a candidate means an unknown key cannot travel, whatever
    put it there. The Pass 12 lesson about leak assertions applies: this is the
    code the leak test is pointed at.
  */
  const blanks = payload.value.blanks.map((blank) => ({
    id: blank.id,
    ...(blank.label === undefined ? {} : { label: blank.label }),
    weight: blank.weight,
    normalization: {
      trim: blank.normalization.trim,
      caseSensitive: blank.normalization.caseSensitive,
      collapseSpaces: blank.normalization.collapseSpaces,
    },
  }));

  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: withMedia({ blanks }, payload.value.media),
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateFillInBlankResponse(value: unknown): Result<FillInBlankValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const raw = (value as { blanks?: unknown }).blanks;
  if (raw === null || raw === undefined) return ok(null);

  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return fail(issue('value.blanks', 'invalid_type', 'value.blanks must be an object'));
  }

  const blanks: Record<string, string> = {};

  for (const [id, typed] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof typed !== 'string') {
      return fail(issue(`value.blanks.${id}`, 'invalid_type', 'an answer must be text'));
    }
    if (typed.length > MAX_BLANK_RESPONSE) {
      return fail(
        issue(
          `value.blanks.${id}`,
          'out_of_range',
          `an answer must be at most ${MAX_BLANK_RESPONSE} characters`,
        ),
      );
    }
    blanks[id] = typed;
  }

  /*
    Every blank cleared is UNANSWERED, not an empty set of answers.

    A candidate who types into a blank and then deletes it has cleared their
    answer, and the runner sends that clearing explicitly (the Pass 7 rule that
    a cleared answer is a saved act). Collapsing it to null here is what makes
    the "unanswered scores 0, never a penalty" guarantee hold for the gesture a
    candidate actually makes.
  */
  const anyTyped = Object.values(blanks).some((typed) => typed.trim().length > 0);
  if (!anyTyped) return ok(null);

  return ok({ blanks });
}

export function gradeFillInBlank(
  value: FillInBlankValue,
  answerKey: FillInBlankKey,
  policy: ScoringPolicy,
  payload?: FillInBlankPayload,
): number {
  if (value === null) return 0;

  const blanks = payload?.blanks ?? [];
  const keyed = new Map((answerKey?.blanks ?? []).map((entry) => [entry.id, entry]));

  /*
    No blanks in the payload means the item cannot be scored against anything.
    Returning 0 rather than full marks is the Pass 12 rule: a missing input is
    never a reason to award a mark that was not earned.
  */
  if (blanks.length === 0) return 0;

  let totalWeight = 0;
  let correctWeight = 0;
  let wrongWeight = 0;

  for (const blank of blanks) {
    totalWeight += blank.weight;

    const typed = value.blanks[blank.id] ?? '';
    const normalised = normaliseBlankText(typed, blank.normalization);
    // Left empty: counts towards neither credit nor penalty.
    if (normalised === '') continue;

    const answer = keyed.get(blank.id);
    if (answer !== undefined && blankIsCorrect(typed, answer, blank.normalization)) {
      correctWeight += blank.weight;
    } else {
      wrongWeight += blank.weight;
    }
  }

  if (totalWeight <= 0) return 0;
  // Nothing survived normalisation — whitespace only, in every blank.
  if (correctWeight === 0 && wrongWeight === 0) return 0;

  return scoreFromCredit(policy, correctWeight / totalWeight, wrongWeight / totalWeight);
}

export const fillInBlankHandler: QuestionTypeHandler<
  FillInBlankPayload,
  FillInBlankValue,
  FillInBlankKey,
  FillInBlankPayload
> = {
  manual: false,
  key: 'fill_in_blank',
  validateDefinition: (definition) => validateFillInBlankDefinition(definition),
  toCandidatePayload: (version) => toFillInBlankCandidatePayload(version),
  validateResponse: validateFillInBlankResponse,
  // The blanks and their normalisation live in the payload, so grading needs it
  // passed alongside the key — the same shape numeric's tolerance uses.
  grade: (value, answerKey, policy, payload) =>
    gradeFillInBlank(value, answerKey, policy, payload),
  toQtiExport: (version) => fillInBlankQtiExport(version),
};
