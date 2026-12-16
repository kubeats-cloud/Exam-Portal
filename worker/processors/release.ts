import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { enqueueAnalytics, enqueueResultEmail } from '../../lib/queue';
import { serviceClient } from './precreate';

/**
 * Automatic release at `closes_at` (docs/BUILD-SPEC.md §11).
 *
 * Two paths, exactly as auto-submit has two:
 *
 *   1. **The delayed job**, queued when the schedule is created and re-queued
 *      whenever its window moves. Precise.
 *   2. **The sweeper**, over `due_result_releases()`. The safety net: if Redis
 *      lost the job, was flushed, or the worker was down at the close, a cohort
 *      must still get its marks.
 *
 * Both call `release_schedule_results()` with a `window_close` trigger, which
 * refuses to act before the window has actually closed — the delayed job can
 * fire a moment early, and a clock, not a timer, is what decides. The update
 * touches only held rows, so a result released earlier keeps its original
 * timestamp and "when did this cohort learn its marks" stays true.
 */

export interface ReleaseOutcome {
  scheduleId: string;
  released: number;
  resultsOnSchedule: number;
  skipped: string | null;
}

export async function releaseScheduleNow(
  service: SupabaseClient<Database>,
  scheduleId: string,
): Promise<ReleaseOutcome | { error: string }> {
  const { data, error } = await service.rpc('release_schedule_results', {
    p_schedule_id: scheduleId,
    p_trigger: 'window_close',
  });

  if (error) return { error: error.message };

  const result = (data ?? {}) as {
    released?: number;
    resultsOnSchedule?: number;
    skipped?: string;
  };

  return {
    scheduleId,
    released: result.released ?? 0,
    resultsOnSchedule: result.resultsOnSchedule ?? 0,
    skipped: result.skipped ?? null,
  };
}

export async function processRelease(job: Job<{ scheduleId: string }>): Promise<ReleaseOutcome> {
  const { scheduleId } = job.data;
  if (!scheduleId) throw new Error('release job has no scheduleId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  const service = serviceClient();
  const outcome = await releaseScheduleNow(service, scheduleId);

  if ('error' in outcome) {
    if (/schedule not found/i.test(outcome.error)) {
      log('release.gone', { scheduleId });
      return { scheduleId, released: 0, resultsOnSchedule: 0, skipped: 'schedule_missing' };
    }
    log('release.failed', { scheduleId, error: outcome.error });
    throw new Error(outcome.error);
  }

  if (outcome.skipped) {
    // Fired early. Throwing lets BullMQ's backoff bring it round again, and the
    // sweeper would catch it regardless.
    log('release.too_early', { scheduleId, reason: outcome.skipped });
    throw new Error(`release fired before the window closed (${outcome.skipped})`);
  }

  log('release.done', { ...outcome });

  if (outcome.released > 0) {
    const queued = await enqueueResultEmail({ scheduleId });
    if (!queued.enqueued) log('release.email_not_queued', { scheduleId, reason: queued.reason });

    const analytics = await enqueueAnalytics(scheduleId);
    if (!analytics.enqueued) {
      log('release.analytics_not_queued', { scheduleId, reason: analytics.reason });
    }
  }

  return outcome;
}

/**
 * The release sweeper. Releases everything the database says is due.
 *
 * `due_result_releases()` already excludes schedules whose policy is `manual` —
 * those are released by a person, never by a clock — and only returns schedules
 * that have held results and a window that has closed.
 */
export async function sweepDueReleases(
  service: SupabaseClient<Database>,
  limit = 50,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ checked: number; released: number; failed: number }> {
  const summary = { checked: 0, released: 0, failed: 0 };

  const { data, error } = await service.rpc('due_result_releases', { p_limit: limit });
  if (error) {
    log('release_sweeper.query_failed', { error: error.message });
    return summary;
  }

  const due = (data ?? []) as Array<{ schedule_id: string; held: number }>;
  summary.checked = due.length;
  if (due.length === 0) return summary;

  log('release_sweeper.found', { count: due.length });

  for (const row of due) {
    const outcome = await releaseScheduleNow(service, row.schedule_id);
    if ('error' in outcome) {
      summary.failed += 1;
      log('release_sweeper.failed', { scheduleId: row.schedule_id, error: outcome.error });
      continue;
    }
    if (outcome.released > 0) {
      summary.released += outcome.released;
      await enqueueResultEmail({ scheduleId: row.schedule_id });
      await enqueueAnalytics(row.schedule_id);
    }
  }

  log('release_sweeper.done', summary);
  return summary;
}
