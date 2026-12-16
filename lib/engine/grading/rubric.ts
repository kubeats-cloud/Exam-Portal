import { fail, issue, ok, type EngineIssue, type Result } from '../result';
import { roundMarks } from '../question-types/shared';
import type { CriterionAward, Rubric, RubricCriterion } from '../types';

/**
 * Rubrics and human marks — the pure half of Pass 8's manual grading.
 *
 * Everything a human marker's decision turns into a number passes through here:
 * validating the rubric an examiner authored, turning per-criterion awards into
 * marks, and reconciling two independent marks under a double-marking policy.
 * None of it touches a database, a clock or a grader's identity, which is what
 * lets a disputed mark be recomputed from the record years later and come out
 * the same.
 */

export const MAX_RUBRIC_CRITERIA = 20;
export const MAX_CRITERION_POINTS = 1000;

/* ---------------------------------------------------------------------------
 * The rubric
 * ------------------------------------------------------------------------- */

/** Validates an authored rubric. */
export function validateRubric(value: unknown, path = 'rubric'): Result<Rubric> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return fail(issue(path, 'invalid_type', 'a rubric must be an object'));
  }

  const criteria = (value as Rubric).criteria;
  if (!Array.isArray(criteria)) {
    return fail(issue(`${path}.criteria`, 'required', 'rubric.criteria must be an array'));
  }

  const issues: EngineIssue[] = [];

  if (criteria.length === 0) {
    issues.push(issue(`${path}.criteria`, 'required', 'a rubric needs at least one criterion'));
  }
  if (criteria.length > MAX_RUBRIC_CRITERIA) {
    issues.push(
      issue(
        `${path}.criteria`,
        'out_of_range',
        `at most ${MAX_RUBRIC_CRITERIA} criteria are allowed`,
      ),
    );
  }

  const seen = new Set<string>();
  const cleaned: RubricCriterion[] = [];

  criteria.forEach((raw, index) => {
    const at = `${path}.criteria.${index}`;
    if (typeof raw !== 'object' || raw === null) {
      issues.push(issue(at, 'invalid_type', 'a criterion must be an object'));
      return;
    }
    const { id, label, maxPoints, guidance } = raw as Partial<RubricCriterion>;

    if (typeof id !== 'string' || id.trim().length === 0) {
      issues.push(issue(`${at}.id`, 'required', 'criterion id is required'));
      return;
    }
    if (seen.has(id)) {
      issues.push(issue(`${at}.id`, 'duplicate', `duplicate criterion id "${id}"`));
      return;
    }
    if (typeof label !== 'string' || label.trim().length === 0) {
      issues.push(issue(`${at}.label`, 'required', 'criterion label is required'));
      return;
    }
    if (
      typeof maxPoints !== 'number' ||
      !Number.isFinite(maxPoints) ||
      maxPoints <= 0 ||
      maxPoints > MAX_CRITERION_POINTS
    ) {
      issues.push(
        issue(
          `${at}.maxPoints`,
          'out_of_range',
          `maxPoints must be greater than 0 and at most ${MAX_CRITERION_POINTS}`,
        ),
      );
      return;
    }

    seen.add(id);
    cleaned.push({
      id,
      label,
      maxPoints,
      ...(typeof guidance === 'string' && guidance.trim() !== '' ? { guidance } : {}),
    });
  });

  if (issues.length > 0) return fail(...issues);

  const notes = (value as Rubric).notes;
  return ok({
    criteria: cleaned,
    ...(typeof notes === 'string' && notes.trim() !== '' ? { notes } : {}),
  });
}

/** The points a rubric is out of. */
export function rubricMaxPoints(rubric: Rubric): number {
  return roundMarks(rubric.criteria.reduce((total, c) => total + c.maxPoints, 0));
}

/* ---------------------------------------------------------------------------
 * One grader's mark
 * ------------------------------------------------------------------------- */

export interface AwardedMark {
  /** The mark, in the item's own marks. */
  score: number;
  /** Present when the grader worked criterion by criterion. */
  criteria?: CriterionAward[];
}

/**
 * Turns per-criterion awards into a mark for the item.
 *
 * **The rubric's points are SCALED to the item's marks**, rather than being
 * required to equal them. An examiner writing "structure 4, evidence 4,
 * expression 2" is describing the shape of a good answer, and the exam may be
 * worth 10 marks or 20; forcing those to be the same number means re-writing the
 * rubric whenever the paper's weighting changes, and the thing that would
 * actually happen is that nobody updates it.
 *
 * Every criterion must be awarded, and each award must be within its own range.
 * A missing criterion is not treated as zero: a marker who has not looked at one
 * row of the rubric has not finished marking, and recording that as "nothing
 * earned" would make an incomplete mark indistinguishable from a harsh one.
 */
