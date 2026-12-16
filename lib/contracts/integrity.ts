import { z } from 'zod';
import {
  CLIENT_REPORTABLE_EVENT_TYPES,
  MAX_EXTENSION_SEC,
  MAX_REOPEN_ALLOWANCE_SEC,
  MAX_WARNINGS_CEILING,
} from '@/lib/engine';
import { Uuid } from './primitives';

/**
 * Integrity and invigilation contracts (docs/BUILD-SPEC.md §6, §12, §13 — Pass 5).
 *
 * Rule (§13): every API input is validated here before a handler touches it.
 * Two of these schemas are doing security work rather than shape-checking:
 *
 *   * `ReportIntegrityInput.type` accepts only what a BROWSER can observe. The
 *     server-written types (`auto_suspended`, `attempt_reopened`,
 *     `session_superseded`, …) are refused at the edge, and refused again by
 *     `record_integrity_event()` — a client that could post them could forge the
 *     timeline an appeal would be decided on.
 *   * Nothing here accepts a COUNT. The count is the server's and arrives from
 *     nowhere else; there is deliberately no field for a client to send one.
 */

/* ---------------------------------------------------------------------------
 * Settings — exam_versions.settings_jsonb.integrity
 * ------------------------------------------------------------------------- */

/**
 * The enum members are SPELLED OUT here rather than derived from the engine's
 * arrays, so Zod infers a union of literals instead of `string`. The price is
 * two lists; `__tests__/contracts.test.ts` asserts they match the engine's,
 * which is cheaper than losing the types everywhere downstream.
 */
export const IntegrityOnExceed = z.enum(['suspend_and_submit', 'warn_only']);
export type IntegrityOnExceed = z.infer<typeof IntegrityOnExceed>;

/**
 * Stored in snake_case — the shape the Pass 5 brief fixes, and the one a frozen
 * published version will carry forever. camelCase is accepted on the way in and
 * folded, so a hand-written integration can spell it either way.
 */
export const IntegritySettingsInput = z.preprocess(
  (value) => {
    if (typeof value !== 'object' || value === null) return value;
    const source = value as Record<string, unknown>;
    const pick = (snake: string, camel: string) =>
      source[snake] !== undefined ? source[snake] : source[camel];
    return {
      fullscreen_required: pick('fullscreen_required', 'fullscreenRequired'),
      max_warnings: pick('max_warnings', 'maxWarnings'),
      on_exceed: pick('on_exceed', 'onExceed'),
    };
  },
  z.object({
    fullscreen_required: z.boolean().default(true),
    max_warnings: z.number().int().min(0).max(MAX_WARNINGS_CEILING).default(3),
    on_exceed: IntegrityOnExceed.default('suspend_and_submit'),
  }),
);
export type IntegritySettingsInput = z.infer<typeof IntegritySettingsInput>;

/* ---------------------------------------------------------------------------
 * The runner's two inputs
 * ------------------------------------------------------------------------- */

/**
 * A session id is opaque to the server: it only ever has to be comparable and
 * unguessable. The runner uses `crypto.randomUUID()`.
 */
export const ExamSessionId = z
  .string()
  .trim()
  .min(8)
  .max(128)
  .regex(/^[A-Za-z0-9_:-]+$/, 'a session id may contain letters, digits, _ : and - only');

export const ClaimSessionInput = z.object({ sessionId: ExamSessionId }).strict();
export type ClaimSessionInput = z.infer<typeof ClaimSessionInput>;

/**
 * Body of POST /api/v1/attempts/:id/integrity.
 *
 * `detail` is bounded and free-form: it carries what the browser saw (which
 * document.visibilityState, whether it was still in fullscreen) for an
 * invigilator to read later. It is evidence, never input to a decision.
 */
export const ClientIntegrityEventType = z.enum([
  'visibility_hidden',
  'window_blur',
  'fullscreen_exit',
  'fullscreen_entered',
  'copy_blocked',
  'paste_blocked',
  'context_menu_blocked',
]);
export type ClientIntegrityEventType = z.infer<typeof ClientIntegrityEventType>;

export const ReportIntegrityInput = z
  .object({
    type: ClientIntegrityEventType,
    sessionId: ExamSessionId.nullish(),
    detail: z.record(z.string().max(64), z.union([z.string().max(256), z.number(), z.boolean(), z.null()])).default({}),
    /** The device's clock when it noticed. Recorded, never trusted. */
    clientTs: z.iso.datetime({ offset: true }).or(z.iso.datetime()).nullish(),
  })
  .strict();
export type ReportIntegrityInput = z.infer<typeof ReportIntegrityInput>;

export const isClientReportableType = (value: string): value is ClientIntegrityEventType =>
  (CLIENT_REPORTABLE_EVENT_TYPES as readonly string[]).includes(value);

/* ---------------------------------------------------------------------------
 * The invigilator's five actions
 * ------------------------------------------------------------------------- */

export const InvigilatorAction = z.enum(['pause', 'resume', 'extend', 'reopen', 'unlock']);
export type InvigilatorAction = z.infer<typeof InvigilatorAction>;

/** Every action carries a reason. An unexplained intervention is not auditable. */
const Reason = z.string().trim().max(1000).default('');

