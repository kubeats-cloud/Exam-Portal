import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import { NEEDS_MANUAL } from '../types';
import type {
  CandidatePresentation,
  CandidateView,
  EssayPayload,
  EssayValue,
  NoAnswerKey,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  Score,
} from '../types';
import { mediaTargetIds, validateQuestionMedia, withMedia } from './shared';
import { validateManualDefinition } from './manual';
import { manualQtiExport } from './qti-fragments';

/**
 * essay — a written answer, marked by a human against a rubric (Pass 8).
 *
 * ## The item
 *
 * ```
 * payload   { wordLimit?, minWords?, rows?, media? }
 * answerKey {}                      // there isn't one
 * response  { text: string } | null
 * ```
 *
 * The rubric is NOT in the payload. It lives in `question_versions.rubric_jsonb`,
 * which has no select grant for `authenticated` — the same mechanism that
 * protects `answer_key_jsonb`, for the same reason: a rubric enumerates what a
 * good answer contains, so a candidate who could read it would have most of the
 * answer. `toCandidatePayload` therefore cannot leak one, because it is never
 * handed one.
 *
 * ## The word limit is ADVISORY
 *
 * `wordLimit` is shown to the candidate and counted live by the runner, and the
 * engine refuses nothing for exceeding it. That is deliberate. A hard cutoff
 * mid-sentence at the moment of submission is the "lost answer" trap §10 exists
 * to prevent, and an over-long answer is a marking decision — the rubric can say
 * "answers beyond 500 words lose a mark for concision" and a human can apply it.
 * What the engine does do is RECORD the count, so a marker is told.
 *
 * ## Grading
 *
 * `grade()` returns NEEDS_MANUAL for every input, including an empty answer. A
 * machine deciding a blank essay scores nothing sounds harmless right up until
 * the blank was a save that never completed.
 */

export const MAX_ESSAY_CHARS = 50_000;
export const MAX_WORD_LIMIT = 10_000;

export type EssayDefinition = QuestionDefinition<EssayPayload, NoAnswerKey>;
export type EssayVersion = QuestionVersionLike<EssayPayload, NoAnswerKey>;

/**
 * Counts words the way a candidate counts them.
 *
 * Whitespace-separated runs containing at least one letter or digit, so
 * punctuation on its own is not a word and a hyphenated compound is one. It will
 * not agree with every word processor to the last token and does not need to —
 * it needs to be the SAME count in the runner, in the marker's view and in the
 * stored trace, which it is because there is one implementation.
 */
export function countWords(text: string): number {
  if (typeof text !== 'string') return 0;
  const tokens = text.trim().split(/\s+/);
  return tokens.filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
}

export function validateEssayPayload(payload: unknown, path = 'payload'): Result<EssayPayload> {
  if (payload === null || payload === undefined) return ok({});
  if (typeof payload !== 'object' || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];
  const { wordLimit, minWords, rows } = payload as EssayPayload;

  const whole = (value: unknown, max: number): boolean =>
    typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;

  if (wordLimit !== undefined && !whole(wordLimit, MAX_WORD_LIMIT)) {
    issues.push(
      issue(`${path}.wordLimit`, 'out_of_range', `wordLimit must be 1…${MAX_WORD_LIMIT}`),
    );
  }
  if (minWords !== undefined && !whole(minWords, MAX_WORD_LIMIT)) {
    issues.push(issue(`${path}.minWords`, 'out_of_range', `minWords must be 1…${MAX_WORD_LIMIT}`));
  }
  if (
    typeof wordLimit === 'number' &&
    typeof minWords === 'number' &&
    minWords > wordLimit
  ) {
    issues.push(
      issue(`${path}.minWords`, 'inconsistent', 'minWords cannot exceed wordLimit'),
    );
  }
  if (rows !== undefined && !whole(rows, 60)) {
    issues.push(issue(`${path}.rows`, 'out_of_range', 'rows must be 1…60'));
  }

  const media = validateQuestionMedia(payload, mediaTargetIds(), `${path}.media`);
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);

  return ok(
    withMedia(
      {
        ...(wordLimit === undefined ? {} : { wordLimit }),
        ...(minWords === undefined ? {} : { minWords }),
        ...(rows === undefined ? {} : { rows }),
      },
      isOk(media) ? media.value : undefined,
    ) as EssayPayload,
  );
}

export function validateEssayDefinition(definition: EssayDefinition): Result<EssayDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validateEssayPayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  const manual = validateManualDefinition(definition);
  if (!isOk(manual)) issues.push(...manual.errors);

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

export function toEssayCandidatePayload(
  version: EssayVersion,
  _presentation?: CandidatePresentation,
): Result<CandidateView<EssayPayload>> {
  const payload = validateEssayPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  // Built field by field from the validated payload, which has no rubric field
  // to carry even if one had somehow been stored there.
  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: payload.value,
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateEssayResponse(value: unknown): Result<EssayValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const text = (value as { text?: unknown }).text;
  if (text === null || text === undefined) return ok(null);

  if (typeof text !== 'string') {
    return fail(issue('value.text', 'invalid_type', 'the answer must be text'));
  }
  if (text.length > MAX_ESSAY_CHARS) {
    return fail(
      issue(
        'value.text',
        'out_of_range',
        `an answer may be at most ${MAX_ESSAY_CHARS} characters`,
      ),
    );
  }

  // An empty box is unanswered, not an answer of zero words.
  if (text.trim().length === 0) return ok(null);

  return ok({ text });
}

/** Always NEEDS_MANUAL. There is no input for which a machine may decide this. */
export function gradeEssay(): Score {
  return NEEDS_MANUAL;
}

export const essayHandler: QuestionTypeHandler<EssayPayload, EssayValue, NoAnswerKey, EssayPayload> =
  {
    key: 'essay',
    manual: true,
    validateDefinition: (definition) => validateEssayDefinition(definition),
    toCandidatePayload: (version, presentation) => toEssayCandidatePayload(version, presentation),
    validateResponse: validateEssayResponse,
    grade: gradeEssay,
    toQtiExport: (version) => manualQtiExport(version as never, 'essay'),
  };
