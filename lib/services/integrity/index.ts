import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  COUNT_COALESCE_WINDOW_SEC,
  integrityDecision,
  integrityStateView,
  isCountableEvent,
  resolveIntegrity,
  type IntegrityEventType,
  type ResolvedIntegrity,
} from '@/lib/engine';
import {
  ClaimSessionInput,
  ReportIntegrityInput,
  type IntegrityReportView,
  type IntegrityView,
} from '@/lib/contracts';
import { createServiceRoleClient } from '@/lib/db/service';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Integrity signals, T1 (docs/BUILD-SPEC.md §14 — Pass 5).
 *
 * The one sentence this module exists to make true:
 *
 *   **The count and the suspend decision are the server's.**
 *
 * The browser reports what it saw. It does not say how many times it has
 * happened, it is not asked to, and there is no field in `ReportIntegrityInput`
 * through which it could. The count comes back from `record_integrity_event()`
 * as `count(*)` over rows, taken in the same transaction as the insert; the
 * engine turns that number into warn / suspend / nothing; and the suspension
 * itself is applied with the SERVICE-ROLE client so that "the server decided"
 * stays distinguishable from "the candidate's session asked".
 *
 * Clearing localStorage, wiping IndexedDB, reloading, opening a private window
 * or hand-crafting the request body changes none of it.
 */

/** The shape `get_attempt_integrity()` and `record_integrity_event()` return. */
interface IntegrityRpcRow {
  status?: string;
  paused?: boolean;
  countedEvents?: number;
  integrityTier?: string;
  integrity?: unknown;
  sessionValid?: boolean;
  activeSessionId?: string | null;
  deadlineAt?: string | null;
  submitReason?: string | null;
  serverNow?: string;
}

function mapRpcError(error: { message: string; code?: string }): Fail {
  if (error.code === 'P0002') return { error: 'Attempt not found', status: 404 };
  if (error.code === '42501') return { error: error.message, status: 403 };
  return { error: error.message, status: 400 };
}

/**
 * Reads an attempt's integrity policy and its authoritative count.
 *
 * Called on the runner's first paint and on every heartbeat, so a candidate who
 * reloads is shown the count the server holds rather than a fresh zero.
 */
