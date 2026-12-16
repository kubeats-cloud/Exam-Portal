import { ENGINE_VERSION } from '../version';
import { fail, isOk, issue, ok, type Result } from '../result';
import { resolveHandler } from '../question-types';
import { roundMarks } from '../question-types/shared';
import { isNeedsManual, type ScoringPolicy } from '../types';
import type { SectionScoringPolicy } from '../exam/types';
import type {
  AttemptGrade,
  GradableItem,
  GradableSection,
  GradedItem,
  ItemRubric,
  SectionScore,
} from './types';


/**
 * Attempt grading — the pure core of Pass 4.
 *
 * Every MVP question type is objective, so every item auto-grades here. The
 * function dispatches to the same per-type handler the import validated the
 * question with, which means authoring, delivery and marking all agree by
 * construction rather than by convention.
 *
 * Three properties the exam board cares about:
 *
 *   * **Deterministic.** Same inputs, same marks, forever. No clock, no
 *     randomness, no I/O — the purity guard enforces it.
 *   * **Conservative on bad data.** A response that fails its own type's
 *     validation scores 0 and says so in the rubric; it is never coerced into a
 *     guess that might award marks.
 *   * **Unanswered is never penalised.** The handlers already guarantee this;
 *     the aggregate counts keep it visible.
 */

/**
 * The negative-marking magnitude actually applied to an item.
 *
 * Resolution order mirrors `effectiveMarks` for positive marks: the section's
 * policy may switch negative marking off entirely, or override the magnitude;
 * otherwise the question's own `negative_marks` stands.
 */
export function effectiveNegativeMarks(
  questionNegativeMarks: number,
  policy: Pick<SectionScoringPolicy, 'negativeMarking'> | null | undefined,
): number {
  const negativeMarking = policy?.negativeMarking;
  // An absent policy means "use the question's own value" — not "switch it off".
  if (negativeMarking === undefined || negativeMarking === null) {
    return Math.abs(questionNegativeMarks) || 0;
  }
  if (!negativeMarking.enabled) return 0;
  const override = negativeMarking.override;
  if (override !== null && override !== undefined) return Math.abs(override);
  return Math.abs(questionNegativeMarks) || 0;
}

/** Grades one item. Exported for the test table; `gradeAttempt` is the entry point. */
export function gradeItem(item: GradableItem): Result<GradedItem> {
  const handler = resolveHandler(item.type);
  if (!isOk(handler)) {
    return fail(
      ...handler.errors.map((e) => issue(`items.${item.position}.${e.path}`, e.code, e.message)),
    );
  }

  if (!Number.isFinite(item.maxMarks) || item.maxMarks <= 0) {
    return fail(
      issue(
        `items.${item.position}.maxMarks`,
        'out_of_range',
        'an item must be worth more than 0 marks to be graded',
      ),
    );
  }

  const negativeMarks = Number.isFinite(item.negativeMarks) ? Math.abs(item.negativeMarks) : 0;

  const policy: ScoringPolicy = {
    maxMarks: item.maxMarks,
    negativeMarks,
    partialCredit: item.partialCredit,
  };

  const validated = handler.value.validateResponse(item.response ?? null);

  const base = {
    attemptItemId: item.attemptItemId,
    position: item.position,
    sectionId: item.sectionId,
    questionVersionId: item.questionVersionId,
    maxMarks: roundMarks(item.maxMarks),
  };

  /**
   * Pass 8 — a manually marked item, before anything else is considered.
   *
   * It comes FIRST, ahead of the response validation below, and deliberately:
   * an auto item whose stored response its own type rejects scores 0, but a
   * manual item with an unreadable response still has to reach a human. A
   * marker shown a malformed answer can tell whether it is a candidate's empty
   * box or our bug; a zero recorded silently can tell them nothing.
   */
  if (handler.value.manual) {
    const answered = isOk(validated) && validated.value !== null && validated.value !== undefined;
    const marked = typeof item.manualScore === 'number' && Number.isFinite(item.manualScore);

    const rubric: ItemRubric = {
      engineVersion: ENGINE_VERSION,
      type: item.type,
      partialCredit: item.partialCredit,
      negativeMarks: 0,
      answered,
      correct: marked ? roundMarks(item.manualScore as number) >= roundMarks(item.maxMarks) : false,
      manual: true,
      ...(marked ? {} : { pending: true }),
      ...(item.manualCriteria ? { criteria: item.manualCriteria } : {}),
      ...(item.manualFeedback ? { feedback: item.manualFeedback } : {}),
      ...(isOk(validated) ? {} : { invalid: validated.errors.map((e) => `${e.path}: ${e.message}`) }),
    };

    if (!marked) {
      // A placeholder, not a mark. `pending` is what stops it being published.
      return ok({
        ...base,
        score: 0,
        answered,
        correct: false,
        pending: true,
        manual: true,
        rubric,
      });
    }

    /**
     * A human's mark is CLAMPED to the item's range rather than trusted.
     *
     * The grading RPC validates it too, and the engine validated it when the
     * grader submitted it — but this is the function that computes the total a
     * transcript is printed from, and a mark outside the item's range reaching
     * it would silently inflate a cohort's results. Clamping here is cheap; a
     * re-mark of a whole paper is not.
     */
    const score = roundMarks(
      Math.min(Math.max(item.manualScore as number, 0), roundMarks(item.maxMarks)),
    );

    return {
      ok: true,
      value: {
        ...base,
        score,
        answered,
        correct: score >= roundMarks(item.maxMarks),
        pending: false,
        manual: true,
        rubric: { ...rubric, correct: score >= roundMarks(item.maxMarks) },
      },
    };
  }

  if (!isOk(validated)) {
    /**
     * A stored response the type itself rejects. This should be unreachable —
     * the save path validates on the way in — but if it ever happens, awarding
     * marks for an uninterpretable answer is the one outcome that must not
     * occur. Score 0, keep the reason, let a human re-mark if they disagree.
     */
    const rubric: ItemRubric = {
      engineVersion: ENGINE_VERSION,
      type: item.type,
      partialCredit: item.partialCredit,
      negativeMarks,
      answered: false,
      correct: false,
      invalid: validated.errors.map((e) => `${e.path}: ${e.message}`),
    };
    return ok({
      ...base,
      score: 0,
      answered: false,
      correct: false,
      pending: false,
      manual: false,
      rubric,
    });
  }

  const value = validated.value;
  // Every handler normalises "no answer" to null, including an empty selection.
  const answered = value !== null && value !== undefined;

  const raw = handler.value.grade(
    value as never,
    item.answerKey as never,
    policy,
    item.payload as never,
  );

  /**
   * A handler that returns NEEDS_MANUAL without declaring `manual: true`.
   *
   * Unreachable by construction — the registry guard in
   * `__tests__/manual-marking.test.ts` requires the two to agree — and refused
   * rather than coerced, because the alternative is awarding `Number(NaN)` or
   * zero for an item a human was supposed to see.
   */
  if (isNeedsManual(raw)) {
    return fail(
      issue(
        `items.${item.position}.type`,
        'inconsistent',
        `question type "${item.type}" returned needs_manual but is not declared as manually marked`,
      ),
    );
  }

  const score = roundMarks(raw);

  // Full marks is the only thing that counts as correct; partial credit is not.
  const correct = answered && score >= roundMarks(item.maxMarks);

  const rubric: ItemRubric = {
    engineVersion: ENGINE_VERSION,
    type: item.type,
    partialCredit: item.partialCredit,
    negativeMarks,
    answered,
    correct,
  };

  return ok({ ...base, score, answered, correct, pending: false, manual: false, rubric });
}

