import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type {
  CandidateView,
  ChoicePayload,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  ScoringPolicy,
  SingleChoiceKey,
  SingleChoiceValue,
} from '../types';
import {
  applyOptionOrder,
  fullMarks,
  penalty,
  validateChoicePayload,
  validatePolicy,
} from './shared';
import { choiceQtiExport } from './qti-fragments';

/**
 * mcq_single — exactly one correct option.
 *
 * Scoring:
 *   unanswered           →  0            (never penalised)
 *   correct option       → +maxMarks
 *   any other option     → −negativeMarks
 */

export type McqSingleDefinition = QuestionDefinition<ChoicePayload, SingleChoiceKey>;
export type McqSingleVersion = QuestionVersionLike<ChoicePayload, SingleChoiceKey>;

export function validateSingleChoiceDefinition(
  definition: McqSingleDefinition,
  { minOptions = 2, maxOptions = 26 }: { minOptions?: number; maxOptions?: number } = {},
): Result<McqSingleDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validateChoicePayload(definition.payload, 'payload', {
    min: minOptions,
    max: maxOptions,
  });
  if (!isOk(payload)) issues.push(...payload.errors);

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const key = definition.answerKey as SingleChoiceKey | undefined;
  const correctOptionId = key?.correctOptionId;

  if (typeof correctOptionId !== 'string' || correctOptionId.trim().length === 0) {
    issues.push(issue('answerKey.correctOptionId', 'required', 'an answer key is required'));
  } else if (isOk(payload)) {
    const known = payload.value.options.some((option) => option.id === correctOptionId);
    if (!known) {
      issues.push(
        issue(
          'answerKey.correctOptionId',
          'inconsistent',
          `answer key "${correctOptionId}" is not one of the options`,
        ),
      );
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
        issue(e.path.replace('marks.maxMarks', 'defaultMarks').replace('marks.', ''), e.code, e.message),
      ),
    );
  }

  if (issues.length > 0) return fail(...issues);
  return ok(definition);
}

export function toSingleChoiceCandidatePayload(
  version: McqSingleVersion,
  optionOrder?: readonly number[],
): Result<CandidateView<ChoicePayload>> {
  const payload = validateChoicePayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  const ordered = applyOptionOrder(payload.value.options, optionOrder);
  if (!isOk(ordered)) return fail(...ordered.errors);

  // The returned object is built field by field from a key-free type, so there
  // is no path by which answerKey can travel to the candidate.
  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: { options: ordered.value },
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateSingleChoiceResponse(value: unknown): Result<SingleChoiceValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const selected = (value as { selectedOptionId?: unknown }).selectedOptionId;

  // An explicitly cleared answer is the same as never answering.
  if (selected === null || selected === undefined) return ok(null);

  if (typeof selected !== 'string' || selected.trim().length === 0) {
    return fail(issue('value.selectedOptionId', 'invalid_type', 'selectedOptionId must be a string'));
  }

  return ok({ selectedOptionId: selected });
}

export function gradeSingleChoice(
  value: SingleChoiceValue,
  answerKey: SingleChoiceKey,
  policy: ScoringPolicy,
): number {
  if (value === null) return 0;
  // An option id the paper never contained is simply not the correct one.
  return value.selectedOptionId === answerKey.correctOptionId
    ? fullMarks(policy)
    : penalty(policy);
}

export const mcqSingleHandler: QuestionTypeHandler<
  ChoicePayload,
  SingleChoiceValue,
  SingleChoiceKey,
  ChoicePayload
> = {
  manual: false,
  key: 'mcq_single',
  validateDefinition: (definition) => validateSingleChoiceDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toSingleChoiceCandidatePayload(version, presentation?.optionOrder),
  validateResponse: validateSingleChoiceResponse,
  grade: gradeSingleChoice,
  toQtiExport: (version) => choiceQtiExport(version),
};
