import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  autoSubmitAtMs,
  presenceFrom,
  progressPercent,
  resolveIntegrity,
  resolveProctoring,
  validateExtension,
  validateReopenAllowance,
} from '@/lib/engine';
import {
  ExtendAttemptInput,
  PauseAttemptInput,
  ReopenAttemptInput,
  ResumeAttemptInput,
  UnlockLoginInput,
  type LiveAttemptRow,
  type LiveBoardView,
} from '@/lib/contracts';
import { enqueueAutoSubmit } from '@/lib/queue';
import { armSectionLocks, loadSectionState } from '@/lib/services/attempts/sections';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * The invigilator's live view and five actions (docs/BUILD-SPEC.md §12).
 *
 * Division of labour, as everywhere else in this codebase:
 *
 *   lib/engine  decides — is this action legal from here, how long may an
 *                         extension be, is a candidate online or gone
 *   this module moves    — it calls one RPC per action and re-arms the queue
 *   Postgres    enforces — the role check, the transition, and the three rows
 *                         (invigilator_actions, audit_log, integrity_events)
 *                         written in the SAME transaction as the change
 *
 * Nothing here decides who may act. Every RPC below checks
 * `app.can_invigilate_attempt()` itself, so a button rendered to the wrong
 * person still changes nothing.
 */

function mapRpcError(error: { message: string; code?: string }): Fail {
  if (error.code === 'P0002') return { error: 'Attempt not found', status: 404 };
  if (error.code === '42501') return { error: error.message, status: 403 };
  if (error.code === '22023') return { error: error.message, status: 400 };
  if (error.code === '40001') return { error: error.message, status: 409 };
  return { error: error.message, status: 400 };
}

function invalid(parsed: { error: { issues: Array<{ path: PropertyKey[]; message: string }> } }): Fail {
  return {
    error: 'Validation failed',
    status: 400,
    details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  };
}

/* ---------------------------------------------------------------------------
 * The live board
 * ------------------------------------------------------------------------- */

/**
 * A schedule's sitting, as it stands right now.
 *
 * SHORT-POLL, not WebSocket. §12 names `GET /schedules/:id/live (WS)`; the brief
 * allows either, and a poll is the right trade here. The app is a Next.js route
 * handler on a Node host with no socket server of its own, Supabase Realtime
 * would mean exposing these tables to a channel and re-deriving the authority
 * check in a second place, and the data is a per-candidate row that changes on a
 * 30-second heartbeat. A five-second poll of one indexed query is less moving
 * machinery for the same freshness — and it degrades to "slightly stale" rather
 * than "silently disconnected", which on exam day is the better failure.
 *
 * Presence is computed by lib/engine from `last_seen_at`, not stored: "two
 * missed heartbeats is a lost candidate" is then a tested rule rather than a
 * number buried in SQL.
 */
