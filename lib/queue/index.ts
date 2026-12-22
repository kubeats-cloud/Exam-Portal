import 'server-only';

import { Queue, type JobsOptions } from 'bullmq';
import IORedis from 'ioredis';
import { DEFAULT_JOB_OPTIONS, QUEUE, type QueueName } from '@/worker/queues';

/**
 * The producer side of the BullMQ queues: the Next.js app enqueues, the worker
 * consumes (docs/BUILD-SPEC.md §2).
 *
 * Every function here is **fail-soft**. A queue is an optimisation and a safety
 * net, never a precondition:
 *
 *   * pre-create missing  → the start endpoint builds the paper lazily
 *   * auto-submit missing → the worker's sweeper finalises from due_attempts()
 *
 * So a Redis outage degrades exam day rather than stopping it. An enqueue
 * failure is logged and reported, and the caller carries on.
 */

let connection: IORedis | null = null;
const queues = new Map<QueueName, Queue>();

function redisUrl(): string | null {
  const url = process.env.REDIS_URL;
  return url && url.trim().length > 0 ? url : null;
}

export function queueEnabled(): boolean {
  return redisUrl() !== null;
}

function getConnection(): IORedis | null {
  const url = redisUrl();
  if (!url) return null;

  if (!connection) {
    connection = new IORedis(url, {
      /**
       * FAIL FAST. The worker needs `maxRetriesPerRequest: null` because BullMQ
       * blocking commands must not be torn out from under it — but the PRODUCER
       * must not. With `null` here, a `queue.add` against an unreachable Redis
       * retries forever, so an exam-day request hangs instead of degrading, and
       * every fail-soft promise in this file becomes a lie. (Found when Redis
       * was stopped mid-session: the assignment path blocked past 60 seconds
       * rather than returning "not queued".)
       */
      maxRetriesPerRequest: 1,
      // Do not buffer commands while disconnected — reject them immediately.
      enableOfflineQueue: false,
      enableReadyCheck: false,
      connectTimeout: 2000,
      commandTimeout: 2000,
      // Give up reconnecting after a few tries rather than wedging the process.
      retryStrategy: (times) => (times > 3 ? null : Math.min(times * 200, 1000)),
      lazyConnect: false,
    });
    connection.on('error', (error) => {
      console.error('[queue] redis error', error.message);
    });
  }
  return connection;
}

function getQueue(name: QueueName): Queue | null {
  const existing = queues.get(name);
  if (existing) return existing;

  const conn = getConnection();
  if (!conn) return null;

  const queue = new Queue(name, { connection: conn, defaultJobOptions: DEFAULT_JOB_OPTIONS });
  queue.on('error', (error) => console.error(`[queue:${name}] ${error.message}`));
  queues.set(name, queue);
  return queue;
}

export interface EnqueueResult {
  enqueued: boolean;
  jobId?: string | undefined;
  reason?: string | undefined;
}

async function enqueue(
  name: QueueName,
  jobName: string,
  payload: Record<string, unknown>,
  options: JobsOptions = {},
  /**
   * Drop any existing job with the same id first.
   *
   * BullMQ treats `add` with an existing custom job id as a NO-OP and returns
   * the job it already has — it does not reschedule it. For a job whose whole
   * purpose is its delay, that is the wrong behaviour: moving a schedule's close
   * time has to move the release job with it, and without this the old delay
   * would quietly survive the edit.
   */
  replace = false,
): Promise<EnqueueResult> {
  const queue = getQueue(name);
  if (!queue) return { enqueued: false, reason: 'no REDIS_URL configured' };

  try {
    if (replace && typeof options.jobId === 'string') {
      // A job that is already running or completed cannot be removed; that is
      // fine — there is then nothing left to reschedule.
      await withTimeout(
        queue.remove(options.jobId).then(() => undefined),
        ENQUEUE_TIMEOUT_MS,
        `removing ${options.jobId} timed out`,
      ).catch(() => undefined);
    }

    // Belt and braces alongside the fail-fast connection: nothing on an exam-day
    // request path waits on the queue for more than a moment.
    const job = await withTimeout(
      queue.add(jobName, payload, options),
      ENQUEUE_TIMEOUT_MS,
      `enqueue to ${name} timed out after ${ENQUEUE_TIMEOUT_MS}ms`,
    );
    return { enqueued: true, jobId: job.id ?? undefined };
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    console.error(`[queue:${name}] enqueue failed: ${reason}`);
    return { enqueued: false, reason };
  }
}