/** Sums an array of marks at the stored precision, avoiding float drift. */
function sumMarks(values: readonly number[]): number {
  return roundMarks(values.reduce((total, value) => total + value, 0));
}

/**
 * Grades a whole submitted attempt.
 *
 * `sections` only supplies labels and ordering; an item whose section is unknown
 * (a section deleted from a draft after the paper was composed, say) still
 * grades and lands in an "Unassigned" bucket rather than vanishing from the
 * total. A result that silently omits marks is worse than an ugly one.
 */
export function gradeAttempt(input: {
  items: readonly GradableItem[];
  sections?: readonly GradableSection[];
}): Result<AttemptGrade> {
  if (!Array.isArray(input.items)) {
    return fail(issue('items', 'required', 'items must be an array'));
  }

  const seen = new Set<string>();
  for (const item of input.items) {
    if (seen.has(item.attemptItemId)) {
      return fail(
        issue('items', 'duplicate', `attempt item ${item.attemptItemId} appears twice`),
      );
    }
    seen.add(item.attemptItemId);
  }

  const graded: GradedItem[] = [];
  for (const item of [...input.items].sort((a, b) => a.position - b.position)) {
    const result = gradeItem(item);
    if (!isOk(result)) return fail(...result.errors);
    graded.push(result.value);
  }

  const meta = new Map((input.sections ?? []).map((section) => [section.sectionId, section]));

  /** Insertion order follows the paper, so an unlabelled section sorts last. */
  const buckets = new Map<string, GradedItem[]>();
  for (const item of graded) {
    const key = item.sectionId ?? '';
    const bucket = buckets.get(key);
    if (bucket) bucket.push(item);
    else buckets.set(key, [item]);
  }

  const sections: SectionScore[] = [...buckets.entries()].map(([key, items]) => {
    const section = key === '' ? undefined : meta.get(key);
    const answered = items.filter((item) => item.answered).length;
    const correct = items.filter((item) => item.correct).length;

    return {
      sectionId: key === '' ? null : key,
      ord: section?.ord ?? Number.MAX_SAFE_INTEGER,
      title: section?.title ?? 'Unassigned',
      items: items.length,
      score: sumMarks(items.map((item) => item.score)),
      maxMarks: sumMarks(items.map((item) => item.maxMarks)),
      answered,
      correct,
      incorrect: answered - correct,
      unanswered: items.length - answered,
    };
  });

  sections.sort((a, b) => a.ord - b.ord || a.title.localeCompare(b.title));

  const answered = graded.filter((item) => item.answered).length;
  const correct = graded.filter((item) => item.correct).length;
  const pending = graded.filter((item) => item.pending);

  return ok({
    items: graded,
    sections,
    /**
     * The total is the marks awarded SO FAR.
     *
     * While `complete` is false that is not a result and must not be presented
     * as one — a pending item contributes 0, so a half-marked paper would read
     * as a bad one. `apply_attempt_grade()` is what enforces it: no `results`
     * row exists until nothing is pending.
     */
    total: sumMarks(graded.map((item) => item.score)),
    maxTotal: sumMarks(graded.map((item) => item.maxMarks)),
    itemCount: graded.length,
    answered,
    correct,
    incorrect: answered - correct,
    unanswered: graded.length - answered,
    pendingManual: pending.length,
    pendingMaxMarks: sumMarks(pending.map((item) => item.maxMarks)),
    manuallyGraded: graded.filter((item) => item.manual && !item.pending).length,
    complete: pending.length === 0,
  });
}
