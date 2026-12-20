import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import { createRng, deriveSeed } from '../draw/rng';
import { canonicalise, shuffle } from '../draw/select';
import type {
  CandidatePresentation,
  CandidateView,
  MatchEntry,
  MatchPair,
  MatchingKey,
  MatchingPayload,
  MatchingValue,
  QuestionDefinition,
  QuestionTypeHandler,
  QuestionVersionLike,
  ScoringPolicy,
} from '../types';
import {
  mediaTargetIds,
  scoreFromCredit,
  validateEntryList,
  validatePolicy,
  validateQuestionMedia,
  withMedia,
} from './shared';
import { matchingQtiExport } from './qti-fragments';

/**
 * matching — pair each prompt with a target.
 *
 * ## The item
 *
 * `payload.prompts` is the left-hand column, `payload.targets` the right-hand
 * one, and `answerKey.pairs` says which target answers which prompt — exactly
 * one entry per prompt, no more and no fewer. Targets may outnumber prompts
 * (unused distractors are what stop the last pairing being free) and one target
 * may answer several prompts, because "which of these three reactions are
 * exothermic" is a legitimate matching item. What is NOT allowed is a prompt
 * with no answer or two answers: that is not a question, it is a defect.
 *
 * ## Scoring
 *
 * Let N be the number of prompts, `c` the prompts paired correctly and `w` the
 * prompts paired incorrectly. A prompt the candidate left alone counts in
 * neither.
 *
 *   'none'                  all-or-nothing
 *     nothing paired     →  0
 *     c === N            → +maxMarks
 *     otherwise          → −negativeMarks
 *
 *   'partial'               per correct pair, no penalty
 *     nothing paired     →  0
 *     otherwise          → +maxMarks × c / N
 *
 *   'partial_with_penalty'  per correct pair, penalty per wrong pair
 *     nothing paired     →  0
 *     otherwise          → +maxMarks × c / N − negativeMarks × w / N
 *
 * Note what `partial` does NOT do: a wrong pair does not forfeit the credit
 * earned elsewhere. mcq_multi's `partial` does forfeit, and the difference is
 * deliberate. Ticking a wrong box in a multi-select is an extra CLAIM — the
 * candidate asserts one more thing than the paper asked for, and the JEE-style
 * scheme punishes over-claiming. A matching item has a fixed number of answers
 * and the candidate must give all of them; getting the third pair wrong is not
 * an extra claim, it is one of N questions answered wrongly, and the
 * conventional mark scheme for "match the following, 1 mark each" gives credit
 * for the ones that are right. `partial_with_penalty` is there for the exam that
 * wants to discourage guessing anyway.
 *
 * ## Presentation
 *
 * Both columns are shuffled per attempt, from the attempt's seed, through the
 * same Pass 2 Fisher–Yates the paper composer uses. Targets must be shuffled or
 * the answer is "pair them off down the page"; prompts are shuffled too so two
 * candidates side by side cannot read each other's answers positionally.
 */

export type MatchingDefinition = QuestionDefinition<MatchingPayload, MatchingKey>;
export type MatchingVersion = QuestionVersionLike<MatchingPayload, MatchingKey>;

export const MIN_MATCH_PROMPTS = 2;
export const MAX_MATCH_PROMPTS = 20;
export const MAX_MATCH_TARGETS = 20;

