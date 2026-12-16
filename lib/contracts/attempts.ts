import { z } from 'zod';
import { Uuid } from './primitives';
import { ExamSessionId, type IntegrityView } from './integrity';
import type { ArtifactView } from './artifacts';
import type { ProctoringStateView } from '@/lib/engine';

/**
 * Delivery contracts (docs/BUILD-SPEC.md §6, §12).
 *
 * The response-save body is the most security-relevant input in the system: it
 * arrives hundreds of times a minute per candidate, can be replayed from an
 * offline outbox, and must never let a stale write overwrite a newer answer.
 */

export const AttemptStatus = z.enum([
  'PRECREATED',
  'IN_PROGRESS',
  'SUBMITTED',
  'AUTO_SUBMITTED',
  /** Pass 8: submitted, and waiting for a human to mark at least one item. */
  'NEEDS_MANUAL',
  'VOIDED',
]);
export type AttemptStatus = z.infer<typeof AttemptStatus>;

export const SubmitReason = z.enum([
  'user',
  'timeout',
  'invigilator',
  'window_closed',
  /** Pass 5: the server ended the sitting over the exam's warning allowance. */
  'integrity_suspended',
]);
export type SubmitReason = z.infer<typeof SubmitReason>;

/**
 * A response value. Deliberately permissive about shape — the engine's
 * per-type `validateResponse` is what judges it, and grading (Pass 4) revalidates
 * server-side. Over-constraining here would couple the save path to question
 * types it does not need to know about.
 *
 * `null` is a real value: it means "cleared", which must be saved, not ignored.
 */
export const ResponseValue = z
  .union([
    z.null(),
    z.object({ selectedOptionId: z.string().trim().min(1).max(64).nullable() }).strict(),
    z.object({ selectedOptionIds: z.array(z.string().trim().min(1).max(64)).max(26) }).strict(),
    z.object({ value: z.union([z.number().finite(), z.string().trim().max(64)]).nullable() }).strict(),
    /**
     * Pass 7 — matching. A row the candidate has cleared arrives with an empty
     * `targetId` rather than being dropped, so the save path carries "this row
     * was deliberately emptied" and the engine normalises it away.
     */
    z
      .object({
        pairs: z
          .array(
            z.object({
              promptId: z.string().trim().min(1).max(64),
              targetId: z.string().trim().max(64).nullable(),
            }),
          )
          .max(20),
      })
      .strict(),
    /** Pass 7 — ordering. */
    z.object({ order: z.array(z.string().trim().min(1).max(64)).max(20) }).strict(),
    /** Pass 8 — essay. */
    z.object({ text: z.string().max(50_000) }).strict(),
    /**
     * Pass 8 — file and photo answers.
     *
     * Accepted on this union so the engine's own validator has a shape to check
     * and the runner can render a saved answer, but **a candidate never sends
     * one**: the upload endpoint rewrites the response from `answer_artifacts`
     * inside the same transaction as the upload, so the list is always what the
     * server holds. `save_response()` refuses this shape from a session for
     * exactly that reason.
     */
    z.object({ artifactIds: z.array(Uuid).max(10) }).strict(),
  ])
  .nullable();
export type ResponseValue = z.infer<typeof ResponseValue>;

/**
 * Body of PUT /attempts/:id/responses/:itemId.
 *
 * `seq` is client-assigned and monotonic per item; `idempotencyKey` is unique
 * per write, which is what makes replaying an offline outbox safe.
 */
export const SaveResponseInput = z.object({
  value: ResponseValue,
  seq: z.number().int().min(0).max(1_000_000),
  idempotencyKey: z
    .string()
    .trim()
    .min(8)
    .max(128)
    .regex(/^[A-Za-z0-9_:-]+$/, 'idempotencyKey may contain letters, digits, _ : and - only'),
  /** The device's clock at the moment of the answer. Recorded, never trusted. */
  clientTs: z.iso.datetime({ offset: true }).or(z.iso.datetime()).nullish(),
  flagged: z.boolean().nullish(),
  visited: z.boolean().default(true),
  /**
   * Pass 5: the exam session this write belongs to.
   *
   * Nullable because the Pass 3 integration path and the k6 harness have no
   * browser and claim no session — but once an attempt HAS a claimed session,
   * `save_response()` refuses a write that does not carry it. A superseded tab
   * answering alongside the window that replaced it is the collusion this
   * closes.
   */
  sessionId: ExamSessionId.nullish(),
});
export type SaveResponseInput = z.infer<typeof SaveResponseInput>;

