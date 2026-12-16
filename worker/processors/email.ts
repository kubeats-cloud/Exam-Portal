import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { deliverResultEmail, pendingResultEmails } from '../../lib/services/results';
import { emailSettings } from '../../lib/services/email';
import { enqueueResultEmail } from '../../lib/queue';
import { serviceClient } from './precreate';

/**
 * Result emails (docs/BUILD-SPEC.md §11, third delivery channel).
 *
 * Two shapes of job on one queue:
 *
 *   `{ attemptId }`   send one result email
 *   `{ scheduleId }`  FAN OUT: enqueue one per-attempt job for every released
 *                     result on the schedule that has not been claimed yet
 *
 * The fan-out exists so that **rate limiting actually works**. BullMQ's limiter
 * is per JOB, so a single job looping over six hundred sends would be one job
 * and no limiting at all; six hundred jobs drain at whatever the provider can
 * take. The fan-out also resumes correctly — "not yet claimed" is a database
 * query, so a run that died halfway picks up exactly where it stopped.
 *
 * A candidate is never emailed twice. That guarantee lives in the
 * `result_deliveries` claim, not here: see lib/services/results/delivery.ts.
 */

export interface EmailJobResult {
  kind: 'one' | 'fanout';
  attemptId?: string;
  scheduleId?: string;
  status?: string;
  queued?: number;
}

/** How many per-attempt jobs one fan-out will queue before deferring the rest. */
export const FANOUT_BATCH = 500;

export async function processResultEmail(
  job: Job<{ attemptId?: string; scheduleId?: string }>,
): Promise<EmailJobResult> {
  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  const service = serviceClient();

  /* --- fan-out ----------------------------------------------------------- */
  if (job.data.scheduleId && !job.data.attemptId) {
    const scheduleId = job.data.scheduleId;
    const pending = await pendingResultEmails(service, { scheduleId, limit: FANOUT_BATCH });

    let queued = 0;
    for (const attemptId of pending) {
      const result = await enqueueResultEmail({ attemptId });
      if (result.enqueued) queued += 1;
    }

    log('email.fanout', { scheduleId, pending: pending.length, queued });

    // A cohort larger than one batch: queue the next pass rather than looping
    // here, so one job never holds a worker slot for a whole batch.
    if (pending.length >= FANOUT_BATCH) {
      await enqueueResultEmail({ scheduleId });
    }

    return { kind: 'fanout', scheduleId, queued };
  }

  /* --- one result --------------------------------------------------------- */
  const attemptId = job.data.attemptId;
  if (!attemptId) throw new Error('result email job has neither attemptId nor scheduleId');

  const outcome = await deliverResultEmail(service, attemptId, emailSettings());

  if (outcome.status === 'failed') {
    log('email.failed', { attemptId, provider: outcome.provider, error: outcome.error });
    // A permanent failure is recorded and NOT retried: the ledger keeps its
    // failed claim, so the queue stops reconsidering a rejected address.
    if (outcome.retryable) throw new Error(outcome.error ?? 'result email failed');
    return { kind: 'one', attemptId, status: 'failed' };
  }

  log(`email.${outcome.status}`, {
    attemptId,
    provider: outcome.provider,
    recipient: outcome.recipient,
  });

  return { kind: 'one', attemptId, status: outcome.status };
}

/**
 * The delivery sweeper: released results nobody has claimed for email.
 *
 * Covers a release whose fan-out was lost — a Redis flush, a worker restart
 * between the release and the fan-out. Deliberately queues jobs rather than
 * sending inline, so the rate limiter still applies.
 */
export async function sweepPendingResultEmails(
  service: SupabaseClient<Database>,
  limit = 200,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ pending: number; queued: number }> {
  const pending = await pendingResultEmails(service, { limit });
  if (pending.length === 0) return { pending: 0, queued: 0 };

  let queued = 0;
  for (const attemptId of pending) {
    const result = await enqueueResultEmail({ attemptId });
    if (result.enqueued) queued += 1;
  }

  log('email_sweeper.done', { pending: pending.length, queued });
  return { pending: pending.length, queued };
}