export async function loadLiveBoard(
  supabase: Client,
  scheduleId: string,
): Promise<{ board: LiveBoardView } | Fail> {
  const { data: schedule, error: scheduleError } = await supabase
    .from('schedules')
    .select('id, name, opens_at, closes_at, timezone, exam_version_id')
    .eq('id', scheduleId)
    .maybeSingle();

  if (scheduleError) return { error: scheduleError.message, status: 400 };
  // RLS hides a schedule outside the caller's org, so absent is also forbidden.
  if (!schedule) return { error: 'Exam session not found', status: 404 };

  /**
   * The exam's delivery policy, through an RPC rather than a direct read.
   *
   * Pass 5 read `exam_versions.settings_jsonb` here with the CALLER's client —
   * which silently returned nothing for an invigilator, because
   * `exam_versions_select` is `app.can_read_exam()` and that admits the exam's
   * owner, org admins and reviewers but not the role this board exists for. The
   * fallback then rendered "tier T0 · 3 warnings allowed" over the top of
   * whatever the exam actually said, and the exam title came back blank.
   *
   * It survived three passes because those defaults look plausible. Pass 9
   * caught it at once, because "identity check off" on an exam that has one does
   * not look plausible at all.
   *
   * `schedule_delivery_policy()` returns the four things a board needs, to
   * anybody who may watch the sitting, and nothing about how the paper was built
   * — widening `can_read_exam()` instead would have handed invigilators the
   * draft papers and pool filters as well.
   */
  const { data: policyRow, error: policyError } = await supabase.rpc(
    'schedule_delivery_policy',
    { p_schedule_id: scheduleId },
  );

  if (policyError) return mapRpcError(policyError);

  const policy = (policyRow ?? {}) as {
    examTitle?: string;
    integrityTier?: string;
    integrity?: unknown;
    proctoring?: unknown;
  };

  const integrity = resolveIntegrity(policy.integrityTier, policy.integrity);
  // Pass 9. The engine resolves it, here as everywhere else.
  const proctoring = resolveProctoring(policy.proctoring);
  const examTitle = policy.examTitle ?? '';

  const { data, error } = await supabase.rpc('schedule_live_view', {
    p_schedule_id: scheduleId,
  });

  if (error) return mapRpcError(error);

  /**
   * Pass 9. The identity records for this sitting, in one query.
   *
   * RLS is the authorisation: `attempt_identity_select_staff` admits delivery
   * staff for a sitting they may watch, and nobody else. Skipped entirely when
   * the exam has no identity check, so an unproctored cohort's board costs
   * exactly what it did in Pass 5.
   */
  const identityByAttempt = new Map<string, LiveAttemptRow['identity']>();
  if (proctoring.identityCheck) {
    const { data: identities } = await supabase
      .from('attempt_identity')
      .select('attempt_id, consent, id_card_asset_id, face_asset_id, verdict, bypassed_at')
      .eq('schedule_id', scheduleId);

    for (const row of identities ?? []) {
      identityByAttempt.set(row.attempt_id, {
        consent: (row.consent as 'consented' | 'declined' | null) ?? null,
        captured: Boolean(row.id_card_asset_id ?? row.face_asset_id),
        verdict: (row.verdict as 'pending' | 'verified' | 'rejected') ?? 'pending',
        bypassed: row.bypassed_at !== null,
      });
    }
  }

  const nowMs = Date.now();
  const rows: LiveAttemptRow[] = (data ?? []).map((row) => {
    const lastSeenMs = row.last_seen_at ? Date.parse(row.last_seen_at) : null;
    const deadlineMs = row.deadline_at ? Date.parse(row.deadline_at) : null;

    return {
      attemptId: row.attempt_id,
      userId: row.user_id,
      fullName: row.full_name,
      email: row.email,
      status: row.status,
      paused: row.paused,
      pausedTotalSec: row.paused_total_sec,
      startedAt: row.started_at,
      deadlineAt: row.deadline_at,
      submittedAt: row.submitted_at,
      submitReason: row.submit_reason,
      lastSeenAt: row.last_seen_at,
      presence: presenceFrom(lastSeenMs, nowMs),
      totalItems: row.total_items,
      answered: row.answered,
      flagged: row.flagged,
      progressPercent: progressPercent(row.answered, row.total_items),
      countedEvents: row.counted_events,
      lastEventType: row.last_event_type,
      lastEventAt: row.last_event_at,
      reopenedCount: row.reopened_count,
      hasSession: row.has_session,
      // The server's clock, so the board never shows a candidate more time than
      // they have because the invigilator's laptop is fast.
      remainingSec:
        deadlineMs === null || row.status !== 'IN_PROGRESS'
          ? null
          : Math.max(0, Math.floor((deadlineMs - nowMs) / 1000)),
      /**
       * Absent on a proctored exam means "has not reached the consent screen",
       * which is a real state the board must be able to show — not a null the
       * UI has to guess about.
       */
      identity: proctoring.identityCheck
        ? (identityByAttempt.get(row.attempt_id) ?? {
            consent: null,
            captured: false,
            verdict: 'pending' as const,
            bypassed: false,
          })
        : null,
    };
  });

  const live = rows.filter((row) => row.status === 'IN_PROGRESS');

  return {
    board: {
      scheduleId,
      scheduleName: schedule.name,
      examTitle,
      opensAt: schedule.opens_at,
      closesAt: schedule.closes_at,
      timezone: schedule.timezone,
      serverNow: new Date(nowMs).toISOString(),
      integrityTier: integrity.tier,
      maxWarnings: integrity.maxWarnings,
      proctoring: {
        active: proctoring.active,
        identityCheck: proctoring.identityCheck,
        liveSnapshots: proctoring.liveSnapshots,
        snapshotIntervalSec: proctoring.snapshotIntervalSec,
        retentionDays: proctoring.retentionDays,
      },
      rows,
      counts: {
        total: rows.length,
        notStarted: rows.filter((row) => row.status === 'PRECREATED').length,
        inProgress: live.length,
        paused: rows.filter((row) => row.paused).length,
        submitted: rows.filter(
          (row) => row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED',
        ).length,
        suspended: rows.filter((row) => row.submitReason === 'integrity_suspended').length,
        flaggedForIntegrity: rows.filter((row) => row.countedEvents > 0).length,
        // Only a candidate who should be answering can be "offline".
        offline: live.filter((row) => row.presence === 'stale' || row.presence === 'never_seen')
          .length,
        /**
         * Pass 9. Four numbers, because they are four different jobs for the
         * invigilator: look at some photographs; go and help somebody whose
         * camera will not work; deal with a rejection; and know who is sitting
         * the alternative.
         */
        identityPending: rows.filter(
          (row) => row.identity?.captured && row.identity.verdict === 'pending',
        ).length,
        identityOutstanding: rows.filter(
          (row) =>
            row.identity !== null &&
            !row.identity.bypassed &&
            row.identity.consent !== 'declined' &&
            !row.identity.captured &&
            row.status === 'PRECREATED',
        ).length,
        identityRejected: rows.filter((row) => row.identity?.verdict === 'rejected').length,
        identityDeclined: rows.filter((row) => row.identity?.consent === 'declined').length,
      },
    },
  };
}

