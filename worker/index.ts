/**
 * Worker entrypoint — the separate always-on Node process (docs/BUILD-SPEC.md §2).
 *
 * Processors registered here:
 *
 *   attempt.precreate   build every assigned candidate's paper at T−30min
 *   attempt.autosubmit  finalise one attempt at deadline + grace
 *   attempt.section.lock lock one section at its own deadline + grace (Pass 10)
 *   attempt.grade       auto-grade a submitted attempt with lib/engine
 *   results.release     release a schedule's held results at closes_at
 *   results.deliver     send result emails (rate-limited, idempotent)
 *   candidate.welcome   welcome a provisioned candidate (rate-limited)
 *   analytics.compute   recompute a schedule's cached analytics
 *   import.parse        read an uploaded PDF into draft questions (Pass 6)
 *   artifact.scan       inspect a candidate's uploaded answer file (Pass 8)
 *   proctor.purge       destroy one attempt's proctoring captures (Pass 9)
 *
 * Plus **sweepers** on an interval, each one the database-backed safety net for
 * a queue that might not have survived: overdue attempts, overdue releases,
 * ungraded attempts, unsent result emails, and analytics a staff member asked
 * for. The delayed jobs are the precise path; the sweepers are why an exam does
 * not depend on Redis being up at any particular moment.
 *
 *   npm run worker:dev     # watch mode
 *   npm run worker:start   # production
 */
import { config as loadEnv } from 'dotenv';
import { Worker, type Job, type WorkerOptions } from 'bullmq';
import IORedis from 'ioredis';
import { QUEUE, QUEUE_NAMES, type QueueName } from './queues';
import { workerEnv } from './env';
import { processPrecreate, serviceClient } from './processors/precreate';
import { processAutoSubmit, sweepDueAttempts } from './processors/autosubmit';
import { processSectionLock, sweepDueSections } from './processors/section-lock';
import { processGrade, sweepUngradedAttempts } from './processors/grade';
import { processRelease, sweepDueReleases } from './processors/release';
import { processResultEmail, sweepPendingResultEmails } from './processors/email';
import { processCandidateWelcome } from './processors/candidate-welcome';
import { processAnalytics, sweepPendingAnalytics } from './processors/analytics';
import { processImportParse, sweepPendingImportDrafts } from './processors/import-parse';
import {
  processArtifactScan,
  sweepPendingArtifactScans,
} from './processors/artifact-scan';
import {
  processProctorPurge,
  sweepCaptureRetention,
} from './processors/proctor-retention';
import { emailSettings } from '../lib/services/email';

loadEnv({ path: ['.env.local', '.env'], quiet: true });

const env = workerEnv();

const log = (message: string, meta: Record<string, unknown> = {}) => {
  console.log(JSON.stringify({ ts: new Date().toISOString(), msg: message, ...meta }));
};

type JobHandler = (job: Job) => Promise<unknown>;

interface Registration {
  handler: JobHandler;
  /** Per-queue overrides, e.g. the email rate limit. */
  options?: Partial<WorkerOptions>;
}

