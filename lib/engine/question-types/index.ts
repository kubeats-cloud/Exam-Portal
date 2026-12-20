import { fail, isOk, issue, ok, type Result } from '../result';
import type { QtiExportFragment } from '../qti/types';
import { QTI_UNEXPORTABLE } from '../qti/export';
import type {
  CandidatePresentation,
  CandidateView,
  QuestionTypeHandler,
  QuestionTypeKey,
  QuestionVersionLike,
  Score,
  ScoringPolicy,
} from '../types';
import { QUESTION_TYPE_KEYS } from '../types';
import { mcqSingleHandler } from './mcq-single';
import { mcqMultiHandler } from './mcq-multi';
import { trueFalseHandler } from './true-false';
import { numericHandler } from './numeric';
import { matchingHandler } from './matching';
import { orderingHandler } from './ordering';
import { essayHandler } from './essay';
import { fileUploadHandler, photoUploadHandler } from './artifact-answers';
import { codingHandler } from './coding';
import { fillInBlankHandler } from './fill-in-blank';

export * from './shared';
export * from './mcq-single';
export * from './mcq-multi';
export * from './true-false';
export * from './numeric';
export * from './matching';
export * from './ordering';
export * from './manual';
export * from './essay';
export * from './artifact-answers';
export * from './coding';
export * from './fill-in-blank';
export * from './qti-fragments';

/**
 * The question-type registry (docs/BUILD-SPEC.md §7). New exam types extend the
 * platform by adding a handler here — the engine itself never changes.
 *
 * Everything in this folder is pure: no I/O, no clock, no randomness. The guard
 * in lib/engine/__tests__/purity.test.ts enforces that mechanically.
 */

/* eslint-disable @typescript-eslint/no-explicit-any -- the registry is heterogeneous
   by design: each handler has its own Payload/Value/Key triple, and the lookup
   returns a handler whose concrete types are only known to its caller. The typed
   per-handler exports above are what application code should normally use. */
type RegisteredHandler = QuestionTypeHandler<any, any, any, any>;

export const QUESTION_TYPES: Readonly<Record<QuestionTypeKey, RegisteredHandler>> = Object.freeze({
  mcq_single: mcqSingleHandler,
  mcq_multi: mcqMultiHandler,
  true_false: trueFalseHandler,
  numeric: numericHandler,
  matching: matchingHandler,
  ordering: orderingHandler,
  essay: essayHandler,
  file_upload: fileUploadHandler,
  photo_upload: photoUploadHandler,
  coding: codingHandler,
  fill_in_blank: fillInBlankHandler,
});
/* eslint-enable @typescript-eslint/no-explicit-any */

export function isQuestionTypeKey(key: unknown): key is QuestionTypeKey {
  return typeof key === 'string' && (QUESTION_TYPE_KEYS as readonly string[]).includes(key);
}

export function getHandler(key: QuestionTypeKey): RegisteredHandler {
  return QUESTION_TYPES[key];
}

/** Every registered type a human must mark (Pass 8). */
export function manualQuestionTypes(): QuestionTypeKey[] {
  return (QUESTION_TYPE_KEYS as readonly QuestionTypeKey[]).filter(
    (key) => QUESTION_TYPES[key].manual,
  );
}

/** Whether this type's marks come from a person. */
export function isManualQuestionType(key: unknown): boolean {
  return isQuestionTypeKey(key) && QUESTION_TYPES[key].manual;
}

/** Looks a handler up from untrusted input. */
export function resolveHandler(key: unknown): Result<RegisteredHandler> {
  if (!isQuestionTypeKey(key)) {
    return fail(
      issue(
        'type',
        'not_allowed',
        `unknown question type "${String(key)}"; expected one of: ${QUESTION_TYPE_KEYS.join(', ')}`,
      ),
    );
  }
  return ok(QUESTION_TYPES[key]);
}

