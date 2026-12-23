import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/database.types';
import type { LiveBoardView } from '@/lib/contracts';
import { resolveIntegrity, type ResolvedIntegrity } from '@/lib/engine';
import { loadLiveBoard } from '@/lib/services/invigilation';

/**
 * What every invigilator screen needs: which sittings there are, and which one
 * is being watched.
 *
 * ## Why a "selected sitting" exists at all
 *
 * The reference prototype has exactly one examination happening, so its live
 * overview, incident review, identity queue and session directory are all
 * global. A real university has several sittings in a day and an invigilator is
 * assigned to one hall. Every screen therefore carries the same sitting picker
 * and reads one board — which is also the only shape the data comes in:
 * `schedule_live_view()` is per schedule, by design, because the authority
 * check `app.can_invigilate_attempt()` is per attempt.
 *
 * It decides nothing: RLS (`schedules_select_staff`) is what limits the list to
 * sittings this invigilator's org runs, and every action re-checks in Postgres.
 */

/** A window that closed within the last day is still worth reaching: results
    get queried, and a reopen is most often needed just after a sitting ends. */
const RECENTLY_CLOSED_MS = 24 * 3600_000;

export interface Sitting {
  id: string;
  name: string;
  examTitle: string;
  opensAt: string;
  closesAt: string;
  timezone: string;
  state: 'open' | 'scheduled' | 'closed';
  opensLabel: string;
  closesLabel: string;
}

/** Rendered in the schedule's own timezone — the lab's clock, not the server's. */
export function formatIn(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

/** A time of day, for an event timeline. */
export function timeIn(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

/**
 * Every sitting this invigilator can reach, nearest first.
 *
 * One clock reading for the whole render, taken by the caller: this console is
 * force-dynamic, so reading a clock is legitimate, but doing it twice would let
 * a tile disagree with the rows the query returned.
 */
export async function listSittings(
  supabase: SupabaseClient<Database>,
  nowMs: number,
): Promise<{ sittings: Sitting[]; error: string | null }> {
  const nowIso = new Date(nowMs).toISOString();

  const { data, error } = await supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, status,
       exam_versions!schedules_exam_version_id_fkey (
         exams!exam_versions_exam_id_fkey ( title )
       )`,
    )
    .neq('status', 'cancelled')
    .gte('closes_at', new Date(nowMs - RECENTLY_CLOSED_MS).toISOString())
    .order('opens_at')
    .limit(50);

  if (error) {
    return {
      sittings: [],
      error: 'The sittings could not be loaded. Reload the page to try again.',
    };
  }

  const sittings = data.map((schedule): Sitting => ({
    id: schedule.id,
    name: schedule.name || 'Untitled sitting',
    examTitle: schedule.exam_versions?.exams?.title ?? 'Exam',
    opensAt: schedule.opens_at,
    closesAt: schedule.closes_at,
    timezone: schedule.timezone,
    state:
      schedule.opens_at <= nowIso && schedule.closes_at > nowIso
        ? 'open'
        : schedule.closes_at <= nowIso
          ? 'closed'
          : 'scheduled',
    opensLabel: formatIn(schedule.opens_at, schedule.timezone),
    closesLabel: formatIn(schedule.closes_at, schedule.timezone),
  }));

  return { sittings, error: null };
}

/**
 * Which sitting the screen is about.
 *
 * The one asked for, if it is reachable; otherwise the one open now; otherwise
 * the nearest. Never an id from the query string that RLS did not return — a
 * picker must not be a way to name a sitting you cannot see.
 */
export function resolveSitting(sittings: Sitting[], requested: string | undefined): Sitting | null {
  const asked = requested ? sittings.find((sitting) => sitting.id === requested) : undefined;
  return asked ?? sittings.find((sitting) => sitting.state === 'open') ?? sittings[0] ?? null;
}

/** The live board for a sitting. A failed read is an error, never an empty hall. */
export async function boardFor(
  supabase: SupabaseClient<Database>,
  scheduleId: string,
): Promise<{ board: LiveBoardView | null; error: string | null }> {
  const outcome = await loadLiveBoard(supabase, scheduleId);
  return 'error' in outcome
    ? { board: null, error: 'This sitting could not be loaded. Reload the page to try again.' }
    : { board: outcome.board, error: null };
}

/** What the exam does about warnings, which the board view does not carry. Null if unread. */
export async function integrityFor(
  supabase: SupabaseClient<Database>,
  scheduleId: string,
): Promise<ResolvedIntegrity | null> {
  const { data, error } = await supabase.rpc('schedule_delivery_policy', {
    p_schedule_id: scheduleId,
  });
  if (error) return null;
  const policy = (data ?? {}) as { integrityTier?: unknown; integrity?: unknown };
  return resolveIntegrity(policy.integrityTier, policy.integrity);
}

/**
 * The reference's status vocabulary, for a real attempt row.
 *
 * Active · Flagged · Suspended · Submitted · Paused · Not started, which is what
 * `statusColor()` in the prototype colours. "Flagged" is a candidate carrying
 * counted integrity events; the reference's demo data has it as a status, and
 * here it is derived — a candidate is flagged *and* in progress.
 */
export function sessionStateOf(row: {
  status: string;
  paused: boolean;
  countedEvents: number;
  submitReason: string | null;
}): { label: string; variant: 'success' | 'warning' | 'danger' | 'neutral' } {
  if (row.submitReason === 'integrity_suspended') {
    return { label: 'Suspended', variant: 'danger' };
  }
  if (row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED') {
    return { label: 'Submitted', variant: 'success' };
  }
  if (row.status === 'NEEDS_MANUAL') return { label: 'Awaiting marking', variant: 'success' };
  if (row.paused) return { label: 'Paused', variant: 'warning' };
  if (row.status === 'IN_PROGRESS') {
    return row.countedEvents > 0
      ? { label: 'Flagged', variant: 'warning' }
      : { label: 'Active', variant: 'success' };
  }
  return { label: 'Not started', variant: 'neutral' };
}

/** Presence, in the reference's words. */
export function presenceLabel(presence: string): {
  label: string;
  variant: 'success' | 'warning' | 'danger' | 'neutral';
} {
  switch (presence) {
    case 'online':
      return { label: 'Online', variant: 'success' };
    case 'slow':
      return { label: 'Slow', variant: 'warning' };
    case 'stale':
      return { label: 'Offline', variant: 'danger' };
    default:
      return { label: 'Not seen', variant: 'neutral' };
  }
}
