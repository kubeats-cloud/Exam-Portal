import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  canEnterSection,
  needsSectionState,
  resolveExamMode,
  sectionLockAtMs,
  sectionRemainingMs,
  sectionStatus,
  type ExamModeStateView,
  type ResolvedExamMode,
  type SectionLockReason,
  type SectionRuntime,
  type SectionView,
} from '@/lib/engine';
import { EnterSectionInput, FinishSectionInput } from '@/lib/contracts';
import { enqueueSectionLock } from '@/lib/queue';
import type { Database } from '@/lib/db/types';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Section navigation and per-section timing — the service half (Pass 10).
 *
 * Division of labour, exactly as Pass 3 set it for the exam clock:
 *
 *   lib/engine   decides — is this section open, how much time is left, may the
 *                candidate enter it, which sections entering it will lock
 *   this module  moves rows, calls the engine, and arms the lock job
 *   Postgres     enforces — `enter/finish_attempt_section()` re-check every rule
 *                and `save_response()` plus a trigger refuse a write into a
 *                closed section, so a client that never asked is still refused
 *
 * Nothing here re-implements a rule the engine owns, and nothing here reads a
 * clock to make a decision: `serverNow` comes from the database on every call.
 */

/** One `attempt_sections` row as the RPC returns it. */
interface SectionRow {
  sectionId: string | null;
  ord: number;
  title: string;
  durationSec: number | null;
  startedAt: string | null;
  deadlineAt: string | null;
  lockedAt: string | null;
  lockReason: string | null;
  enteredCount: number;
  positions: number[];
}

interface SectionStateRpc {
  attemptId: string;
  mode: Partial<ResolvedExamMode> | null;
  serverNow: string;
  currentSectionId: string | null;
  sections: SectionRow[];
}

const msOrNull = (iso: string | null): number | null =>
  iso ? new Date(iso).getTime() : null;

/**
 * The RPC's rows as the engine's runtime shape.
 *
 * ISO to epoch milliseconds happens here and in the two other places that hold
 * section rows (the save path's cheap read, and the runner's hook), because
 * `lib/engine` takes instants as numbers and never parses a date — which is what
 * makes every timing decision in it testable without a calendar.
 */
function toSectionRuntimes(rows: readonly SectionRow[]): SectionRuntime[] {
  return rows
    .filter((row): row is SectionRow & { sectionId: string } => row.sectionId !== null)
    .map((row) => ({
      sectionId: row.sectionId,
      ord: row.ord,
      title: row.title,
      durationSec: row.durationSec,
      startedAtMs: msOrNull(row.startedAt),
      deadlineAtMs: msOrNull(row.deadlineAt),
      lockedAtMs: msOrNull(row.lockedAt),
      lockReason: (row.lockReason as SectionLockReason | null) ?? null,
      positions: row.positions ?? [],
    }));
}

export interface SectionState {
  view: ExamModeStateView;
  mode: ResolvedExamMode;
  runtimes: SectionRuntime[];
  graceSec: number;
  serverNowMs: number;
}

/**
 * The exam's mode and this attempt's section state.
 *
 * Read through `get_attempt_sections()` rather than from the tables, because the
 * MODE lives in `exam_versions.settings_jsonb` and neither a candidate nor an
 * invigilator may read that (`can_read_exam()` excludes both). Pass 9 learned
 * what happens otherwise: `loadLiveBoard()` read the frozen settings as the
 * caller, got nothing back, and rendered a plausible default over the top of it
 * for three passes.
 */
export async function loadSectionState(
  supabase: Client,
  attemptId: string,
  graceSec?: number,
): Promise<{ state: SectionState } | Fail> {
  const { data, error } = await supabase.rpc('get_attempt_sections', {
    p_attempt_id: attemptId,
  });

  if (error) {
    return {
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    };
  }

  const payload = (data ?? {}) as unknown as SectionStateRpc;
  const mode = resolveExamMode({
    navigation: {
      mode: payload.mode?.navigation,
      allowBackward: payload.mode?.allowBackward,
      allowSectionReentry: payload.mode?.allowSectionReentry,
    },
    timing: { mode: payload.mode?.timing },
  });

  const runtimes = toSectionRuntimes(payload.sections ?? []);
  const serverNow = payload.serverNow ?? new Date().toISOString();
  const serverNowMs = new Date(serverNow).getTime();

  let grace = graceSec;
  if (grace === undefined) {
    const { data: attempt } = await supabase
      .from('attempts')
      .select('grace_sec')
      .eq('id', attemptId)
      .maybeSingle();
    grace = attempt?.grace_sec ?? 60;
  }

  const sections: SectionView[] = runtimes.map((runtime) => {
    const status = sectionStatus(runtime, grace, serverNowMs);
    return {
      sectionId: runtime.sectionId,
      ord: runtime.ord,
      title: runtime.title,
      durationSec: runtime.durationSec,
      startedAt: runtime.startedAtMs === null ? null : new Date(runtime.startedAtMs).toISOString(),
      deadlineAt:
        runtime.deadlineAtMs === null ? null : new Date(runtime.deadlineAtMs).toISOString(),
      lockedAt: runtime.lockedAtMs === null ? null : new Date(runtime.lockedAtMs).toISOString(),
      lockReason: runtime.lockReason,
      status,
      remainingMs: sectionRemainingMs(runtime, serverNowMs),
      positions: runtime.positions,
      /**
       * Reachable is `canEnterSection()`'s answer, not "is it unlocked".
       *
       * Under sectional navigation a later section is perfectly open and still
       * not reachable, because the candidate has to finish the one they are in
       * first — and asking the status alone said otherwise, which is how the
       * runner briefly offered a tab for Part C while Part A was still running.
       * The engine decides; the runner renders.
       */
      reachable: canEnterSection({
        mode,
        sections: runtimes,
        sectionId: runtime.sectionId,
        graceSec: grace,
        nowMs: serverNowMs,
      }).allowed,
    };
  });

  return {
    state: {
      view: {
        attemptId,
        mode,
        serverNow,
        currentSectionId: payload.currentSectionId ?? null,
        sections,
      },
      mode,
      runtimes,
      graceSec: grace,
      serverNowMs,
    },
  };
}