/** Validates the payload alone — the shape both authoring and delivery need. */
export function validateMatchingPayload(
  payload: unknown,
  path = 'payload',
): Result<MatchingPayload> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return fail(issue(path, 'invalid_type', 'payload must be an object'));
  }

  const issues: EngineIssue[] = [];

  const prompts = validateEntryList((payload as MatchingPayload).prompts, `${path}.prompts`, {
    min: MIN_MATCH_PROMPTS,
    max: MAX_MATCH_PROMPTS,
  });
  if (!isOk(prompts)) issues.push(...prompts.errors);

  const targets = validateEntryList((payload as MatchingPayload).targets, `${path}.targets`, {
    min: 2,
    max: MAX_MATCH_TARGETS,
  });
  if (!isOk(targets)) issues.push(...targets.errors);

  // An id shared between the two columns would make a pair ambiguous to read in
  // the audit trail and in the review screen, where both sides are printed.
  if (isOk(prompts) && isOk(targets)) {
    const promptIds = new Set(prompts.value.map((entry) => entry.id));
    for (const target of targets.value) {
      if (promptIds.has(target.id)) {
        issues.push(
          issue(
            `${path}.targets`,
            'duplicate',
            `"${target.id}" is used as both a prompt id and a target id`,
          ),
        );
      }
    }
    if (targets.value.length < prompts.value.length) {
      issues.push(
        issue(
          `${path}.targets`,
          'inconsistent',
          'there must be at least as many targets as prompts',
        ),
      );
    }
  }

  const media = validateQuestionMedia(
    payload,
    mediaTargetIds(isOk(prompts) ? prompts.value : [], isOk(targets) ? targets.value : []),
    `${path}.media`,
  );
  if (!isOk(media)) issues.push(...media.errors);

  if (issues.length > 0) return fail(...issues);
  if (!isOk(prompts) || !isOk(targets) || !isOk(media)) {
    return fail(issue(path, 'invalid_type', 'payload could not be read'));
  }

  return ok(
    withMedia({ prompts: prompts.value, targets: targets.value }, media.value) as MatchingPayload,
  );
}