export function scoreFromRubric(
  rubric: Rubric,
  awards: readonly CriterionAward[],
  maxMarks: number,
): Result<AwardedMark> {
  const points = rubricMaxPoints(rubric);
  if (points <= 0) {
    return fail(issue('rubric', 'inconsistent', 'this rubric is worth no points'));
  }
  if (!Number.isFinite(maxMarks) || maxMarks <= 0) {
    return fail(issue('maxMarks', 'out_of_range', 'the item must be worth more than 0 marks'));
  }

  const byId = new Map(rubric.criteria.map((c) => [c.id, c]));
  const issues: EngineIssue[] = [];
  const seen = new Set<string>();
  let awarded = 0;

  awards.forEach((award, index) => {
    const at = `awards.${index}`;
    const criterion = byId.get(award.criterionId);
    if (!criterion) {
      issues.push(
        issue(`${at}.criterionId`, 'inconsistent', `"${award.criterionId}" is not in this rubric`),
      );
      return;
    }
    if (seen.has(award.criterionId)) {
      issues.push(issue(`${at}.criterionId`, 'duplicate', `"${award.criterionId}" awarded twice`));
      return;
    }
    if (
      typeof award.points !== 'number' ||
      !Number.isFinite(award.points) ||
      award.points < 0 ||
      award.points > criterion.maxPoints
    ) {
      issues.push(
        issue(
          `${at}.points`,
          'out_of_range',
          `${criterion.label}: award between 0 and ${criterion.maxPoints}`,
        ),
      );
      return;
    }
    seen.add(award.criterionId);
    awarded += award.points;
  });

  for (const criterion of rubric.criteria) {
    if (!seen.has(criterion.id)) {
      issues.push(
        issue('awards', 'required', `${criterion.label} has not been marked yet`),
      );
    }
  }

  if (issues.length > 0) return fail(...issues);

  return ok({
    score: roundMarks((maxMarks * awarded) / points),
    criteria: awards.map((award) => ({ ...award })),
  });
}

/** Validates a mark given as a plain number, with no rubric breakdown. */
export function validateDirectMark(score: unknown, maxMarks: number): Result<AwardedMark> {
  if (typeof score !== 'number' || !Number.isFinite(score)) {
    return fail(issue('score', 'invalid_type', 'a mark must be a number'));
  }
  if (score < 0) {
    return fail(issue('score', 'out_of_range', 'a manual mark cannot be negative'));
  }
  if (score > maxMarks) {
    return fail(
      issue('score', 'out_of_range', `this item is worth at most ${maxMarks} marks`),
    );
  }
  return ok({ score: roundMarks(score) });
}

/* ---------------------------------------------------------------------------
 * Double marking
 * ------------------------------------------------------------------------- */

export type DoubleMarkResolution = 'average' | 'highest' | 'third_marker';

export const DOUBLE_MARK_RESOLUTIONS: readonly DoubleMarkResolution[] = [
  'average',
  'highest',
  'third_marker',
];

/**
 * `exam_versions.settings_jsonb.grading`, and OPTIONAL for the same reason
 * Pass 5's `integrity` block is: every version published before this pass is
 * frozen and carries no such key, and those papers must keep grading.
 *
 * **Off by default**, as the brief requires. Double marking doubles the marking
 * cost of a cohort, and that is a decision for a board of examiners, not a
 * default.
 */
export interface DoubleMarkingPolicy {
  enabled: boolean;
  /** Independent marks required before an item can be resolved. */
  requiredMarks: number;
  /** How far two marks may differ and still be treated as agreeing, in marks. */
  toleranceMarks: number;
  resolution: DoubleMarkResolution;
}

export const DEFAULT_DOUBLE_MARKING: DoubleMarkingPolicy = Object.freeze({
  enabled: false,
  requiredMarks: 1,
  toleranceMarks: 0,
  resolution: 'average',
});