export const PauseAttemptInput = z.object({ reason: Reason }).strict();
export type PauseAttemptInput = z.infer<typeof PauseAttemptInput>;

export const ResumeAttemptInput = z.object({ reason: Reason }).strict();
export type ResumeAttemptInput = z.infer<typeof ResumeAttemptInput>;

export const ExtendAttemptInput = z
  .object({
    extraSec: z.number().int().min(1).max(MAX_EXTENSION_SEC),
    reason: Reason,
  })
  .strict();
export type ExtendAttemptInput = z.infer<typeof ExtendAttemptInput>;

export const ReopenAttemptInput = z
  .object({
    allowanceSec: z.number().int().min(1).max(MAX_REOPEN_ALLOWANCE_SEC).default(900),
    reason: Reason,
  })
  .strict();
export type ReopenAttemptInput = z.infer<typeof ReopenAttemptInput>;

export const UnlockLoginInput = z
  .object({
    userId: Uuid,
    /** Null clears every bucket for the account; a value clears one machine. */
    ip: z.string().trim().max(64).nullish(),
    reason: Reason,
  })
  .strict();
export type UnlockLoginInput = z.infer<typeof UnlockLoginInput>;

/* ---------------------------------------------------------------------------
 * Views
 * ------------------------------------------------------------------------- */

/** What the runner is told about its standing. Never what it is asked. */
export interface IntegrityView {
  tier: 'T0' | 'T1';
  enforced: boolean;
  fullscreenRequired: boolean;
  maxWarnings: number;
  onExceed: 'suspend_and_submit' | 'warn_only';
  countedEvents: number;
  warningsLeft: number;
  /** False once a newer session has claimed this attempt. */
  sessionValid: boolean;
  paused: boolean;
}

/** The answer to one reported event. */
export interface IntegrityReportView {
  action: 'none' | 'warn' | 'suspend';
  warningNumber: number;
  maxWarnings: number;
  warningsLeft: number;
  countedEvents: number;
  counted: boolean;
  status: string;
  paused: boolean;
  sessionValid: boolean;
  /** Set when the action was `suspend`. */
  submittedAt: string | null;
  submitReason: string | null;
}

/** One row of the invigilator's live board. */
export interface LiveAttemptRow {
  attemptId: string;
  userId: string;
  fullName: string;
  email: string;
  status: string;
  paused: boolean;
  pausedTotalSec: number;
  startedAt: string | null;
  deadlineAt: string | null;
  submittedAt: string | null;
  submitReason: string | null;
  lastSeenAt: string | null;
  presence: 'online' | 'slow' | 'stale' | 'never_seen';
  totalItems: number;
  answered: number;
  flagged: number;
  progressPercent: number;
  countedEvents: number;
  lastEventType: string | null;
  lastEventAt: string | null;
  reopenedCount: number;
  hasSession: boolean;
  /** Seconds left on the server's clock, so the board does not trust the browser. */
  remainingSec: number | null;
  /**
   * Pass 9. Where this candidate stands in the identity check (BUILD-SPEC §15.1).
   *
   * Null on an exam with no identity check, and also on one where the candidate
   * has not reached the consent screen yet — the board distinguishes those by
   * the exam-level `proctoring` flag, because "not asked yet" at 09:02 is
   * ordinary and at 09:40 is somebody who needs help.
   *
   * Read from `attempt_identity` directly rather than threaded through
   * `schedule_live_view()`: that function's RETURNS TABLE cannot be altered by
   * `create or replace`, and a DROP re-applies Supabase's default privileges
   * (the Pass 7 grant trap). One indexed select per board poll is the cheaper
   * side of that trade.
   */
  identity: {
    consent: 'consented' | 'declined' | null;
    captured: boolean;
    verdict: 'pending' | 'verified' | 'rejected';
    bypassed: boolean;
  } | null;
}

export interface LiveBoardView {
  scheduleId: string;
  scheduleName: string;
  examTitle: string;
  opensAt: string;
  closesAt: string;
  timezone: string;
  serverNow: string;
  integrityTier: 'T0' | 'T1';
  maxWarnings: number;
  /** Pass 9: the exam's proctoring policy, so the board can label the column. */
  proctoring: {
    active: boolean;
    identityCheck: boolean;
    liveSnapshots: boolean;
    snapshotIntervalSec: number | null;
    retentionDays: number;
  };
  rows: LiveAttemptRow[];
  counts: {
    total: number;
    notStarted: number;
    inProgress: number;
    paused: number;
    submitted: number;
    suspended: number;
    flaggedForIntegrity: number;
    offline: number;
    /** Pass 9: captured, awaiting a human's verdict. */
    identityPending: number;
    /** Pass 9: consented or not asked, with no photograph yet. */
    identityOutstanding: number;
    identityRejected: number;
    identityDeclined: number;
  };
}

/** Query of GET /api/v1/schedules/:id/live. */
export const LiveBoardQuery = z
  .object({
    /** Opaque to the client; it just hands back what it was given. */
    since: z.iso.datetime({ offset: true }).or(z.iso.datetime()).nullish(),
  })
  .strict();
export type LiveBoardQuery = z.infer<typeof LiveBoardQuery>;