/** The invigilator's view of one attempt's interventions. */
export async function listInvigilatorActions(
  supabase: Client,
  attemptId: string,
  limit = 50,
): Promise<
  | {
      actions: Array<{
        id: number;
        action: string;
        actorId: string | null;
        reason: string;
        detail: unknown;
        ts: string;
      }>;
    }
  | Fail
> {
  const { data, error } = await supabase
    .from('invigilator_actions')
    .select('id, action, actor_id, reason, detail_jsonb, ts')
    .eq('attempt_id', attemptId)
    .order('id', { ascending: false })
    .limit(Math.max(1, Math.min(limit, 200)));

  if (error) return { error: error.message, status: 400 };

  return {
    actions: (data ?? []).map((row) => ({
      id: Number(row.id),
      action: row.action,
      actorId: row.actor_id,
      reason: row.reason,
      detail: row.detail_jsonb,
      ts: row.ts,
    })),
  };
}

/* ---------------------------------------------------------------------------
 * The five actions
 * ------------------------------------------------------------------------- */

export interface ActionResult {
  attemptId: string;
  paused?: boolean;
  deadlineAt?: string | null;
  status?: string;
  detail?: Record<string, unknown>;
}

export async function pauseAttempt(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ result: ActionResult } | Fail> {
  const parsed = PauseAttemptInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const { data, error } = await supabase.rpc('pause_attempt', {
    p_attempt_id: attemptId,
    p_reason: parsed.data.reason,
  });
  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { pausedAt?: string; deadlineAt?: string | null };
  return {
    result: {
      attemptId,
      paused: true,
      deadlineAt: row.deadlineAt ?? null,
      detail: { pausedAt: row.pausedAt ?? null },
    },
  };
}

/**
 * Resume, and re-arm the auto-submit job for the NEW deadline.
 *
 * The re-arm uses `replace: true`. BullMQ treats `add` with an existing job id
 * as a no-op rather than a reschedule, so without it the job armed at start
 * would keep its original delay and auto-submit the candidate at the old time —
 * exactly the trap Pass 4 documented for the close-time release job. Fail-soft
 * as always: if the queue is unreachable the sweeper finalises from
 * `due_attempts()`, which now skips paused attempts for the same reason.
 */
export async function resumeAttempt(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ result: ActionResult } | Fail> {
  const parsed = ResumeAttemptInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const { data, error } = await supabase.rpc('resume_attempt', {
    p_attempt_id: attemptId,
    p_reason: parsed.data.reason,
  });
  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { deadlineAt?: string; pausedSec?: number };
  if (row.deadlineAt) await rearmAutoSubmit(supabase, attemptId, row.deadlineAt);
  // Pass 10: the RPC pushed every open section's deadline out by the paused
  // seconds, so the lock jobs armed against the old ones have to move too.
  await rearmSectionLocks(supabase, attemptId);

  return {
    result: {
      attemptId,
      paused: false,
      deadlineAt: row.deadlineAt ?? null,
      detail: { pausedSec: row.pausedSec ?? 0 },
    },
  };
}

export async function extendAttempt(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ result: ActionResult } | Fail> {
  const parsed = ExtendAttemptInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  // The engine owns the bounds; the schema is the shape check, this is the rule.
  const extension = validateExtension(parsed.data.extraSec);
  if (!extension.ok) {
    return { error: extension.errors.map((e) => e.message).join('; '), status: 400 };
  }

  const { data, error } = await supabase.rpc('extend_attempt', {
    p_attempt_id: attemptId,
    p_extra_sec: extension.value,
    p_reason: parsed.data.reason,
  });
  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { deadlineAt?: string };
  if (row.deadlineAt) await rearmAutoSubmit(supabase, attemptId, row.deadlineAt);
  // Pass 10: the extension moved the open sections' deadlines with the exam's.
  // Without this the candidate would be given the extra time and then locked out
  // of the section they are working in at its old deadline anyway.
  await rearmSectionLocks(supabase, attemptId);

  return {
    result: {
      attemptId,
      deadlineAt: row.deadlineAt ?? null,
      detail: { extraSec: extension.value },
    },
  };
}