/** Body of POST /attempts/:id/submit. Empty today, still parsed. */
export const SubmitAttemptInput = z.object({}).strict();
export type SubmitAttemptInput = z.infer<typeof SubmitAttemptInput>;

/** Body of POST /attempts/:id/heartbeat. */
export const HeartbeatInput = z
  .object({
    /** Optional, for diagnosing clock drift in the field. */
    clientNow: z.iso.datetime({ offset: true }).or(z.iso.datetime()).nullish(),
    /** Pass 5: so the server can tell this tab it has been superseded. */
    sessionId: ExamSessionId.nullish(),
  })
  .strict();
export type HeartbeatInput = z.infer<typeof HeartbeatInput>;

/** Body of POST /me/exams/:scheduleId/attempt — the lazy-build entry point. */
export const EnsureAttemptInput = z.object({}).strict();
export type EnsureAttemptInput = z.infer<typeof EnsureAttemptInput>;

/* ---------------------------------------------------------------------------
 * Views returned to the runner
 * ------------------------------------------------------------------------- */

export interface AttemptItemView {
  id: string;
  position: number;
  sectionId: string | null;
  questionVersionId: string;
  optionOrder: number[];
  maxMarks: number;
}

export interface AttemptResponseView {
  attemptItemId: string;
  value: unknown;
  seq: number;
  flagged: boolean;
  visited: boolean;
}

/**
 * One question as the candidate sees it: stem, options already in this
 * attempt's order, marks. There is no answer-key field, by construction.
 */
export interface CandidateQuestion {
  attemptItemId: string;
  position: number;
  sectionId: string | null;
  type: string;
  stemRich: string;
  payload: unknown;
  maxMarks: number;
  negativeMarks: number;
}

export interface AttemptScheduleView {
  id: string;
  name: string;
  opensAt: string;
  closesAt: string;
  timezone: string;
  lateStartLimitSec: number;
}

/** Everything the runner needs to render, and to re-render after a refresh. */
export interface AttemptStateView {
  attemptId: string;
  status: AttemptStatus;
  startedAt: string | null;
  deadlineAt: string | null;
  submittedAt: string | null;
  submitReason: string | null;
  /** Authoritative time. The runner's countdown is derived from this, never Date.now(). */
  serverNow: string;
  durationSec: number;
  graceSec: number;
  timeMultiplier: number;
  totalItems: number;
  totalMarks: number;
  schedule: AttemptScheduleView | null;
  /** The composed paper — answer keys are structurally absent. */
  paper: unknown;
  /** The questions themselves, empty until the attempt has started. */
  questions: CandidateQuestion[];
  /**
   * Pass 8. Files attached to artifact-answer items, keyed by attempt item.
   *
   * Carried in the attempt state rather than fetched by the control, so a reload
   * mid-exam shows the candidate what they attached before it — the Pass 3 rule
   * that one call restores everything. Empty for a paper with no file questions,
   * which costs nothing.
   */
  artifacts: Record<string, ArtifactView[]>;
  items: AttemptItemView[];
  responses: AttemptResponseView[];
  /**
   * Pass 5. Null for an attempt that has not started — there is nothing to
   * police before the paper is on screen. `countedEvents` inside it is the
   * SERVER's count, which is why a reload shows the real number rather than a
   * fresh zero.
   */
  integrity: IntegrityView | null;
  /**
   * Pass 9. The exam's proctoring policy, where this candidate stands in the
   * identity check, and the GATE that decides whether the timer may start.
   *
   * Loaded for a PRECREATED attempt too, deliberately and for the Pass 5 reason:
   * the consent screen has to state what is captured BEFORE anything is, and it
   * cannot do that without the policy. Null only when the attempt could not be
   * read at all — an unproctored exam reports `active: false`, which is a fact
   * the runner needs rather than an absence it has to interpret.
   */
  proctoring: ProctoringStateView | null;
}

/** One row of GET /me/exams. */
export const MyExamRow = z.object({
  scheduleId: Uuid,
  attemptId: Uuid.nullable(),
  title: z.string(),
  sessionName: z.string(),
  opensAt: z.string(),
  closesAt: z.string(),
  timezone: z.string(),
  lateStartLimitSec: z.number().int(),
  status: AttemptStatus.nullable(),
  totalItems: z.number().int(),
  totalMarks: z.number(),
});
export type MyExamRow = z.infer<typeof MyExamRow>;

/** Query of GET /api/v1/me/exams. */
export const MyExamsQuery = z.object({
  /** Include windows that have already closed. */
  includePast: z.enum(['true', 'false']).default('false'),
});
export type MyExamsQuery = z.infer<typeof MyExamsQuery>;
