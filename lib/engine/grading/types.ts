import type { CriterionAward, PartialCreditPolicy, QuestionTypeKey } from '../types';

/**
 * Grading types (docs/BUILD-SPEC.md §11, §14 Pass 4).
 *
 * The engine grades an *attempt*, not a database row: services map
 * attempt_items + responses + answer keys into `GradableItem`s and hand them
 * over. Nothing here knows about Postgres, and nothing here reads a clock — a
 * disputed result can be recomputed from the same inputs years later and must
 * come out identical.
 */

/** One item of a submitted attempt, with everything needed to score it. */
export interface GradableItem {
  attemptItemId: string;
  /** 1-based position across the whole paper, for a stable report order. */
  position: number;
  sectionId: string | null;
  questionVersionId: string;
  type: QuestionTypeKey;
  /** The authored payload — numeric tolerance lives here, not in the key. */
  payload: unknown;
  /** The answer key. Read server-side only; never present on a candidate path. */
  answerKey: unknown;
  /**
   * Marks this item is worth on THIS paper — already resolved through
   * rule override → section override → the question's own default
   * (attempt_items.max_marks). The engine does not re-derive it.
   */
  maxMarks: number;
  /** Negative-marking magnitude, already resolved from the section policy. */
  negativeMarks: number;
  partialCredit: PartialCreditPolicy;
  /** The stored response value. `null`/absent means unanswered. */
  response: unknown;
  /**
   * Pass 8. The mark a human has recorded for a manually-graded item, or null
   * while it is still in the queue.
   *
   * Supplied by the caller rather than computed, because the engine cannot know
   * it: a human decided it. Once it is present the item grades exactly like an
   * auto item — same aggregation, same section breakdown, same total — which is
   * what makes "auto + manual" one result rather than two added together.
   */
  manualScore?: number | null;
  /** The per-criterion breakdown behind `manualScore`, for the record. */
  manualCriteria?: CriterionAward[] | null;
  /** The marker's comment, carried into the rubric trace. */
  manualFeedback?: string | null;
}

/** Section metadata, so the breakdown can be labelled without a second lookup. */
export interface GradableSection {
  sectionId: string;
  ord: number;
  title: string;
}

/**
 * Why an item scored what it did. Stored verbatim in `grades.rubric_jsonb`, so a
 * re-mark argument can be settled from the record rather than from a rerun.
 */
export interface ItemRubric {
  engineVersion: string;
  type: QuestionTypeKey;
  partialCredit: PartialCreditPolicy;
  /** The magnitude applied as a penalty; 0 when negative marking is off. */
  negativeMarks: number;
  answered: boolean;
  correct: boolean;
  /** Pass 8: true when a human marked this item rather than the engine. */
  manual?: boolean;
  /** Pass 8: present while the item is still waiting for a human. */
  pending?: boolean;
  /** Pass 8: the marker's per-criterion awards, verbatim. */
  criteria?: CriterionAward[];
  /** Pass 8: the marker's comment to the candidate. */
  feedback?: string;
  /**
   * Present only when the stored response failed the type's own validation. The
   * item scores 0 rather than being coerced into a guess, and the reason is kept.
   */
  invalid?: string[];
}

export interface GradedItem {
  attemptItemId: string;
  position: number;
  sectionId: string | null;
  questionVersionId: string;
  score: number;
  maxMarks: number;
  answered: boolean;
  /** True only for FULL marks. Partial credit is answered-but-not-correct. */
  correct: boolean;
  /**
   * Pass 8: this item is waiting for a human and its `score` of 0 is a
   * PLACEHOLDER, not a mark. Nothing may publish a total that includes one.
   */
  pending: boolean;
  /** Pass 8: a human decided this mark. */
  manual: boolean;
  rubric: ItemRubric;
}

export interface SectionScore {
  sectionId: string | null;
  ord: number;
  title: string;
  items: number;
  score: number;
  maxMarks: number;
  answered: number;
  correct: number;
  /** Answered but not awarded full marks. */
  incorrect: number;
  unanswered: number;
}

/**
 * The whole result for one attempt.
 *
 * `total` is NOT floored at zero: negative marking is a real scheme and an
 * exam that uses it may legitimately produce a negative total. Any floor is a
 * presentation decision, taken where the number is shown.
 */
export interface AttemptGrade {
  items: GradedItem[];
  sections: SectionScore[];
  total: number;
  maxTotal: number;
  itemCount: number;
  answered: number;
  correct: number;
  incorrect: number;
  unanswered: number;
  /**
   * Pass 8. How many items are still waiting for a human, and what they are
   * worth.
   *
   * `complete` is the single question every caller downstream actually asks:
   * may this attempt have a result? While it is false, `total` is the marks
   * awarded SO FAR and must never be shown to a candidate or written to
   * `results` — which is why `apply_attempt_grade()` writes no result row at all
   * until it flips.
   */
  pendingManual: number;
  pendingMaxMarks: number;
  manuallyGraded: number;
  complete: boolean;
}