export function validateMatchingDefinition(
  definition: MatchingDefinition,
): Result<MatchingDefinition> {
  const issues: EngineIssue[] = [];

  const payload = validateMatchingPayload(definition.payload);
  if (!isOk(payload)) issues.push(...payload.errors);

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const pairs = (definition.answerKey as MatchingKey | undefined)?.pairs;

  if (!Array.isArray(pairs)) {
    issues.push(issue('answerKey.pairs', 'required', 'answerKey.pairs must be an array'));
  } else if (isOk(payload)) {
    const promptIds = new Set(payload.value.prompts.map((entry) => entry.id));
    const targetIds = new Set(payload.value.targets.map((entry) => entry.id));
    const answered = new Set<string>();

    pairs.forEach((raw, index) => {
      const at = `answerKey.pairs.${index}`;
      if (typeof raw !== 'object' || raw === null) {
        issues.push(issue(at, 'invalid_type', 'a pair must be an object'));
        return;
      }
      const { promptId, targetId } = raw as { promptId?: unknown; targetId?: unknown };

      if (typeof promptId !== 'string' || !promptIds.has(promptId)) {
        issues.push(
          issue(`${at}.promptId`, 'inconsistent', `"${String(promptId)}" is not one of the prompts`),
        );
        return;
      }
      if (typeof targetId !== 'string' || !targetIds.has(targetId)) {
        issues.push(
          issue(`${at}.targetId`, 'inconsistent', `"${String(targetId)}" is not one of the targets`),
        );
        return;
      }
      if (answered.has(promptId)) {
        issues.push(
          issue(`${at}.promptId`, 'duplicate', `prompt "${promptId}" is answered twice`),
        );
        return;
      }
      answered.add(promptId);
    });

    for (const id of promptIds) {
      if (!answered.has(id)) {
        issues.push(
          issue('answerKey.pairs', 'required', `prompt "${id}" has no answer in the key`),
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

/**
 * Shuffles one column from the attempt's seed.
 *
 * Canonicalised by id before shuffling, like every other seeded decision in the
 * engine (lib/engine/draw/select.ts): the order the database or the author
 * happened to supply must not influence the result, or reproducing a paper from
 * its seed would only work by luck.
 */
function present(entries: readonly MatchEntry[], seed: string, label: string): MatchEntry[] {
  const keyed = entries.map((entry) => ({ key: entry.id, entry }));
  return shuffle(canonicalise(keyed), createRng(deriveSeed(seed, label))).map((k) => k.entry);
}

export function toMatchingCandidatePayload(
  version: MatchingVersion,
  presentation?: CandidatePresentation,
): Result<CandidateView<MatchingPayload>> {
  const payload = validateMatchingPayload(version.payload);
  if (!isOk(payload)) return fail(...payload.errors);

  const seed = presentation?.seed;
  const shuffling = presentation?.shuffle === true && seed !== undefined && seed !== null;
  const seedKey = String(seed);

  const prompts = shuffling
    ? present(payload.value.prompts, seedKey, `prompts:${version.id}`)
    : [...payload.value.prompts];
  const targets = shuffling
    ? present(payload.value.targets, seedKey, `targets:${version.id}`)
    : [...payload.value.targets];

  // Built field by field from a key-free type: there is no path by which
  // answerKey can travel to the candidate.
  return ok({
    questionVersionId: version.id,
    type: version.type,
    stemRich: version.stemRich,
    payload: withMedia({ prompts, targets }, payload.value.media),
    maxMarks: version.defaultMarks,
    negativeMarks: version.negativeMarks,
  });
}

export function validateMatchingResponse(value: unknown): Result<MatchingValue> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const pairs = (value as { pairs?: unknown }).pairs;
  if (pairs === null || pairs === undefined) return ok(null);

  if (!Array.isArray(pairs)) {
    return fail(issue('value.pairs', 'invalid_type', 'pairs must be an array'));
  }

  const issues: EngineIssue[] = [];
  const seen = new Set<string>();
  const cleaned: MatchPair[] = [];

  pairs.forEach((raw, index) => {
    const at = `value.pairs.${index}`;
    if (typeof raw !== 'object' || raw === null) {
      issues.push(issue(at, 'invalid_type', 'a pair must be an object'));
      return;
    }
    const { promptId, targetId } = raw as { promptId?: unknown; targetId?: unknown };

    if (typeof promptId !== 'string' || promptId.trim().length === 0) {
      issues.push(issue(`${at}.promptId`, 'invalid_type', 'promptId must be a prompt id'));
      return;
    }
    // Clearing one row of a matching grid arrives as an empty target, which is
    // the same as never having answered that row.
    if (targetId === null || targetId === undefined || targetId === '') return;

    if (typeof targetId !== 'string') {
      issues.push(issue(`${at}.targetId`, 'invalid_type', 'targetId must be a target id'));
      return;
    }
    if (seen.has(promptId)) {
      issues.push(issue(`${at}.promptId`, 'duplicate', `prompt "${promptId}" is paired twice`));
      return;
    }
    seen.add(promptId);
    cleaned.push({ promptId, targetId });
  });

  if (issues.length > 0) return fail(...issues);

  // Clearing every row is the same as not answering.
  if (cleaned.length === 0) return ok(null);

  return ok({ pairs: cleaned });
}

export function gradeMatching(
  value: MatchingValue,
  answerKey: MatchingKey,
  policy: ScoringPolicy,
): number {
  if (value === null || value.pairs.length === 0) return 0;

  const key = new Map(answerKey.pairs.map((pair) => [pair.promptId, pair.targetId]));
  const total = key.size;
  if (total === 0) return 0;

  let correct = 0;
  let wrong = 0;

  for (const pair of value.pairs) {
    const expected = key.get(pair.promptId);
    // A prompt id the paper never contained is not a prompt answered wrongly —
    // it is noise, and must not cost a mark under the penalty policy.
    if (expected === undefined) continue;
    if (expected === pair.targetId) correct += 1;
    else wrong += 1;
  }

  return scoreFromCredit(policy, correct / total, wrong / total);
}

export const matchingHandler: QuestionTypeHandler<
  MatchingPayload,
  MatchingValue,
  MatchingKey,
  MatchingPayload
> = {
  manual: false,
  key: 'matching',
  validateDefinition: (definition) => validateMatchingDefinition(definition),
  toCandidatePayload: (version, presentation) =>
    toMatchingCandidatePayload(version, presentation),
  validateResponse: validateMatchingResponse,
  grade: gradeMatching,
  toQtiExport: (version) => matchingQtiExport(version),
};