/** The scoring policy implied by a version, unless a section overrides it. */
export function policyFor(
  version: Pick<QuestionVersionLike<unknown, unknown>, 'defaultMarks' | 'negativeMarks'>,
  partialCredit: ScoringPolicy['partialCredit'] = 'none',
): ScoringPolicy {
  return {
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
    partialCredit,
  };
}

/**
 * Validates a definition against its own type's rules. The single entry point
 * used by the XLSX import and by any authoring endpoint.
 */
export function validateDefinition(definition: {
  type: unknown;
  stemRich: string;
  payload: unknown;
  answerKey: unknown;
  defaultMarks: number;
  negativeMarks: number;
}): Result<true> {
  const handler = resolveHandler(definition.type);
  if (!isOk(handler)) return fail(...handler.errors);

  const result = handler.value.validateDefinition(definition as never);
  if (!isOk(result)) return fail(...result.errors);
  return ok(true);
}

/**
 * Builds the candidate-facing view of a version: answer key stripped, every
 * presented list in this attempt's own order. Used by the delivery path and by
 * the authoring/import previews, which pass no presentation and so see the
 * authored order.
 */
export function toCandidatePayload(
  version: QuestionVersionLike<unknown, unknown>,
  presentation?: CandidatePresentation,
): Result<CandidateView> {
  const handler = resolveHandler(version.type);
  if (!isOk(handler)) return fail(...handler.errors);
  return handler.value.toCandidatePayload(version as never, presentation);
}

/**
 * Validates then grades a raw response against a version.
 *
 * This is the function services and the grading worker call: it dispatches by
 * type, supplies the payload that numeric grading needs, and refuses to score a
 * response that does not validate — a malformed response scores nothing rather
 * than being coerced into a guess.
 *
 * For a manually marked type the score is `NEEDS_MANUAL` (Pass 8), which is why
 * the return type is `Score` and not `number`. Callers that mean to publish a
 * mark must narrow it; `gradeAttempt()` is the one that knows how.
 */
export function gradeResponse(
  version: QuestionVersionLike<unknown, unknown>,
  rawValue: unknown,
  partialCredit: ScoringPolicy['partialCredit'] = 'none',
): Result<{ score: Score; maxMarks: number }> {
  const handler = resolveHandler(version.type);
  if (!isOk(handler)) return fail(...handler.errors);

  const value = handler.value.validateResponse(rawValue);
  if (!isOk(value)) return fail(...value.errors);

  const policy = policyFor(version, partialCredit);
  const score = handler.value.grade(value.value, version.answerKey, policy, version.payload);

  return ok({ score, maxMarks: policy.maxMarks });
}

/* ---------------------------------------------------------------------------
 * QTI export (Pass 13)
 * ------------------------------------------------------------------------- */

/**
 * The QTI fragment for one version, dispatched through the registry.
 *
 * A type whose handler does not implement `toQtiExport` is REFUSED with the
 * reason the format gives, never approximated — the Pass 12 rule that an
 * execution fault must not be scored as a zero, applied to a serialiser: an
 * item that cannot be represented must be reported as missing from the package
 * rather than written as a different question.
 */
export function qtiExportFragment(
  version: QuestionVersionLike<unknown, unknown>,
): Result<QtiExportFragment> {
  const handler = resolveHandler(version.type);
  if (!isOk(handler)) return fail(...handler.errors);

  const toQtiExport = handler.value.toQtiExport;
  if (toQtiExport === undefined) {
    return fail(
      issue(
        'type',
        'not_allowed',
        QTI_UNEXPORTABLE[version.type] ??
          `"${version.type}" questions cannot be written as QTI 2.1`,
      ),
    );
  }

  return toQtiExport.call(handler.value, version as never);
}

/** Every registered type that can be written as QTI 2.1. */
export function qtiExportableTypes(): QuestionTypeKey[] {
  return (QUESTION_TYPE_KEYS as readonly QuestionTypeKey[]).filter(
    (key) => QUESTION_TYPES[key].toQtiExport !== undefined,
  );
}
