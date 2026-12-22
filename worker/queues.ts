/**
 * Queue names, shared by the Next.js app (which enqueues) and the worker (which
 * consumes). Kept in one place so a typo cannot silently create a dead queue.
 */

export const QUEUE_NAMES = [
  /** T−30min: build each assigned student's paper and cache it (Pass 3). */
  'attempt.precreate',
  /** Delayed to deadline_at + grace; finalises an unsubmitted attempt (Pass 3). */
  'attempt.autosubmit',
  /** Auto-grade a submitted attempt with lib/engine (Pass 4). */
  'attempt.grade',
  /** Release a schedule's held results at closes_at (Pass 4). */
  'results.release',
  /** Send result emails. Rate-limited; idempotent per result (Pass 4). */
  'results.deliver',
  /** Recompute a schedule's cached score distribution and item difficulty (Pass 4). */
  'analytics.compute',
  /** Parse an uploaded PDF or Q&A document into draft questions (Pass 6). */
  'import.parse',
  /** Inspect a candidate's uploaded answer file before a marker is served it (Pass 8). */
  'artifact.scan',
  /** Destroy one attempt's proctoring captures on request (Pass 9, §15.1). */
  'proctor.purge',
  /** Lock one attempt's section when its own clock runs out (Pass 10). */
  'attempt.section.lock',
  /**
   * Welcome a provisioned candidate: their sign-in address and a link to set a
   * password of their own (parity backlog §E #1).
   *
   * Deliberately NOT a result-email job on `results.deliver`. That queue is
   * rate-limited for a release of six hundred marks at close of play and
   * retries five times over minutes; an enrolment is a handful of messages an
   * administrator is watching happen. More to the point, the two carry
   * different things: a result email is built from rows this system owns, while
   * this one mints a single-use password-reset link at send time — so they fail
   * differently and must be retried differently.
   */
  'candidate.welcome',
] as const;

export type QueueName = (typeof QUEUE_NAMES)[number];

export const QUEUE = Object.fromEntries(QUEUE_NAMES.map((n) => [n, n])) as Record<
  QueueName,
  QueueName
>;

/** Default job options; per-queue overrides land with each processor. */
export const DEFAULT_JOB_OPTIONS = {
  attempts: 5,
  backoff: { type: 'exponential' as const, delay: 2_000 },
  removeOnComplete: { age: 7 * 24 * 3600, count: 5_000 },
  removeOnFail: { age: 30 * 24 * 3600 },
} as const;
