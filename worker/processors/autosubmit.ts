import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { autoSubmitAttempt } from '../../lib/services/attempts';
import { serviceClient } from './precreate';

/**
 * Auto-submit (docs/BUILD-SPEC.md §6 step 4).
 *
 * Two paths, deliberately:
 *
 *   1. **The delayed job**, enqueued at start for deadline + grace. Precise.
 *   2. **The sweeper**, which asks the database for attempts already past their
 *      deadline + grace. This is the safety net: if Redis lost the job, was
 *      flushed, or the worker was down when it should have fired, the sweeper
 *      still finalises the attempt. An exam must not depend on a queue.
 *
 * Both call finalize_attempt(), which is idempotent — an attempt the candidate
 * already submitted comes back as a successful no-op. That is what makes it safe
 * to run the job and the sweeper over the same attempt.
 */

export interface AutoSubmitOutcome {
  attemptId: string;
  status: string;
  alreadyFinal: boolean;
  /**
   * Pass 5: set when the attempt was NOT finalised because an invigilator has
   * paused it or moved its deadline. A successful no-op, not a failure — the
   * action that moved the deadline re-armed this job with the new time.
   */
  deferred?: string | undefined;
}

export async function autoSubmitOne(
  service: SupabaseClient<Database>,
  attemptId: string,
): Promise<AutoSubmitOutcome | { error: string }> {
  const outcome = await autoSubmitAttempt(service, attemptId);
  if ('error' in outcome) return { error: outcome.error };
  return {
    attemptId,
    status: outcome.status,
    alreadyFinal: outcome.alreadyFinal,
    deferred: outcome.deferred,
  };
}

export async function processAutoSubmit(
  job: Job<{ attemptId: string }>,
): Promise<AutoSubmitOutcome> {
  const { attemptId } = job.data;
  if (!attemptId) throw new Error('autosubmit job has no attemptId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }));
  };

  const outcome = await autoSubmitOne(serviceClient(), attemptId);

  if ('error' in outcome) {
    // A missing attempt is PERMANENT — it was deleted, or the queue outlived a
    // database reset. Retrying ten times with backoff achieves nothing and buries
    // the real failures, so treat it as a terminal no-op.
    if (/attempt not found/i.test(outcome.error)) {
      log('autosubmit.gone', { attemptId });
      return { attemptId, status: 'MISSING', alreadyFinal: true };
    }

    log('autosubmit.failed', { attemptId, error: outcome.error });
    throw new Error(outcome.error);
  }

  log(
    outcome.deferred
      ? 'autosubmit.deferred'
      : outcome.alreadyFinal
        ? 'autosubmit.noop'
        : 'autosubmit.finalised',
    { ...outcome },
  );
  return outcome;
}

/**
 * The sweeper. Finalises everything the database says is overdue.
 *
 * Deliberately simple and bounded: it asks for at most `limit` attempts, oldest
 * deadline first, so a backlog drains over several ticks rather than in one
 * unbounded burst.
 */
export async function sweepDueAttempts(
  service: SupabaseClient<Database>,
  limit = 200,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ checked: number; finalised: number; noop: number; failed: number }> {
  const summary = { checked: 0, finalised: 0, noop: 0, failed: 0 };

  const { data, error } = await service.rpc('due_attempts', { p_limit: limit });
  if (error) {
    log('sweeper.query_failed', { error: error.message });
    return summary;
  }

  const due = (data ?? []) as Array<{ attempt_id: string }>;
  summary.checked = due.length;
  if (due.length === 0) return summary;

  log('sweeper.found', { count: due.length });

  for (const row of due) {
    const outcome = await autoSubmitOne(service, row.attempt_id);
    if ('error' in outcome) {
      summary.failed += 1;
      log('sweeper.failed', { attemptId: row.attempt_id, error: outcome.error });
      continue;
    }
    if (outcome.deferred || outcome.alreadyFinal) summary.noop += 1;
    else summary.finalised += 1;
  }

  log('sweeper.done', summary);
  return summary;
}
