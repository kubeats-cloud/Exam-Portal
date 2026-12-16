import { z } from 'zod';
import { Uuid } from './primitives';

/**
 * Grading and results contracts (docs/BUILD-SPEC.md §11, §12).
 *
 * Note what is NOT here: there is no contract for "a student asks for their
 * score". A candidate reads `GET /me/results`, and whether a score comes back at
 * all is decided by the release state in Postgres, never by a request parameter.
 */

/* ---------------------------------------------------------------------------
 * Staff actions
 * ------------------------------------------------------------------------- */

/**
 * Body of POST /api/v1/schedules/:scheduleId/release-results.
 *
 * `note` is recorded in the audit trail. Releasing a cohort's marks early, or
 * late, is the kind of decision someone asks about six months later.
 */
export const ReleaseResultsInput = z
  .object({
    note: z.string().trim().max(500).default(''),
    /** Queue the result emails as well. On by default — that is the point. */
    sendEmail: z.boolean().default(true),
  })
  .strict();
export type ReleaseResultsInput = z.infer<typeof ReleaseResultsInput>;

export const ReleaseResultsResult = z.object({
  scheduleId: Uuid,
  released: z.number().int(),
  resultsOnSchedule: z.number().int(),
  releasedAt: z.string(),
  emailsQueued: z.number().int(),
});
export type ReleaseResultsResult = z.infer<typeof ReleaseResultsResult>;

/** Query of GET /api/v1/analytics/schedules/:scheduleId. */
export const AnalyticsQuery = z.object({
  kind: z.enum(['score_distribution', 'item_difficulty', 'all']).default('all'),
  /** Item difficulty is paginated: a 200-question paper is not one screen. */
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100_000).default(0),
});
export type AnalyticsQuery = z.infer<typeof AnalyticsQuery>;

/* ---------------------------------------------------------------------------
 * Views returned to a candidate
 * ------------------------------------------------------------------------- */

export interface SectionScoreView {
  sectionId: string | null;
  title: string;
  score: number;
  maxMarks: number;
  items: number;
  answered: number;
  correct: number;
  unanswered: number;
}

/** One row of the portal's "My Results" list. */
export interface MyResultRow {
  attemptId: string;
  scheduleId: string;
  examTitle: string;
  sessionName: string;
  timezone: string;
  submittedAt: string | null;
  releasedAt: string;
  /** Null when the exam releases a result without a score. */
  total: number | null;
  maxTotal: number;
  percent: number | null;
  itemCount: number;
  answered: number;
  correct: number;
  unanswered: number;
  sections: SectionScoreView[];
  /** Whether this candidate may open the answer review for this attempt. */
  canReviewAnswers: boolean;
}

/**
 * The result as the receipt sees it.
 *
 * `released: false` is a complete, successful answer — it means "your exam is
 * recorded and your result is not out yet", which is exactly what a candidate
 * should be told. It never carries a score.
 */
export type AttemptResultView =
  | {
      released: false;
      attemptId: string;
      reference: string;
      submittedAt: string | null;
      /** When results are expected, when that is knowable. Advisory only. */
      expectedAt: string | null;
      message: string;
    }
  | ({ released: true; attemptId: string; reference: string } & MyResultRow);

/** One item of the answer review, available only after release and only if allowed. */
export interface AttemptReviewItem {
  attemptItemId: string;
  position: number;
  sectionId: string | null;
  sectionTitle: string | null;
  type: string;
  stemRich: string;
  /** Options in this candidate's own order. */
  payload: unknown;
  maxMarks: number;
  score: number | null;
  /** What the candidate answered. */
  response: unknown;
  /** The correct answer, in the same vocabulary as the response. */
  correctAnswer: unknown;
  answered: boolean;
  correct: boolean;
}

/* ---------------------------------------------------------------------------
 * Staff views
 * ------------------------------------------------------------------------- */

/**
 * Pass 4 declared a `GradingQueueQuery` here as a placeholder for §12's
 * `GET /grading/queue`, which had nothing to list while every question type was
 * auto-marked. Pass 8 builds that queue for real, and its query lives in
 * `./grading` beside the rest of the marking contracts — unused and in two
 * places was the worse of the two options.
 */

export interface ScheduleResultsSummary {
  scheduleId: string;
  attempts: number;
  graded: number;
  released: number;
  held: number;
  emailsSent: number;
  emailsFailed: number;
  releasePolicy: string;
  closesAt: string;
  windowClosed: boolean;
}
