import { z } from 'zod';
import { Uuid } from './primitives';
import { QuestionType } from './questions';
import { CriterionAward, type Rubric } from './rubric';

/**
 * Manual grading contracts (Pass 8 — docs/BUILD-SPEC.md §15.2, §14 Pass 8).
 *
 * The grader-facing half of the system. Two things shape every schema here:
 *
 *   * **Blind by default.** Nothing a grader receives carries a candidate's
 *     identity, and that is enforced below the UI: `grading_tasks` has no
 *     `user_id` column, and `app.is_delivery_staff()` — which gates
 *     `attempts` — excludes `grader`. A grader cannot join their way to a name.
 *   * **The rubric is confidential.** It lives in `question_versions.rubric_jsonb`
 *     with no select grant for `authenticated`, like `answer_key_jsonb`, and
 *     reaches a grader only through `get_grading_item()`.
 */

/* ---------------------------------------------------------------------------
 * Double marking
 * ------------------------------------------------------------------------- */

export const DoubleMarkResolution = z.enum(['average', 'highest', 'third_marker']);
export type DoubleMarkResolution = z.infer<typeof DoubleMarkResolution>;

/**
 * `exam_versions.settings_jsonb.grading`. Optional on a published version, like
 * Pass 5's `integrity` block — a paper frozen before this pass carries no such
 * key and must keep marking.
 */
export const GradingSettings = z.object({
  doubleMarking: z
    .object({
      enabled: z.boolean().default(false),
      requiredMarks: z.number().int().min(2).max(5).default(2),
      toleranceMarks: z.number().finite().min(0).max(1000).default(0),
      resolution: DoubleMarkResolution.default('average'),
    })
    .default({
      enabled: false,
      requiredMarks: 2,
      toleranceMarks: 0,
      resolution: 'average',
    }),
  /**
   * Blind marking is ON by default and may be switched off per exam.
   *
   * Switching it off is an exam board's decision — a viva recording or a
   * practical where the marker must know who they are watching — and it is
   * audited. What it does NOT do is widen a grader's database reach: it only
   * asks `get_grading_item()` to include the candidate's name.
   */
  blindMarking: z.boolean().default(true),
});
export type GradingSettings = z.infer<typeof GradingSettings>;

/* ---------------------------------------------------------------------------
 * The queue
 * ------------------------------------------------------------------------- */

export const GradingTaskStatus = z.enum(['pending', 'in_review', 'graded', 'disputed']);
export type GradingTaskStatus = z.infer<typeof GradingTaskStatus>;

/** Query of GET /api/v1/grading/queue. */
export const GradingQueueQuery = z.object({
  scheduleId: Uuid.optional(),
  status: GradingTaskStatus.optional(),
  /** Only items this grader has not yet marked — the default working view. */
  mine: z.enum(['true', 'false']).default('false'),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
export type GradingQueueQuery = z.infer<typeof GradingQueueQuery>;

/**
 * One row of the queue. Note what is absent: no candidate id, no name, no email,
 * no attempt id. A grader picking work off this list cannot know whose it is.
 */
export const GradingQueueRow = z.object({
  attemptItemId: Uuid,
  scheduleId: Uuid,
  scheduleName: z.string(),
  examTitle: z.string(),
  questionType: QuestionType,
  position: z.number().int(),
  maxMarks: z.number(),
  status: GradingTaskStatus,
  requiredMarks: z.number().int(),
  marksRecorded: z.number().int(),
  /** True when THIS grader has already recorded a mark for this item. */
  markedByMe: z.boolean(),
  /** Set while someone has the item open. Advisory — never a lock. */
  claimedByMe: z.boolean(),
  claimedAt: z.string().nullable(),
  submittedAt: z.string().nullable(),
});
export type GradingQueueRow = z.infer<typeof GradingQueueRow>;

/** One answer artifact, as a grader sees it. No storage key, no candidate. */
export const GradingArtifact = z.object({
  id: Uuid,
  kind: z.enum(['image', 'document']),
  mime: z.string(),
  bytes: z.number().int().nonnegative(),
  captureMethod: z.enum(['file', 'camera', 'phone']),
  scanStatus: z.enum(['pending', 'clean', 'infected', 'error', 'skipped']),
  createdAt: z.string(),
});
export type GradingArtifact = z.infer<typeof GradingArtifact>;

/** Everything the marking screen needs for one item. */
export interface GradingItemView {
  attemptItemId: string;
  scheduleId: string;
  scheduleName: string;
  examTitle: string;
  questionType: string;
  position: number;
  maxMarks: number;
  status: GradingTaskStatus;
  stemRich: string;
  /** Candidate-facing payload — the question as it was sat. */
  payload: unknown;
  /** The marking rubric. Null when the examiner authored none. */
  rubric: Rubric | null;
  /** The candidate's answer: essay text, or nothing for artifact types. */
  responseText: string | null;
  /** Word count of `responseText`, computed by the engine. */
  wordCount: number | null;
  artifacts: GradingArtifact[];
  /** Marks already recorded, with the markers' identities hidden from peers. */
  marks: Array<{
    byMe: boolean;
    score: number;
    criteria: CriterionAward[] | null;
    feedback: string | null;
    isReconciliation: boolean;
    createdAt: string;
  }>;
  requiredMarks: number;
  /** Null unless blind marking is off for this exam. */
  candidateName: string | null;
  doubleMarking: GradingSettings['doubleMarking'];
}

/* ---------------------------------------------------------------------------
 * Recording a mark
 * ------------------------------------------------------------------------- */

/**
 * Body of PUT /api/v1/grading/items/:attemptItemId.
 *
 * Exactly one of `score` or `criteria`. A rubric-marked item wants the
 * breakdown, a simply-marked one wants the number, and accepting both would
 * leave two sources for one mark with nothing deciding which wins.
 */
export const RecordMarkInput = z
  .object({
    score: z.number().finite().min(0).max(100_000).optional(),
    criteria: z.array(CriterionAward).min(1).max(20).optional(),
    feedback: z.string().trim().max(4000).optional(),
    /** Settles a disagreement. Refused unless the task is actually disputed. */
    isReconciliation: z.boolean().default(false),
  })
  .refine(
    (value) => (value.score === undefined) !== (value.criteria === undefined),
    'give either a score or a per-criterion breakdown, not both',
  );
export type RecordMarkInput = z.infer<typeof RecordMarkInput>;

export const RecordMarkResult = z.object({
  attemptItemId: Uuid,
  status: GradingTaskStatus,
  /** The resolved mark, or null while more marks are needed. */
  score: z.number().nullable(),
  marksRecorded: z.number().int(),
  outstanding: z.number().int(),
  /** Largest gap between independent marks, for a disputed item. */
  spread: z.number(),
  /** True when this mark completed the attempt and a result was computed. */
  attemptComplete: z.boolean(),
});
export type RecordMarkResult = z.infer<typeof RecordMarkResult>;

/** Body of POST /api/v1/grading/items/:attemptItemId/claim. */
export const ClaimItemInput = z.object({ release: z.boolean().default(false) }).strict();
export type ClaimItemInput = z.infer<typeof ClaimItemInput>;

/** Summary of a schedule's marking progress, for the examiner's console. */
export const GradingProgress = z.object({
  scheduleId: Uuid,
  pending: z.number().int(),
  inReview: z.number().int(),
  disputed: z.number().int(),
  graded: z.number().int(),
  attemptsAwaitingMarking: z.number().int(),
});
export type GradingProgress = z.infer<typeof GradingProgress>;
