import { fail, isOk, ok, type Result } from '../result';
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
  gradeSingleChoice,
  toSingleChoiceCandidatePayload,
  validateSingleChoiceDefinition,
  validateSingleChoiceResponse,
} from './mcq-single';
import { choiceQtiExport } from './qti-fragments';

/**
 * true_false — an mcq_single variant constrained to exactly two options
 * (docs/BUILD-SPEC.md §7). Grading and response shape are identical to
 * mcq_single, so they are reused rather than reimplemented: one scoring
 * code path, one set of edge cases.
 *
 * The option ids are conventionally 'true' / 'false', but the handler accepts
 * any two ids so a paper can present them in the authored language.
 */

export const TRUE_FALSE_OPTION_COUNT = 2;

export type TrueFalseDefinition = QuestionDefinition<ChoicePayload, SingleChoiceKey>;
export type TrueFalseVersion = QuestionVersionLike<ChoicePayload, SingleChoiceKey>;

/** The canonical payload, for authoring tools and the XLSX import. */
export function trueFalsePayload(
  trueText = 'True',
  falseText = 'False',
): ChoicePayload {
  return {
    options: [
      { id: 'true', text: trueText },
      { id: 'false', text: falseText },
    ],
  };
}

export function validateTrueFalseDefinition(
  definition: TrueFalseDefinition,
): Result<TrueFalseDefinition> {
  return validateSingleChoiceDefinition(definition, {
    minOptions: TRUE_FALSE_OPTION_COUNT,
    maxOptions: TRUE_FALSE_OPTION_COUNT,
  });
}

export function toTrueFalseCandidatePayload(
  version: TrueFalseVersion,
  optionOrder?: readonly number[],
): Result<CandidateView<ChoicePayload>> {
  const view = toSingleChoiceCandidatePayload(version, optionOrder);
  if (!isOk(view)) return fail(...view.errors);
  return ok(view.value);
}

export function gradeTrueFalse(
  value: SingleChoiceValue,
  answerKey: SingleChoiceKey,
  policy: ScoringPolicy,
): number {
  return gradeSingleChoice(value, answerKey, policy);
}

export const trueFalseHandler: QuestionTypeHandler<
  ChoicePayload,
  SingleChoiceValue,
  SingleChoiceKey,
  ChoicePayload
> = {
  manual: false,
  key: 'true_false',
  validateDefinition: (definition) => validateTrueFalseDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toTrueFalseCandidatePayload(version, presentation?.optionOrder),
  validateResponse: validateSingleChoiceResponse,
  grade: gradeTrueFalse,
  toQtiExport: (version) => choiceQtiExport(version),
};