const processors: Partial<Record<QueueName, Registration>> = {
  [QUEUE['attempt.precreate']]: {
    handler: ((job: Job) => processPrecreate(job as Job<{ scheduleId: string }>)) as JobHandler,
  },
  [QUEUE['attempt.autosubmit']]: {
    handler: ((job: Job) => processAutoSubmit(job as Job<{ attemptId: string }>)) as JobHandler,
  },
  [QUEUE['attempt.section.lock']]: {
    handler: ((job: Job) =>
      processSectionLock(
        job as Job<{ attemptId: string; sectionId?: string }>,
      )) as JobHandler,
  },
  [QUEUE['attempt.grade']]: {
    handler: ((job: Job) => processGrade(job as Job<{ attemptId: string }>)) as JobHandler,
  },
  [QUEUE['results.release']]: {
    handler: ((job: Job) => processRelease(job as Job<{ scheduleId: string }>)) as JobHandler,
  },
  [QUEUE['results.deliver']]: {
    handler: ((job: Job) =>
      processResultEmail(
        job as Job<{ attemptId?: string; scheduleId?: string }>,
      )) as JobHandler,
    /**
     * RATE LIMIT. Every transactional provider has a per-second ceiling, and a
     * cohort of six hundred released at once will find it. BullMQ's limiter is
     * per JOB, which is exactly why the schedule fan-out queues one job per
     * candidate rather than looping inside a single one.
     */
    options: {
      concurrency: Math.min(env.WORKER_CONCURRENCY, env.EMAIL_CONCURRENCY),
      limiter: { max: env.EMAIL_RATE_MAX, duration: env.EMAIL_RATE_WINDOW_MS },
    },
  },
  [QUEUE['candidate.welcome']]: {
    handler: ((job: Job) =>
      processCandidateWelcome(job as Job<{ userId: string }>)) as JobHandler,
    /**
     * The same provider ceiling as the result emails, on its own queue.
     *
     * A bulk enrolment is a hundred messages in a burst and every transactional
     * provider has a per-second limit, so the limiter is the same one — but the
     * queue is separate so an enrolment cannot sit behind a six-hundred-mark
     * release, and a release cannot sit behind an enrolment.
     */
    options: {
      concurrency: Math.min(env.WORKER_CONCURRENCY, env.EMAIL_CONCURRENCY),
      limiter: { max: env.EMAIL_RATE_MAX, duration: env.EMAIL_RATE_WINDOW_MS },
    },
  },
  [QUEUE['analytics.compute']]: {
    handler: ((job: Job) => processAnalytics(job as Job<{ scheduleId: string }>)) as JobHandler,
    // Aggregating a whole cohort is heavy; two at a time is plenty, and leaves
    // the database free for the exam that is still running next door.
    options: { concurrency: 2 },
  },
  [QUEUE['import.parse']]: {
    handler: ((job: Job) => processImportParse(job as Job<{ draftId: string }>)) as JobHandler,
    /**
     * ONE at a time. Reading a PDF is the only CPU-bound work in this process,
     * and it is the one job that can legitimately run for a minute; letting
     * eight of them compete would starve the jobs an exam in progress depends
     * on. An examiner waiting a few seconds longer for a parse is the right
     * thing to trade away.
     */
    options: { concurrency: 1 },
  },
  [QUEUE['artifact.scan']]: {
    handler: ((job: Job) =>
      processArtifactScan(job as Job<{ artifactId: string }>)) as JobHandler,
    /**
     * TWO at a time. Reading 25 MB and walking its head and tail is real work,
     * and a lab submitting photographs all at once will queue a few hundred of
     * them; letting eight compete would starve the autosubmit and grade jobs an
     * exam in progress depends on. A marker waiting a second longer for a
     * thumbnail is the right thing to trade away.
     */
    options: { concurrency: 2 },
  },
  [QUEUE['proctor.purge']]: {
    handler: ((job: Job) =>
      processProctorPurge(
        job as Job<{ attemptId: string; reason?: string }>,
      )) as JobHandler,
    /**
     * ONE at a time. An erasure is a sequence of Storage deletions, and running
     * several concurrently would mean several claims against the same tombstone
     * queue — which `for update skip locked` makes safe but pointless.
     */
    options: { concurrency: 1 },
  },
};

