import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type {
  CandidateView,
  ChoicePayload,
  MultiChoiceKey,
  MultiChoiceValue,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  ScoringPolicy,
} from '../types';
import {
  applyOptionOrder,
  fullMarks,
  penalty,
  roundMarks,
  validateChoicePayload,
  validatePolicy,
} from './shared';
import { multiChoiceQtiExport } from './qti-fragments';

/**
 * mcq_multi — one or more correct options.
 *
 * Let C be the correct set, S the selected set, hits = |S ∩ C| and
 * wrong = |S \ C|. Scoring by policy:
 *
 *   'none'                  all-or-nothing
 *     S empty            →  0
 *     S === C            → +maxMarks
 *     otherwise          → −negativeMarks
 *
 *   'partial'               proportional credit, no penalty
 *     S empty            →  0
 *     wrong > 0          →  0            ← any incorrect pick forfeits credit
 *     S === C            → +maxMarks
 *     otherwise          → +maxMarks × hits / |C|
 *
 *   'partial_with_penalty'  proportional credit, penalty for an incorrect pick
 *     S empty            →  0
 *     wrong > 0          → −negativeMarks
 *     S === C            → +maxMarks
 *     otherwise          → +maxMarks × hits / |C|
 *
 * The two partial modes differ only in how an incorrect selection is treated.
 * Both forfeit proportional credit the moment a wrong option is chosen, which is
 * the JEE-style scheme; neither awards credit for correctly *not* selecting an
 * option. An unanswered item is never penalised under any policy.
 */

export type McqMultiDefinition = QuestionDefinition<ChoicePayload, MultiChoiceKey>;
export type McqMultiVersion = QuestionVersionLike<ChoicePayload, MultiChoiceKey>;

export function validateMultiChoiceDefinition(
  definition: McqMultiDefinition,
): Result<McqMultiDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validateChoicePayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const key = definition.answerKey as MultiChoiceKey | undefined;
  const correctIds = key?.correctOptionIds;

  if (!Array.isArray(correctIds)) {
    issues.push(
      issue('answerKey.correctOptionIds', 'required', 'correctOptionIds must be an array'),
    );
  } else {
    if (correctIds.length === 0) {
      issues.push(
        issue(
          'answerKey.correctOptionIds',
          'required',
          'at least one correct option is required',
        ),
      );
    }

    const seen = new Set<string>();
    correctIds.forEach((id, index) => {
      if (typeof id !== 'string' || id.trim().length === 0) {
        issues.push(
          issue(`answerKey.correctOptionIds.${index}`, 'invalid_type', 'must be an option id'),
        );
        return;
      }
      if (seen.has(id)) {
        issues.push(
          issue(`answerKey.correctOptionIds.${index}`, 'duplicate', `duplicate answer "${id}"`),
        );
        return;
      }
      seen.add(id);

      if (isOk(payload) && !payload.value.options.some((option) => option.id === id)) {
        issues.push(
          issue(
            `answerKey.correctOptionIds.${index}`,
            'inconsistent',
            `answer key "${id}" is not one of the options`,
          ),
        );
      }
    });

    // Marking every option correct makes the item meaningless.
    if (isOk(payload) && seen.size > 0 && seen.size === payload.value.options.length) {
      issues.push(
        issue(
          'answerKey.correctOptionIds',
          'not_allowed',
          'every option cannot be correct; leave at least one distractor',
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

export function toMultiChoiceCandidatePayload(
  version: McqMultiVersion,
  optionOrder?: readonly number[],
): Result<CandidateView<ChoicePayload>> {
  const payload = validateChoicePayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  const ordered = applyOptionOrder(payload.value.options, optionOrder);
  if (!isOk(ordered)) return fail(...ordered.errors);

  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: { options: ordered.value },
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateMultiChoiceResponse(value: unknown): Result<MultiChoiceValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const selected = (value as { selectedOptionIds?: unknown }).selectedOptionIds;
  if (selected === null || selected === undefined) return ok(null);

  if (!Array.isArray(selected)) {
    return fail(
      issue('value.selectedOptionIds', 'invalid_type', 'selectedOptionIds must be an array'),
    );
  }

  const issues: EngineIssue[] = [];
  const unique = new Set<string>();

  selected.forEach((id, index) => {
    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(
        issue(`value.selectedOptionIds.${index}`, 'invalid_type', 'must be an option id'),
      );
      return;
    }
    if (unique.has(id)) {
      issues.push(issue(`value.selectedOptionIds.${index}`, 'duplicate', `duplicate "${id}"`));
      return;
    }
    unique.add(id);
  });

  if (issues.length > 0) return fail(...issues);

  // Clearing every box is the same as not answering.
  if (unique.size === 0) return ok(null);

  return ok({ selectedOptionIds: [...unique] });
}

export function gradeMultiChoice(
  value: MultiChoiceValue,
  answerKey: MultiChoiceKey,
  policy: ScoringPolicy,
): number {
  if (value === null || value.selectedOptionIds.length === 0) return 0;

  const correct = new Set(answerKey.correctOptionIds);
  const selected = new Set(value.selectedOptionIds);

  let hits = 0;
  let wrong = 0;
  for (const id of selected) {
    if (correct.has(id)) hits += 1;
    else wrong += 1;
  }

  const isExact = wrong === 0 && hits === correct.size;

  switch (policy.partialCredit) {
    case 'none':
      return isExact ? fullMarks(policy) : penalty(policy);

    case 'partial':
      if (wrong > 0) return 0;
      if (isExact) return fullMarks(policy);
      return roundMarks((policy.maxMarks * hits) / correct.size);

    case 'partial_with_penalty':
      if (wrong > 0) return penalty(policy);
      if (isExact) return fullMarks(policy);
      return roundMarks((policy.maxMarks * hits) / correct.size);
  }
}

export const mcqMultiHandler: QuestionTypeHandler<
  ChoicePayload,
  MultiChoiceValue,
  MultiChoiceKey,
  ChoicePayload
> = {
  manual: false,
  key: 'mcq_multi',
  validateDefinition: (definition) => validateMultiChoiceDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toMultiChoiceCandidatePayload(version, presentation?.optionOrder),
  validateResponse: validateMultiChoiceResponse,
  grade: gradeMultiChoice,
  toQtiExport: (version) => multiChoiceQtiExport(version),
};