export const ENQUEUE_TIMEOUT_MS = 3000;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (cause) => {
        clearTimeout(timer);
        reject(cause instanceof Error ? cause : new Error(String(cause)));
      },
    );
  });
}

/** Milliseconds until an instant, floored at 0 (never schedule into the past). */
export function delayUntil(targetMs: number, nowMs = Date.now()): number {
  return Math.max(0, Math.floor(targetMs - nowMs));
}

export const PRECREATE_LEAD_MS = 30 * 60 * 1000;

/**
 * Pre-create for a schedule, at opens_at − 30 min (docs/BUILD-SPEC.md §6 step 1).
 *
 * The job id is derived from the schedule, so assigning ten cohorts produces one
 * job rather than ten. `deduplication` keeps the first scheduled time, which is
 * what we want: the lead time is relative to the window, not to the assignment.
 */
export async function enqueuePrecreate(
  scheduleId: string,
  opensAtMs: number,
): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['attempt.precreate'],
    'precreate',
    { scheduleId },
    {
      // BullMQ rejects ':' in a custom job id — it is the internal key separator.
      jobId: `precreate-${scheduleId}`,
      delay: delayUntil(opensAtMs - PRECREATE_LEAD_MS),
      attempts: 5,
      backoff: { type: 'exponential', delay: 5000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
    },
  );
}

/**
 * Auto-submit for one attempt, at deadline + grace (§6 step 2).
 *
 * The job id is the attempt, so a resumed start does not queue a second job and
 * a retry replaces rather than duplicates.
 *
 * `replace` is REQUIRED whenever the deadline has moved — a Pass 5 pause/resume
 * or an invigilator's extension. BullMQ treats `add` with an existing custom job
 * id as a no-op and returns the job it already holds; it does NOT reschedule.
 * Without the replace, an extension would add thirty minutes to the clock the
 * candidate sees and auto-submit them at the old one anyway. (The same trap
 * Pass 4 hit with the close-time release job.)
 */
export async function enqueueAutoSubmit(
  attemptId: string,
  autoSubmitAtMs: number,
  replace = false,
): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['attempt.autosubmit'],
    'autosubmit',
    { attemptId },
    {
      jobId: `autosubmit-${attemptId}`,
      delay: delayUntil(autoSubmitAtMs),
      attempts: 10,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
    },
    replace,
  );
}

/**
 * Lock one section of one attempt when its own clock runs out (Pass 10).
 *
 * The same two-path shape as the whole-exam auto-submit, and for the same
 * reason: this delayed job is the PRECISE path and the worker's sweeper over
 * `due_sections()` is the safety net. A section must lock on time whether the
 * candidate is idle, offline, or has closed the laptop — and whether or not
 * Redis was up when the clock started.
 *
 * The job id names the attempt AND the section, so a three-section paper arms
 * three independent jobs. `-` rather than `:`, which BullMQ uses as its internal
 * key separator (the Pass 3 lesson).
 *
 * `replace` defaults to TRUE here rather than false, which is the opposite of
 * `enqueueAutoSubmit`. A section deadline moves on a pause, a resume and an
 * extension, and re-entry re-arms it; there is no caller for whom the stale
 * delay is the right one, and the trap has now cost four passes a bug each.
 */
export async function enqueueSectionLock(
  attemptId: string,
  sectionId: string,
  lockAtMs: number,
  replace = true,
): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['attempt.section.lock'],
    'section-lock',
    { attemptId, sectionId },
    {
      jobId: `section-lock-${attemptId}-${sectionId}`,
      delay: delayUntil(lockAtMs),
      attempts: 10,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
    },
    replace,
  );
}

