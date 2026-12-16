import { fail, isOk, issue, ok, type EngineIssue, type Result } from '../result';
import type { NoAnswerKey, QuestionDefinition, ScoringPolicy } from '../types';
import { validatePolicy } from './shared';

/**
 * What the three manually marked types share (Pass 8).
 *
 * essay, file_upload and photo_upload differ in what the candidate produces and
 * in nothing else: none of them has an answer key, all of them refuse to award a
 * mark, and all of them are checked the same way at authoring time. Putting that
 * in one place is what stops three handlers drifting into three slightly
 * different ideas of "manually marked".
 */

export const MAX_ANSWER_ARTIFACTS = 10;

/**
 * Validates the parts of a manual definition that are not type-specific.
 *
 * The answer key must be EMPTY, and that is a real rule rather than a formality.
 * `question_versions.answer_key_jsonb` is `not null`, so a manual type has to
 * store something; storing a model answer there would put marking guidance
 * behind the Pass 1 answer-key machinery, where only `get_answer_key()` can read
 * it and the grading console cannot. Guidance belongs in the RUBRIC, which has
 * its own column, its own grant and its own reader.
 */
export function validateManualDefinition(
  definition: QuestionDefinition<unknown, unknown>,
  path = 'answerKey',
): Result<EngineIssue[]> {
  const issues: EngineIssue[] = [];

  if (typeof definition.stemRich !== 'string' || definition.stemRich.trim().length === 0) {
    issues.push(issue('stemRich', 'required', 'question stem is required'));
  }

  const key = definition.answerKey;
  if (key !== null && key !== undefined) {
    if (typeof key !== 'object' || Array.isArray(key)) {
      issues.push(issue(path, 'invalid_type', 'a manually marked question has no answer key'));
    } else if (Object.keys(key as object).length > 0) {
      issues.push(
        issue(
          path,
          'not_allowed',
          'a manually marked question has no answer key — put marking guidance in the rubric',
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

  /**
   * Negative marking on a human-marked item is refused.
   *
   * A marker awards a mark out of the item's total; there is no "wrong answer"
   * event for a penalty to attach to, and `reconcileMarks` has no concept of
   * one. Accepting the setting and then ignoring it is the inert-control
   * mistake Pass 6 named.
   */
  if (typeof definition.negativeMarks === 'number' && definition.negativeMarks > 0) {
    issues.push(
      issue(
        'negativeMarks',
        'not_allowed',
        'negative marking does not apply to a manually marked question',
      ),
    );
  }

  return issues.length > 0 ? fail(...issues) : ok([]);
}

/** The empty key every manual type stores. */
export function noAnswerKey(): NoAnswerKey {
  return {} as NoAnswerKey;
}

/**
 * Validates an artifact-backed response — the shape file_upload and
 * photo_upload share.
 *
 * Shape ONLY. Whether those artifacts exist, belong to this attempt item and
 * passed their scan is a question about the database, answered in
 * `lib/services/artifacts` and in `attach_answer_artifact()`; an engine that
 * tried to answer it would need I/O. The reason this still validates anything is
 * that the list is what grading reads to decide "answered", and a malformed one
 * must reach a human rather than be silently read as empty.
 */
export function validateArtifactResponse(
  value: unknown,
  max = MAX_ANSWER_ARTIFACTS,
): Result<{ artifactIds: string[] } | null> {
  if (value === null || value === undefined) return ok(null);

  if (typeof value !== 'object' || Array.isArray(value)) {
    return fail(issue('value', 'invalid_type', 'response must be an object or null'));
  }

  const ids = (value as { artifactIds?: unknown }).artifactIds;
  if (ids === null || ids === undefined) return ok(null);

  if (!Array.isArray(ids)) {
    return fail(issue('value.artifactIds', 'invalid_type', 'artifactIds must be an array'));
  }

  const issues: EngineIssue[] = [];
  const seen = new Set<string>();
  const cleaned: string[] = [];

  ids.forEach((id, index) => {
    const at = `value.artifactIds.${index}`;
    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(issue(at, 'invalid_type', 'an artifact id is required'));
      return;
    }
    if (seen.has(id)) {
      issues.push(issue(at, 'duplicate', `artifact "${id}" appears twice`));
      return;
    }
    seen.add(id);
    cleaned.push(id);
  });

  if (cleaned.length > max) {
    issues.push(issue('value.artifactIds', 'out_of_range', `at most ${max} files are allowed`));
  }

  if (issues.length > 0) return fail(...issues);
  // Removing the last file is the same as not answering.
  if (cleaned.length === 0) return ok(null);

  return ok({ artifactIds: cleaned });
}

/**
 * The mark every manual handler returns.
 *
 * Exported as one function so that "no machine decides this" is literally one
 * statement in the engine rather than three. `_policy` is accepted and ignored:
 * the signature is the handler interface's.
 */
export function needsManual(_policy?: ScoringPolicy): 'needs_manual' {
  return 'needs_manual';
}
