import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { gradeAttemptById } from '../../lib/services/grading';
import { enqueueAnalytics, enqueueResultEmail } from '../../lib/queue';
import { serviceClient } from './precreate';

/**
 * Auto-grading (docs/BUILD-SPEC.md §6 step 5, §11).
 *
 * Submit enqueues `attempt.grade`; this consumes it. Every MVP question type is
 * objective, so every item is graded here by the pure engine — there is no
 * manual-grading queue in this pass, and nothing waits on a human.
 *
 * Three paths reach grading, deliberately:
 *
 *   1. **The job**, enqueued at submit and at auto-submit. The normal path.
 *   2. **The backlog sweeper**, which grades any finalised attempt that has no
 *      result row. The safety net, for the same reason auto-submit has one: an
 *      exam must not depend on a queue surviving.
 *   3. **A deliberate re-grade**, if an answer key is ever corrected.
 *
 * All three are safe to run over the same attempt. Grading recomputes a total
 * from frozen responses rather than accumulating one, and `apply_attempt_grade`
 * upserts by primary key, so nothing can be double-counted.
 */

export interface GradeJobResult {
  attemptId: string;
  total: number;
  maxTotal: number;
  items: number;
  released: boolean;
  regraded: boolean;
  /** Pass 8: items handed to a human. While > 0 there is no result row. */
  pendingManual: number;
  /** Pass 8: false while anything is pending; `total` is then partial. */
  complete: boolean;
}

export async function processGrade(job: Job<{ attemptId: string }>): Promise<GradeJobResult> {
  const { attemptId } = job.data;
  if (!attemptId) throw new Error('grade job has no attemptId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  const service = serviceClient();
  const outcome = await gradeAttemptById(service, attemptId);

  if ('error' in outcome) {
    // A missing attempt is PERMANENT — deleted, or the queue outlived a database
    // reset. Retrying five times with backoff achieves nothing and buries the
    // real failures, so treat it as a terminal no-op (the Pass 3 lesson, again).
    if (/attempt not found/i.test(outcome.error)) {
      log('grade.gone', { attemptId });
      return {
        attemptId,
        total: 0,
        maxTotal: 0,
        items: 0,
        released: false,
        regraded: false,
        pendingManual: 0,
        complete: false,
      };
    }

    /**
     * "Not submitted" is a RACE, not a failure: the grading job can be picked up
     * microseconds before the finalise transaction commits. Let it retry — by
     * the next attempt the status will be settled.
     */
    log('grade.failed', { attemptId, error: outcome.error });
    throw new Error(outcome.error);
  }

  const result = outcome.outcome;

  log(result.regraded ? 'grade.regraded' : 'grade.done', {
    attemptId,
    total: result.total,
    maxTotal: result.maxTotal,
    items: result.items,
    released: result.released,
    trigger: result.releaseTrigger,
  });

  // Released at grading time (an 'immediate' exam, or one whose window has
  // already closed): email this candidate now rather than waiting for a release
  // that has already happened. Fail-soft — the email sweeper is the backstop.
  if (result.released) {
    const queued = await enqueueResultEmail({ attemptId });
    if (!queued.enqueued) log('grade.email_not_queued', { attemptId, reason: queued.reason });
  }

  // Analytics are debounced on the schedule, so a hundred grading jobs finishing
  // together produce one recomputation rather than a hundred.
  const context = await service
    .from('attempts')
    .select('schedule_id')
    .eq('id', attemptId)
    .maybeSingle();

  if (context.data?.schedule_id) {
    const queued = await enqueueAnalytics(context.data.schedule_id);
    if (!queued.enqueued) {
      log('grade.analytics_not_queued', {
        scheduleId: context.data.schedule_id,
        reason: queued.reason,
      });
    }
  }

  return {
    attemptId,
    total: result.total,
    maxTotal: result.maxTotal,
    items: result.items,
    released: result.released,
    regraded: result.regraded,
    pendingManual: result.pendingManual,
    complete: result.complete,
  };
}

/**
 * The grading sweeper: finalised attempts that have no result row.
 *
 * Bounded and oldest-first, so a backlog drains over several ticks. The `in`
 * lookup is capped because PostgREST silently truncates a long response — the
 * Pass 2 lesson, which is why this pages rather than asking for everything.
 */
export async function sweepUngradedAttempts(
  service: SupabaseClient<Database>,
  limit = 100,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ checked: number; graded: number; failed: number; awaitingManual: number }> {
  const summary = { checked: 0, graded: 0, failed: 0, awaitingManual: 0 };

  /**
   * Pass 8 adds NEEDS_MANUAL to the statuses this sweeps.
   *
   * Two different gaps are covered by the one query. A SUBMITTED attempt with no
   * result has not been graded at all. A NEEDS_MANUAL one with no result is
   * either still being marked — in which case `gradeAttemptById` re-queues what
   * is still pending and changes nothing — or has been fully marked and is
   * waiting for someone to notice, which is the gap that matters: the recompute
   * normally runs in the grader's request, and a request can fail.
   */
  const { data: attempts, error } = await service
    .from('attempts')
    .select('id')
    .in('status', ['SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL'])
    .order('submitted_at', { ascending: true })
    .limit(Math.max(1, Math.min(limit, 500)));

  if (error) {
    log('grade_sweeper.query_failed', { error: error.message });
    return summary;
  }

  const ids = (attempts ?? []).map((attempt) => attempt.id);
  if (ids.length === 0) return summary;

  const { data: graded } = await service.from('results').select('attempt_id').in('attempt_id', ids);
  const done = new Set((graded ?? []).map((row) => row.attempt_id));
  const pending = ids.filter((id) => !done.has(id));

  summary.checked = pending.length;
  if (pending.length === 0) return summary;

  log('grade_sweeper.found', { count: pending.length });

  for (const id of pending) {
    const outcome = await gradeAttemptById(service, id);
    if ('error' in outcome) {
      summary.failed += 1;
      log('grade_sweeper.failed', { attemptId: id, error: outcome.error });
      continue;
    }
    // Pass 8: an attempt that came back still pending was not "graded" — it was
    // queued, which is a different thing and must not be reported as progress.
    if (outcome.outcome.complete) summary.graded += 1;
    else summary.awaitingManual += 1;
    if (outcome.outcome.released) await enqueueResultEmail({ attemptId: id });
  }

  log('grade_sweeper.done', summary);
  return summary;
}