/**
 * Auto-grade one submitted attempt (§6 step 5).
 *
 * The job id is the attempt, so a submit racing an auto-submit queues one job
 * rather than two. Grading is idempotent anyway — it recomputes a total rather
 * than accumulating one — but a single job is cheaper than two identical ones.
 */
export async function enqueueGrading(attemptId: string): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['attempt.grade'],
    'grade',
    { attemptId },
    { jobId: `grade-${attemptId}`, attempts: 5 },
    /**
     * REPLACE. Completed jobs are kept for seven days, so `grade-<attemptId>`
     * outlives the first grading — and a second `add` with that id is a silent
     * no-op, not a reschedule. That matters from Pass 5 on: an invigilator
     * reopens a paper, the candidate answers and submits again, and without this
     * the re-grade job is dropped.
     *
     * The sweeper would still catch it on a later tick (reopen deletes the held
     * result, and the sweeper looks for finalised attempts without one), so this
     * is the difference between a mark appearing in a second and a mark
     * appearing within a sweep interval. On a results console an examiner is
     * watching, that is the difference worth having.
     */
    true,
  );
}

/**
 * Release a schedule's held results at `closes_at` (docs/BUILD-SPEC.md §11).
 *
 * Queued when the schedule is created and whenever its window moves. Fail-soft
 * like everything else here: the worker's release sweeper reads
 * `due_result_releases()` straight from the database, so a lost job delays a
 * release by one sweep rather than holding a cohort's marks forever.
 */
export async function enqueueResultRelease(
  scheduleId: string,
  closesAtMs: number,
): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['results.release'],
    'release',
    { scheduleId },
    {
      jobId: `release-${scheduleId}`,
      delay: delayUntil(closesAtMs),
      attempts: 10,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
    },
    // Replace, so moving a window moves the release with it.
    true,
  );
}

/**
 * Send result emails — for a whole schedule after a release, or for one attempt.
 *
 * The schedule form is a fan-out job: the worker expands it into the released
 * results that have not been claimed yet, which is what makes a partially
 * completed run resume correctly. Rate limiting lives on the consuming worker,
 * not here.
 */
export async function enqueueResultEmail(
  target: { scheduleId: string } | { attemptId: string },
): Promise<EnqueueResult> {
  /**
   * A per-attempt job carries a job id; a schedule fan-out deliberately does NOT.
   *
   * Per attempt, the id is free deduplication for the common case of the same
   * result being queued twice in quick succession.
   *
   * For a whole schedule it would be actively wrong. Releasing the same schedule
   * twice — a manual release after some results were already out, say — must
   * fan out again for the newly released candidates, and BullMQ would recognise
   * a fixed id from the first run and silently drop the second job. The real
   * idempotence is the `result_deliveries` claim, one row per result, so a
   * duplicate fan-out costs a wasted pass and sends nothing twice.
   */
  return enqueue(QUEUE['results.deliver'], 'deliver', target, {
    ...('attemptId' in target ? { jobId: `email-attempt-${target.attemptId}` } : {}),
    attempts: 5,
    backoff: { type: 'exponential', delay: 15_000 },
    removeOnComplete: { age: 7 * 24 * 3600 },
  });
}

/**
 * Welcome a provisioned candidate (parity backlog §E #1).
 *
 * The job carries a USER ID and nothing else — no address, no name and above
 * all no password. Redis holds a completed job's payload for days
 * (`removeOnComplete`), and a plaintext credential sitting in a queue nobody
 * thinks of as storage is exactly the kind of thing that is found later; the
 * worker reads the address it needs and mints a single-use set-password link
 * of its own at send time.
 *
 * The job id deduplicates: enrolling the same candidate twice in quick
 * succession — a double-clicked button, a retried request — queues one message.
 * BullMQ's `add` with an existing id is a NO-OP rather than a reschedule
 * (Pass 4), which is the wrong behaviour for a delayed job whose timing can
 * change and exactly the right one here.
 */