async function main() {
  const connection = new IORedis(env.REDIS_URL, {
    // BullMQ requires this: a blocking command must not be retried out from under it.
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });

  connection.on('error', (error) => log('redis.error', { error: error.message }));
  connection.on('ready', () => log('redis.ready'));

  const email = emailSettings();

  log('worker.starting', {
    node: process.version,
    redis: env.REDIS_URL.replace(/\/\/.*@/, '//***@'),
    queues: QUEUE_NAMES,
    registered: Object.keys(processors),
    concurrency: env.WORKER_CONCURRENCY,
    emailProvider: email.provider.name,
    emailRate: `${env.EMAIL_RATE_MAX}/${env.EMAIL_RATE_WINDOW_MS}ms`,
  });

  const workers: Worker[] = [];

  for (const [name, registration] of Object.entries(processors) as Array<
    [QueueName, Registration]
  >) {
    const worker = new Worker(
      name,
      async (job) => {
        const startedAt = Date.now();
        try {
          const result = await registration.handler(job);
          log('job.done', { queue: name, jobId: job.id, ms: Date.now() - startedAt });
          return result;
        } catch (cause) {
          log('job.failed', {
            queue: name,
            jobId: job.id,
            attempt: job.attemptsMade + 1,
            ms: Date.now() - startedAt,
            error: cause instanceof Error ? cause.message : String(cause),
          });
          throw cause;
        }
      },
      { connection, concurrency: env.WORKER_CONCURRENCY, ...registration.options },
    );

    worker.on('error', (error) => log('worker.error', { queue: name, error: error.message }));
    workers.push(worker);
    log('worker.listening', { queue: name, ...(registration.options ?? {}) });
  }

  // --- the sweepers --------------------------------------------------------
  const service = serviceClient();
  let sweeping = false;

  const sweep = async () => {
    // Skip rather than overlap: a slow sweep must not stack up behind itself.
    if (sweeping) return;
    sweeping = true;
    try {
      // Order matters only in that it is the exam-day order: finish attempts,
      // mark them, release them, then tell the candidates.
      /**
       * Pass 10: lock expired SECTIONS before finalising expired attempts.
       *
       * This order is the exam-day one. A section whose clock ran out in the
       * last tick must stop accepting answers before anything else happens to
       * the paper, and an attempt that is about to be auto-submitted has
       * nothing left to gain from its sections being tidied afterwards.
       */
      await sweepDueSections(service, env.SWEEPER_BATCH, log);
      await sweepDueAttempts(service, env.SWEEPER_BATCH, log);
      /**
       * Pass 8: scan before grading.
       *
       * Not because grading needs the verdict — a candidate's answer counts
       * whatever the scan says — but because the queue is where a marker picks
       * work up, and an item reaching a marker before its files have been looked
       * at is the one ordering that gains nothing.
       */
      await sweepPendingArtifactScans(env.SCAN_SWEEPER_BATCH);
      await sweepUngradedAttempts(service, env.GRADE_SWEEPER_BATCH, log);
      await sweepDueReleases(service, env.RELEASE_SWEEPER_BATCH, log);
      await sweepPendingResultEmails(service, env.EMAIL_SWEEPER_BATCH, log);
      await sweepPendingAnalytics(service, env.ANALYTICS_SWEEPER_BATCH, log);
      await sweepPendingImportDrafts(service, env.IMPORT_SWEEPER_BATCH, log);
      /**
       * Pass 9: retention LAST, deliberately.
       *
       * It is the only sweeper whose deadline is measured in days rather than
       * seconds, so it goes behind everything an exam in progress depends on. It
       * also has to run on every tick regardless: the tombstone drain is the
       * only path to destroying the bytes behind a CASCADE-deleted attempt, and
       * nothing in application code sees those deletions happen.
       */
      await sweepCaptureRetention(env.RETENTION_SWEEPER_BATCH, log);
    } catch (cause) {
      log('sweeper.error', { error: cause instanceof Error ? cause.message : String(cause) });
    } finally {
      sweeping = false;
    }
  };

  const sweeper = setInterval(sweep, env.SWEEPER_INTERVAL_MS);
  // Run once on boot: if the worker was down over a deadline, catch up now.
  void sweep();

  const heartbeat = setInterval(() => {
    log('worker.heartbeat', { uptimeSec: Math.round(process.uptime()) });
  }, env.WORKER_HEARTBEAT_MS);

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('worker.shutdown', { signal });

    clearInterval(sweeper);
    clearInterval(heartbeat);

    // Let in-flight jobs finish rather than orphaning them mid-write.
    await Promise.allSettled(workers.map((worker) => worker.close()));
    await connection.quit().catch(() => connection.disconnect());

    log('worker.stopped');
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));

  log('worker.ready', { sweeperIntervalMs: env.SWEEPER_INTERVAL_MS });
}

main().catch((cause: unknown) => {
  log('worker.fatal', { error: cause instanceof Error ? cause.message : String(cause) });
  process.exit(1);
});