/** Reads the policy out of a frozen settings blob, with the defaults. */
export function resolveDoubleMarking(raw: unknown): DoubleMarkingPolicy {
  const value = (raw ?? {}) as Partial<DoubleMarkingPolicy>;
  const enabled = value.enabled === true;

  if (!enabled) return DEFAULT_DOUBLE_MARKING;

  const required =
    Number.isInteger(value.requiredMarks) && (value.requiredMarks as number) >= 2
      ? (value.requiredMarks as number)
      : 2;

  const tolerance =
    typeof value.toleranceMarks === 'number' &&
    Number.isFinite(value.toleranceMarks) &&
    value.toleranceMarks >= 0
      ? value.toleranceMarks
      : 0;

  const resolution = DOUBLE_MARK_RESOLUTIONS.includes(value.resolution as DoubleMarkResolution)
    ? (value.resolution as DoubleMarkResolution)
    : 'average';

  return { enabled: true, requiredMarks: required, toleranceMarks: tolerance, resolution };
}

/** One recorded mark, for reconciliation. Identity is deliberately absent. */
export interface RecordedMark {
  /** Who marked it. Used only to require INDEPENDENT markers, never to weight. */
  graderId: string;
  score: number;
  /** A reconciliation mark settles a disagreement and overrides the rest. */
  isReconciliation?: boolean;
}

export type ReconcileState =
  /** Not enough independent marks yet. */
  | 'awaiting_marks'
  /** Enough marks, and they agree within tolerance. */
  | 'agreed'
  /** Enough marks, and they do not agree. A reconciliation is required. */
  | 'disagreement'
  /** A reconciliation mark has settled it. */
  | 'reconciled';

export interface ReconcileOutcome {
  state: ReconcileState;
  /** The mark to record, when there is one. */
  score: number | null;
  /** How many independent marks have been recorded. */
  marks: number;
  /** Still needed before the item can resolve. */
  outstanding: number;
  /** Largest difference between any two independent marks. */
  spread: number;
}

/**
 * Decides what a set of human marks means.
 *
 * Single marking (the default) is the degenerate case and is treated as such
 * rather than as a special path: one mark required, so one mark agrees with
 * itself.
 *
 * A RECONCILIATION mark always wins, whatever the others say. That is the point
 * of it: a third, senior marker has looked at the disagreement and decided, and
 * averaging their decision back together with the marks they were resolving
 * would be absurd.
 *
 * `third_marker` is the resolution that does NOT compute a number — it reports
 * `disagreement` and waits, which is what a board that chose it asked for.
 * `average` and `highest` resolve a disagreement arithmetically; `highest` is
 * there because some boards mark to the candidate's advantage by rule.
 */
export function reconcileMarks(input: {
  marks: readonly RecordedMark[];
  policy: DoubleMarkingPolicy;
  maxMarks: number;
}): ReconcileOutcome {
  const reconciliation = input.marks.find((mark) => mark.isReconciliation === true);
  const independent = input.marks.filter((mark) => mark.isReconciliation !== true);

  // Distinct markers only. Two marks from one grader are one opinion, however
  // many times it is recorded.
  const byGrader = new Map<string, RecordedMark>();
  for (const mark of independent) byGrader.set(mark.graderId, mark);
  const unique = [...byGrader.values()];

  const scores = unique.map((mark) => mark.score);
  const spread =
    scores.length < 2 ? 0 : roundMarks(Math.max(...scores) - Math.min(...scores));

  if (reconciliation) {
    return {
      state: 'reconciled',
      score: roundMarks(reconciliation.score),
      marks: unique.length,
      outstanding: 0,
      spread,
    };
  }

  const required = input.policy.enabled ? Math.max(2, input.policy.requiredMarks) : 1;
  const outstanding = Math.max(0, required - unique.length);

  if (outstanding > 0) {
    return { state: 'awaiting_marks', score: null, marks: unique.length, outstanding, spread };
  }

  if (!input.policy.enabled) {
    return {
      state: 'agreed',
      score: roundMarks(scores[0] as number),
      marks: unique.length,
      outstanding: 0,
      spread: 0,
    };
  }

  if (spread <= input.policy.toleranceMarks) {
    return {
      state: 'agreed',
      score: roundMarks(scores.reduce((a, b) => a + b, 0) / scores.length),
      marks: unique.length,
      outstanding: 0,
      spread,
    };
  }

  switch (input.policy.resolution) {
    case 'average':
      return {
        state: 'agreed',
        score: roundMarks(scores.reduce((a, b) => a + b, 0) / scores.length),
        marks: unique.length,
        outstanding: 0,
        spread,
      };
    case 'highest':
      return {
        state: 'agreed',
        score: roundMarks(Math.max(...scores)),
        marks: unique.length,
        outstanding: 0,
        spread,
      };
    case 'third_marker':
      return { state: 'disagreement', score: null, marks: unique.length, outstanding: 0, spread };
  }
}