/**
 * Arms the delayed lock job for every section with a running clock.
 *
 * FAIL-SOFT, like every other queue call in this system: the worker's sweeper
 * reads `due_sections()` straight from the database, so a Redis outage delays a
 * section lock to the next sweep rather than leaving it open for ever. And the
 * write gate refuses on TIME rather than on the lock row, so even a section that
 * is never locked stops accepting answers at its deadline.
 *
 * `replace` is REQUIRED whenever a deadline may have moved — a pause/resume or
 * an invigilator's extension. BullMQ treats `add` with an existing custom job id
 * as a no-op rather than a reschedule; this is the Pass 4 trap that has now bitten
 * in four passes, so every caller here passes it.
 */
export async function armSectionLocks(
  state: SectionState,
  attemptId: string,
  replace = true,
): Promise<void> {
  if (!needsSectionState(state.mode)) return;

  for (const runtime of state.runtimes) {
    if (runtime.lockedAtMs !== null) continue;
    const lockAt = sectionLockAtMs(runtime, state.graceSec);
    if (lockAt === null) continue;

    const queued = await enqueueSectionLock(attemptId, runtime.sectionId, lockAt, replace);
    if (!queued.enqueued) {
      console.warn(
        `[attempt.sections] lock job not armed for ${attemptId}/${runtime.sectionId}: ${queued.reason}`,
      );
    }
  }
}

export interface SectionActionResult {
  attemptId: string;
  sectionId: string;
  /** Set by finish: the section the candidate was moved into, if any. */
  nextSectionId: string | null;
  state: ExamModeStateView;
}

function mapRpcError(error: { code?: string; message: string }): Fail {
  if (error.code === 'P0002') return { error: error.message, status: 404 };
  // 423 for every refusal: "this will never be accepted as sent" is what the
  // runner needs to know, and it is the code the save path already uses.
  if (error.code === '42501') return { error: error.message, status: 423 };
  return { error: error.message, status: 400 };
}

/**
 * POST /attempts/:id/sections/:sectionId/enter.
 *
 * The RPC applies the rules and returns the state; this arms the lock job for
 * whatever clock has just started. The engine's `canEnterSection()` is what the
 * RUNNER asks before offering the button — asking it again here would be a third
 * copy of the same decision, and the authoritative one is the RPC's.
 */
export async function enterSection(
  supabase: Client,
  params: { attemptId: string; sectionId: string; input: unknown },
): Promise<{ result: SectionActionResult } | Fail> {
  const parsed = EnterSectionInput.safeParse(params.input ?? {});
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const { error } = await supabase.rpc('enter_attempt_section', {
    p_attempt_id: params.attemptId,
    p_section_id: params.sectionId,
    ...(parsed.data.sessionId ? { p_session_id: parsed.data.sessionId } : {}),
  });

  if (error) return mapRpcError(error);

  // Re-read rather than trusting the RPC's embedded copy: one path produces the
  // view the runner renders, so the shape cannot drift between endpoints.
  const state = await loadSectionState(supabase, params.attemptId);
  if ('error' in state) return state;

  await armSectionLocks(state.state, params.attemptId);

  return {
    result: {
      attemptId: params.attemptId,
      sectionId: params.sectionId,
      nextSectionId: null,
      state: state.state.view,
    },
  };
}

/**
 * POST /attempts/:id/sections/:sectionId/finish.
 *
 * Under sectional navigation the RPC locks this section AND opens the next one
 * in the same transaction. Two requests would leave a crash between them with a
 * locked section and nowhere to be.
 */
export async function finishSection(
  supabase: Client,
  params: { attemptId: string; sectionId: string; input: unknown },
): Promise<{ result: SectionActionResult } | Fail> {
  const parsed = FinishSectionInput.safeParse(params.input ?? {});
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const { data, error } = await supabase.rpc('finish_attempt_section', {
    p_attempt_id: params.attemptId,
    p_section_id: params.sectionId,
    ...(parsed.data.sessionId ? { p_session_id: parsed.data.sessionId } : {}),
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { nextSectionId?: string | null };

  const state = await loadSectionState(supabase, params.attemptId);
  if ('error' in state) return state;

  await armSectionLocks(state.state, params.attemptId);

  return {
    result: {
      attemptId: params.attemptId,
      sectionId: params.sectionId,
      nextSectionId: row.nextSectionId ?? null,
      state: state.state.view,
    },
  };
}

/**
 * Lock whatever is overdue — the worker's action, as service_role.
 *
 * `p_attempt_id` null is the sweeper's whole-database pass; a value is the
 * delayed job for one attempt. Both go through the same RPC, which applies the
 * same predicate, so the precise path and the safety net cannot disagree about
 * what "overdue" means.
 */
export async function lockDueSections(
  service: Client,
  params: { attemptId?: string | null; limit?: number } = {},
): Promise<{ checked: number; locked: number } | Fail> {
  const { data, error } = await service.rpc('lock_due_sections', {
    ...(params.attemptId ? { p_attempt_id: params.attemptId } : {}),
    p_limit: params.limit ?? 500,
  });

  if (error) return { error: error.message, status: 400 };

  const row = (data ?? {}) as { checked?: number; locked?: number };
  return { checked: row.checked ?? 0, locked: row.locked ?? 0 };
}
