import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type {
  CandidateView,
  NumericKey,
  NumericPayload,
  NumericValue,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  ScoringPolicy,
  ToleranceMode,
} from '../types';
import { fullMarks, isFiniteNumber, penalty, validatePolicy } from './shared';
import { numericQtiExport } from './qti-fragments';

/**
 * numeric — a free-entry number judged against a tolerance.
 *
 * Tolerance modes:
 *   'absolute'  accepted when |answer − expected| ≤ tolerance
 *   'relative'  accepted when |answer − expected| ≤ |expected| × tolerance
 *
 * Both comparisons are INCLUSIVE: a value exactly on the boundary is correct.
 * A tolerance of 0 demands an exact match, which is also what 'relative' means
 * when `expected` is 0 — there is no proportional band around zero, so an item
 * with expected = 0 should use 'absolute'. validateDefinition rejects that
 * combination rather than letting it silently become exact-match.
 *
 * Scoring:
 *   unanswered     →  0            (never penalised)
 *   within band    → +maxMarks
 *   outside band   → −negativeMarks
 *
 * Partial credit does not apply: a numeric answer is inside the band or it is not.
 */

export const TOLERANCE_MODES: readonly ToleranceMode[] = ['absolute', 'relative'];

export type NumericDefinition = QuestionDefinition<NumericPayload, NumericKey>;
export type NumericVersion = QuestionVersionLike<NumericPayload, NumericKey>;

export function validateNumericDefinition(
  definition: NumericDefinition,
): Result<NumericDefinition> {
  const issues: EngineIssue[] = [];

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const payload = definition.payload as NumericPayload | undefined;
  const tolerance = payload?.tolerance;

  let mode: ToleranceMode | undefined;
  let toleranceValue: number | undefined;

  if (typeof tolerance !== 'object' || tolerance === null) {
    issues.push(issue('payload.tolerance', 'required', 'a tolerance is required'));
  } else {
    if (!TOLERANCE_MODES.includes(tolerance.mode)) {
      issues.push(
        issue(
          'payload.tolerance.mode',
          'not_allowed',
          `tolerance mode must be one of: ${TOLERANCE_MODES.join(', ')}`,
        ),
      );
    } else {
      mode = tolerance.mode;
    }

    if (!isFiniteNumber(tolerance.value) || tolerance.value < 0) {
      issues.push(
        issue('payload.tolerance.value', 'out_of_range', 'tolerance must be 0 or greater'),
      );
    } else {
      toleranceValue = tolerance.value;
      if (mode === 'relative' && tolerance.value > 1) {
        issues.push(
          issue(
            'payload.tolerance.value',
            'out_of_range',
            'a relative tolerance is a fraction, so it must be between 0 and 1',
          ),
        );
      }
    }
  }

  if (payload?.unit !== undefined && typeof payload.unit !== 'string') {
    issues.push(issue('payload.unit', 'invalid_type', 'unit must be a string'));
  }

  const key = definition.answerKey as NumericKey | undefined;
  if (!isFiniteNumber(key?.expected)) {
    issues.push(issue('answerKey.expected', 'required', 'expected must be a finite number'));
  } else if (mode === 'relative' && key.expected === 0 && (toleranceValue ?? 0) > 0) {
    // |0| × tolerance === 0, so this would silently become an exact match.
    issues.push(
      issue(
        'payload.tolerance.mode',
        'inconsistent',
        'a relative tolerance around an expected value of 0 accepts only 0 — use an absolute tolerance',
      ),
    );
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

export function toNumericCandidatePayload(
  version: NumericVersion,
  _optionOrder?: readonly number[],
): Result<CandidateView<NumericPayload>> {
  const payload = version.payload as NumericPayload | undefined;
  if (typeof payload?.tolerance !== 'object' || payload.tolerance === null) {
    return fail(issue('payload.tolerance', 'required', 'a tolerance is required'));
  }

  // The tolerance is deliberately included: candidates are told how precise an
  // answer must be. `expected` lives in answerKey and never reaches this object.
  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: {
      tolerance: { mode: payload.tolerance.mode, value: payload.tolerance.value },
      ...(payload.unit === undefined ? {} : { unit: payload.unit }),
    },
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateNumericResponse(value: unknown): Result<NumericValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const raw = (value as { value?: unknown }).value;

  // An empty entry box is unanswered, not a zero.
  if (raw === null || raw === undefined || raw === '') return ok(null);

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.length === 0) return ok(null);
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed)) {
      return fail(issue('value.value', 'invalid_type', 'answer must be a number'));
    }
    return ok({ value: parsed });
  }

  if (!isFiniteNumber(raw)) {
    return fail(issue('value.value', 'invalid_type', 'answer must be a finite number'));
  }

  return ok({ value: raw });
}

/** True when `answer` falls inside the tolerance band around `expected`. */
export function isWithinTolerance(
  answer: number,
  expected: number,
  tolerance: { mode: ToleranceMode; value: number },
): boolean {
  if (!Number.isFinite(answer) || !Number.isFinite(expected)) return false;

  const band =
    tolerance.mode === 'absolute'
      ? Math.abs(tolerance.value)
      : Math.abs(expected) * Math.abs(tolerance.value);

  // Inclusive boundary. The epsilon absorbs binary floating-point error so that
  // a value authored as exactly on the boundary (0.1 + 0.2 vs 0.3) is accepted.
  const epsilon = Math.max(Math.abs(expected), Math.abs(answer), 1) * Number.EPSILON * 8;

  return Math.abs(answer - expected) <= band + epsilon;
}

export function gradeNumeric(
  value: NumericValue,
  answerKey: NumericKey,
  policy: ScoringPolicy,
  tolerance?: { mode: ToleranceMode; value: number },
): number {
  if (value === null) return 0;

  // Tolerance lives in the payload, so grading needs it passed alongside the key.
  // Defaulting to an exact match is the safe fallback: it never awards marks for
  // an answer the author did not intend.
  const band = tolerance ?? { mode: 'absolute' as const, value: 0 };

  return isWithinTolerance(value.value, answerKey.expected, band)
    ? fullMarks(policy)
    : penalty(policy);
}

export const numericHandler: QuestionTypeHandler<
  NumericPayload,
  NumericValue,
  NumericKey,
  NumericPayload
> = {
  manual: false,
  key: 'numeric',
  validateDefinition: (definition) => validateNumericDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toNumericCandidatePayload(version, presentation?.optionOrder),
  validateResponse: validateNumericResponse,
  // The tolerance travels in the payload, hence the fourth argument. Without a
  // payload this falls back to an exact match, which never over-awards.
  grade: (value, answerKey, policy, payload) =>
    gradeNumeric(value, answerKey, policy, payload?.tolerance),
  toQtiExport: (version) => numericQtiExport(version),
};