export async function enqueueCandidateWelcome(target: {
  userId: string;
}): Promise<EnqueueResult> {
  return enqueue(QUEUE['candidate.welcome'], 'welcome', target, {
    jobId: `candidate-welcome-${target.userId}`,
    attempts: 3,
    backoff: { type: 'exponential', delay: 15_000 },
    removeOnComplete: { age: 7 * 24 * 3600 },
  });
}

/**
 * Recompute a schedule's cached analytics.
 *
 * Deduplicated on the schedule and deliberately delayed a little: a release
 * finishes a hundred grading jobs within a second or two, and recomputing after
 * each one would be pure waste. `deduplication` keeps one job per window.
 */
export const ANALYTICS_DEBOUNCE_MS = 15_000;

export async function enqueueAnalytics(
  scheduleId: string,
  delayMs = ANALYTICS_DEBOUNCE_MS,
): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['analytics.compute'],
    'analytics',
    { scheduleId },
    {
      jobId: `analytics-${scheduleId}`,
      delay: Math.max(0, delayMs),
      attempts: 3,
      backoff: { type: 'exponential', delay: 30_000 },
      removeOnComplete: { age: 24 * 3600 },
    },
  );
}

/**
 * Parse one uploaded document into draft questions (§8 path 2, Pass 6).
 *
 * The job id is the draft, so a double-submitted upload form queues one parse.
 * `replace` is NOT used and must not be: unlike a deadline, a draft's parse has
 * no timing that can change — it is the same work whenever it runs — and the
 * worker's own `claim_import_draft()` is idempotent, so a duplicate is a no-op
 * rather than a second set of rows.
 *
 * Fail-soft like everything else: `pending_import_drafts()` picks up anything
 * the queue lost, including a draft left in `parsing` by a worker that died, so
 * an upload is never stranded by Redis being down at the wrong moment.
 */
export async function enqueueImportParse(draftId: string): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['import.parse'],
    'parse',
    { draftId },
    {
      jobId: `import-parse-${draftId}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { age: 24 * 3600 },
    },
  );
}

/**
 * Scan one uploaded answer file (Pass 8 — §15.2's virus scan).
 *
 * Fail-soft like everything else here: `pending_artifact_scans()` reads the
 * database directly, so a file uploaded while Redis was down is scanned on the
 * next sweep rather than staying `pending` for ever. A candidate's answer is
 * never held up by this — it is saved the moment it is uploaded.
 */
export async function enqueueArtifactScan(artifactId: string): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['artifact.scan'],
    'scan',
    { artifactId },
    {
      jobId: `scan-${artifactId}`,
      attempts: 3,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 3600 },
    },
  );
}

/**
 * Destroys one attempt's proctoring captures (Pass 9, §15.1).
 *
 * `replace: true`, because a second erasure request for the same attempt must
 * actually RUN rather than be swallowed: BullMQ treats `add` with an existing
 * job id as a no-op, and a retention purge followed by a candidate's own erasure
 * request are two different acts with two different audit rows. (The Pass 4 trap,
 * which has now bitten in four passes.)
 *
 * Fail-soft as always: a Redis outage means the retention sweeper destroys them
 * on its next tick instead, and the API route purges the ROWS synchronously
 * regardless — the queue only ever moves the Storage deletions.
 */
export async function enqueueCapturePurge(
  attemptId: string,
  reason = 'erasure request',
): Promise<EnqueueResult> {
  return enqueue(
    QUEUE['proctor.purge'],
    'purge',
    { attemptId, reason },
    {
      jobId: `purge-${attemptId}`,
      attempts: 5,
      backoff: { type: 'exponential', delay: 10_000 },
      removeOnComplete: { age: 7 * 24 * 3600 },
    },
    true,
  );
}

/** Closes the shared connection. Used by tests and by graceful shutdown. */
export async function closeQueues(): Promise<void> {
  for (const queue of queues.values()) await queue.close();
  queues.clear();
  if (connection) {
    await connection.quit().catch(() => connection?.disconnect());
    connection = null;
  }
}