export async function loadIntegrityState(
  supabase: Client,
  attemptId: string,
  sessionId?: string | null,
): Promise<{ view: IntegrityView; resolved: ResolvedIntegrity } | Fail> {
  const { data, error } = await supabase.rpc('get_attempt_integrity', {
    p_attempt_id: attemptId,
    ...(sessionId ? { p_session_id: sessionId } : {}),
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as IntegrityRpcRow;
  const resolved = resolveIntegrity(row.integrityTier, row.integrity);

  return {
    resolved,
    view: {
      ...integrityStateView(resolved, row.countedEvents ?? 0),
      sessionValid: row.sessionValid ?? true,
      paused: row.paused ?? false,
    },
  };
}

/**
 * Claims THE exam session for this attempt (§13: "single active exam session
 * per student").
 *
 * A second tab, a second browser or a second sign-in claims it and the previous
 * claimant stops being able to save answers — enforced in `save_response`, in
 * the database, not merely in the runner.
 */
export async function claimExamSession(
  supabase: Client,
  attemptId: string,
  input: unknown,
): Promise<
  | { claimed: boolean; superseded: boolean; sessionId: string; previousSessionId: string | null }
  | Fail
> {
  const parsed = ClaimSessionInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const { data, error } = await supabase.rpc('claim_exam_session', {
    p_attempt_id: attemptId,
    p_session_id: parsed.data.sessionId,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as {
    claimed?: boolean;
    superseded?: boolean;
    previousSessionId?: string | null;
  };

  return {
    claimed: row.claimed ?? false,
    superseded: row.superseded ?? false,
    sessionId: parsed.data.sessionId,
    previousSessionId: row.previousSessionId ?? null,
  };
}

/**
 * Records one reported signal and returns what the server decided.
 *
 * The sequence is deliberate and is the whole of the T1 mechanism:
 *
 *   1. the ENGINE says whether this TYPE can count (`isCountableEvent`) and how
 *      long the coalescing window is — one alt-tab fires `visibilitychange` and
 *      `blur` together, and burning two of three warnings on it is not what
 *      "Warning 1 of 3" means to a candidate;
 *   2. POSTGRES inserts the row, applies that window against the last counted
 *      row, and returns `count(*)`. Doing the window check in SQL is what makes
 *      two simultaneous reports impossible to double-count;
 *   3. the ENGINE turns the count into warn / suspend / nothing;
 *   4. on `suspend`, the SERVICE ROLE finalises the attempt through the Pass 3
 *      finalise path, so a suspended paper is final, late writes are refused,
 *      and grading picks it up like any other.
 */
export async function reportIntegrityEvent(
  supabase: Client,
  params: {
    attemptId: string;
    input: unknown;
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<{ result: IntegrityReportView } | Fail> {
  const parsed = ReportIntegrityInput.safeParse(params.input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  const input = parsed.data;
  const type = input.type as IntegrityEventType;

  const { data, error } = await supabase.rpc('record_integrity_event', {
    p_attempt_id: params.attemptId,
    p_type: type,
    p_countable: isCountableEvent(type),
    p_coalesce_sec: COUNT_COALESCE_WINDOW_SEC,
    p_detail: input.detail as never,
    ...(input.sessionId ? { p_session_id: input.sessionId } : {}),
    ...(input.clientTs ? { p_client_ts: input.clientTs } : {}),
    ...(params.ip ? { p_ip: params.ip } : {}),
    ...(params.userAgent ? { p_user_agent: params.userAgent.slice(0, 500) } : {}),
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as IntegrityRpcRow & { counted?: boolean };

  // The policy is read separately, as the candidate, through the same gated
  // function the runner uses. It is not sent with the event: a client that could
  // supply its own max_warnings would be deciding its own allowance.
  const state = await loadIntegrityState(supabase, params.attemptId, input.sessionId ?? null);
  if ('error' in state) return state;

  const decision = integrityDecision({
    integrity: state.resolved,
    countedEvents: row.countedEvents ?? state.view.countedEvents,
    counted: row.counted ?? false,
  });

  let status = row.status ?? 'IN_PROGRESS';
  let submittedAt: string | null = null;
  let submitReason: string | null = null;

  if (decision.action === 'suspend' && status === 'IN_PROGRESS') {
    const suspended = await suspendForIntegrity(params.attemptId, {
      countedEvents: decision.countedEvents,
      maxWarnings: decision.maxWarnings,
      triggeredBy: type,
    });

    if ('error' in suspended) return suspended;

    status = suspended.status;
    submittedAt = suspended.submittedAt;
    submitReason = suspended.submitReason;
  }

  return {
    result: {
      action: decision.action,
      warningNumber: decision.warningNumber,
      maxWarnings: decision.maxWarnings,
      warningsLeft: decision.warningsLeft,
      countedEvents: decision.countedEvents,
      counted: row.counted ?? false,
      status,
      paused: row.paused ?? false,
      sessionValid: row.sessionValid ?? true,
      submittedAt,
      submitReason,
    },
  };
}

/**
 * Ends the sitting, as the SYSTEM.
 *
 * The service-role client is the point, not a convenience. `suspend_attempt()`
 * is granted to `service_role` alone and guarded by `app.is_system_caller()`, so
 * routing the suspension through the candidate's own session would be
 * impossible — which is exactly the property wanted. A suspension that a
 * candidate's credentials could perform would be indistinguishable from one they
 * asked for, and the audit trail would not be able to tell an appeal panel which
 * it was.
 *
 * It reuses `finalize_attempt()` underneath, so the Pass 3 guarantees hold
 * unchanged: idempotent, audited, and late writes refused by both RLS and a
 * trigger.
 */
async function suspendForIntegrity(
  attemptId: string,
  detail: { countedEvents: number; maxWarnings: number; triggeredBy: string },
): Promise<{ status: string; submittedAt: string | null; submitReason: string | null } | Fail> {
  const service = createServiceRoleClient(
    'integrity suspension: ending a sitting is the SERVER\'s decision, and suspend_attempt() is granted to service_role only so it cannot be reached with a candidate\'s own credentials',
  );

  const { data, error } = await service.rpc('suspend_attempt', {
    p_attempt_id: attemptId,
    p_detail: detail as never,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as {
    status?: string;
    submittedAt?: string | null;
    submitReason?: string | null;
  };

  return {
    status: row.status ?? 'AUTO_SUBMITTED',
    submittedAt: row.submittedAt ?? null,
    submitReason: row.submitReason ?? 'integrity_suspended',
  };
}

/**
 * An attempt's integrity timeline, for the invigilator's detail view and for a
 * candidate reading their own record.
 *
 * Read through RLS: `integrity_events_select_own` for the candidate,
 * `integrity_events_select_staff` for delivery staff in the same org.
 */
export async function listIntegrityEvents(
  supabase: Client,
  attemptId: string,
  limit = 100,
): Promise<
  | {
      events: Array<{
        id: number;
        type: string;
        counted: boolean;
        warningNumber: number | null;
        detail: unknown;
        serverTs: string;
      }>;
    }
  | Fail
> {
  const { data, error } = await supabase
    .from('integrity_events')
    .select('id, type, counted, warning_number, detail_jsonb, server_ts')
    .eq('attempt_id', attemptId)
    .order('id', { ascending: false })
    .limit(Math.max(1, Math.min(limit, 500)));

  if (error) return { error: error.message, status: 400 };

  return {
    events: (data ?? []).map((row) => ({
      id: Number(row.id),
      type: row.type,
      counted: row.counted,
      warningNumber: row.warning_number,
      detail: row.detail_jsonb,
      serverTs: row.server_ts,
    })),
  };
}
