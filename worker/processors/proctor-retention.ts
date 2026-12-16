import type { Job } from 'bullmq';
import {
  destroyQueuedObjects,
  purgeAttemptCaptures,
  sweepExpiredCaptures,
} from '../../lib/services/proctoring';
import { serviceClient } from './precreate';

/**
 * Retention and erasure for proctoring captures (§15.1 — "minimal data, short
 * retention"; the DPDP Act 2023's storage-limitation and erasure duties).
 *
 * ## Two halves, because Postgres cannot reach Storage
 *
 * Destroying a capture is two operations that cannot be one transaction: the
 * ROW goes (Postgres), and the OBJECT goes (an HTTP call to Storage). This
 * processor owns the second half for every path that produces the first —
 * including the one no application code can intercept.
 *
 *   * **the retention sweep** — `purge_expired_captures()` deletes capture rows
 *     past their own window, image by image. Audited per attempt.
 *   * **the tombstone drain** — a BEFORE DELETE trigger records every capture's
 *     storage key, whether the row went through a purge function or through the
 *     CASCADE from `attempts` (Pass 4's deletion path), `schedules` or `orgs`.
 *     This is the only thing that destroys the bytes behind a cascade, and
 *     without it an erased or deleted attempt would leave a candidate's
 *     photograph in the bucket indefinitely.
 *
 * ## Why the drain runs even when the sweep finds nothing
 *
 * Because the queue fills from deletions this process never saw. An
 * administrator removing a finished schedule in Studio, a test fixture dropping
 * its rows, a cascade from an org — all of them tombstone keys and none of them
 * calls anything here. The drain is the backstop for every one of them, which is
 * why it is unconditional and why a failed removal is retried rather than marked
 * done: a bucket that is briefly unreachable must not quietly become a bucket of
 * kept faces.
 */

export interface RetentionSummary {
  /** Capture rows deleted because their retention window had passed. */
  expired: number;
  /** Attempts whose captures were affected, each audited. */
  attempts: number;
  /** Storage objects actually destroyed. */
  destroyed: number;
  /** Objects whose destruction failed; they stay queued and are retried. */
  failed: number;
}

/**
 * The job: destroy one attempt's captures on request.
 *
 * Used by the deliberate erasure path. The API route already purges and drains
 * synchronously so the person asking gets an honest answer — this exists for the
 * same work triggered from somewhere that should not wait, and for a retry if
 * that drain failed.
 */
export async function processProctorPurge(
  job: Job<{ attemptId: string; reason?: string }>,
): Promise<{ destroyed: number }> {
  const service = serviceClient();
  const outcome = await purgeAttemptCaptures(service, job.data.attemptId, {
    reason: job.data.reason ?? 'erasure request',
  });

  if ('error' in outcome) throw new Error(outcome.error);

  await destroyQueuedObjects(200, service);
  return { destroyed: outcome.destroyed };
}

export async function sweepCaptureRetention(
  limit: number,
  log: (message: string, meta?: Record<string, unknown>) => void,
): Promise<RetentionSummary> {
  const service = serviceClient();
  const summary: RetentionSummary = { expired: 0, attempts: 0, destroyed: 0, failed: 0 };

  const swept = await sweepExpiredCaptures(service, limit);
  if ('error' in swept) {
    log('proctor.retention.error', { error: swept.error });
  } else {
    summary.expired = swept.destroyed;
    summary.attempts = swept.attempts;
  }

  // Unconditional: see the header. The queue fills from deletions nothing here
  // performed, and this is their only route to the bytes being gone.
  const drained = await destroyQueuedObjects(Math.max(limit, 50), service);
  summary.destroyed = drained.destroyed;
  summary.failed = drained.failed;

  if (summary.expired > 0 || summary.destroyed > 0 || summary.failed > 0) {
    log('proctor.retention', { ...summary });
  }

  return summary;
}