/**
 * Reopen a finalised or suspended attempt on a new deadline.
 *
 * Three things have to come right, and missing any one of them would leave a
 * reopened candidate worse off than before:
 *
 *   * the AUTO-SUBMIT job is re-armed for the new deadline (`replace: true`, as
 *     above);
 *   * the GRADING job must be replaceable when the candidate submits again.
 *     BullMQ would otherwise recognise `grade-<attemptId>` from the first
 *     submission and silently drop the second, leaving the candidate's final
 *     mark as the one from before the reopen. `enqueueGrading` replaces for
 *     exactly this reason; nothing is queued HERE, because there is nothing to
 *     grade until they submit;
 *   * the attempt's SESSION is cleared by the RPC, so the runner has to claim a
 *     fresh one before it can write again.
 *
 * The held result and its grades are deleted by the RPC. That is not tidiness:
 * the grading sweeper looks for "finalised attempts with no results row", so a
 * stale row would make the re-submitted paper invisible to the safety net.
 */
export async function reopenAttempt(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<{ result: ActionResult } | Fail> {
  const parsed = ReopenAttemptInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const allowance = validateReopenAllowance(parsed.data.allowanceSec);
  if (!allowance.ok) {
    return { error: allowance.errors.map((e) => e.message).join('; '), status: 400 };
  }

  const { data, error } = await supabase.rpc('reopen_attempt', {
    p_attempt_id: attemptId,
    p_allowance_sec: allowance.value,
    p_reason: parsed.data.reason,
  });
  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { deadlineAt?: string; graceSec?: number };
  if (row.deadlineAt) await rearmAutoSubmit(supabase, attemptId, row.deadlineAt, row.graceSec);
  /**
   * Pass 10: a reopen UNLOCKED the sections and reset their clocks, so there is
   * nothing left to lock until the candidate enters one. Re-arming is still the
   * right call — it REMOVES the stale jobs from before the reopen, which would
   * otherwise fire against the new sitting and lock a section the candidate has
   * only just been given back.
   */
  await rearmSectionLocks(supabase, attemptId);

  return {
    result: {
      attemptId,
      status: 'IN_PROGRESS',
      deadlineAt: row.deadlineAt ?? null,
      detail: { allowanceSec: allowance.value },
    },
  };
}

export async function unlockLogin(
  supabase: Client,
  input: unknown,
): Promise<{ result: { userId: string; bucketsCleared: number } } | Fail> {
  const parsed = UnlockLoginInput.safeParse(input);
  if (!parsed.success) return invalid(parsed);

  const { data, error } = await supabase.rpc('unlock_login', {
    p_user_id: parsed.data.userId,
    p_reason: parsed.data.reason,
    ...(parsed.data.ip ? { p_ip: parsed.data.ip } : {}),
  });
  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { bucketsCleared?: number };
  return {
    result: { userId: parsed.data.userId, bucketsCleared: row.bucketsCleared ?? 0 },
  };
}

/**
 * Moves every per-section lock job to its new deadline (Pass 10).
 *
 * Fail-soft like `rearmAutoSubmit`: a queue outage delays a section lock to the
 * next sweep rather than failing an invigilator's action that has already been
 * applied and audited — and the write gate refuses on TIME rather than on the
 * lock row, so even a lost job cannot let a candidate answer past a section
 * deadline.
 */
async function rearmSectionLocks(supabase: Client, attemptId: string): Promise<void> {
  const state = await loadSectionState(supabase, attemptId);
  if ('error' in state) {
    console.warn(`[invigilation] section locks not re-armed for ${attemptId}: ${state.error}`);
    return;
  }
  await armSectionLocks(state.state, attemptId);
}

/**
 * Moves the delayed auto-submit job to a new deadline.
 *
 * `replace: true` is the load-bearing part — see resumeAttempt's comment.
 * Fail-soft: a queue outage delays the auto-submit to the next sweep rather than
 * failing the invigilator's action, which has already been applied and audited.
 */
async function rearmAutoSubmit(
  supabase: Client,
  attemptId: string,
  deadlineAt: string,
  graceSec?: number,
): Promise<void> {
  let grace = graceSec;
  if (grace === undefined) {
    const { data } = await supabase
      .from('attempts')
      .select('grace_sec')
      .eq('id', attemptId)
      .maybeSingle();
    grace = data?.grace_sec ?? 60;
  }

  const queued = await enqueueAutoSubmit(
    attemptId,
    autoSubmitAtMs(Date.parse(deadlineAt), grace),
    true,
  );
  if (!queued.enqueued) {
    console.warn(`[invigilation] auto-submit not re-armed for ${attemptId}: ${queued.reason}`);
  }
}
