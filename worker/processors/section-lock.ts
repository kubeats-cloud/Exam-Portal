import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { lockDueSections } from '../../lib/services/attempts/sections';
import { serviceClient } from './precreate';

/**
 * Per-section expiry (Pass 10, BUILD-SPEC §14).
 *
 * Two paths, exactly as for the whole-exam auto-submit:
 *
 *   1. **The delayed job**, armed when a section is entered for its deadline +
 *      grace, and re-armed whenever an invigilator moves the clock. Precise.
 *   2. **The sweeper**, which asks the database for sections already past their
 *      deadline + grace. This is the safety net: if Redis lost the job, was
 *      flushed, or the worker was down when it should have fired, the section
 *      still locks. An exam must not depend on a queue.
 *
 * Both call `lock_due_sections()`, which is idempotent — a section already
 * locked is skipped and reported as unchanged — so running the job and the
 * sweeper over the same section is safe.
 *
 * ## Why a missed lock is not a lost guarantee
 *
 * The write gate refuses on TIME, not on the lock row: `save_response()` and the
 * closed-section trigger both compare `now()` against the section deadline, so a
 * section whose lock job never fired still stops accepting answers at its
 * deadline. This job and this sweeper exist to RECORD the lock — which is what
 * the runner, the invigilator's board and the audit trail read — not to create
 * it.
 */

export interface SectionLockOutcome {
  attemptId: string | null;
  sectionId?: string | undefined;
  checked: number;
  locked: number;
}

export async function processSectionLock(
  job: Job<{ attemptId: string; sectionId?: string }>,
): Promise<SectionLockOutcome> {
  const { attemptId, sectionId } = job.data;
  if (!attemptId) throw new Error('section-lock job has no attemptId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  /**
   * The job names a section; the RPC locks every section of that attempt whose
   * clock has run out.
   *
   * Deliberately wider than the job. If two sections expired while the worker
   * was down, the first job to run finishes both and the second is a cheap
   * no-op — whereas locking only the named section would leave the other
   * waiting on a job that may have been lost with the same outage.
   */
  const outcome = await lockDueSections(serviceClient(), { attemptId });

  if ('error' in outcome) {
    // A missing attempt is PERMANENT — it was deleted, or the queue outlived a
    // database reset. Retrying ten times achieves nothing and buries the real
    // failures (the Pass 3 autosubmit lesson).
    if (/attempt not found/i.test(outcome.error)) {
      log('section-lock.gone', { attemptId, sectionId });
      return { attemptId, sectionId, checked: 0, locked: 0 };
    }
    log('section-lock.failed', { attemptId, sectionId, error: outcome.error });
    throw new Error(outcome.error);
  }

  log(outcome.locked > 0 ? 'section-lock.locked' : 'section-lock.noop', {
    attemptId,
    sectionId,
    ...outcome,
  });

  return { attemptId, sectionId, ...outcome };
}

/**
 * The sweeper. Locks every section the database says is overdue.
 *
 * Bounded like every other sweeper: at most `limit` sections, oldest deadline
 * first, so a backlog drains over several ticks rather than in one burst.
 */
export async function sweepDueSections(
  service: SupabaseClient<Database>,
  limit = 200,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ checked: number; locked: number }> {
  const outcome = await lockDueSections(service, { limit });

  if ('error' in outcome) {
    log('section-sweeper.failed', { error: outcome.error });
    return { checked: 0, locked: 0 };
  }

  if (outcome.checked > 0) log('section-sweeper.done', { ...outcome });
  return outcome;
}
