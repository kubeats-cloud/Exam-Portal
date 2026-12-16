import { z } from 'zod';

/** The worker's own environment contract — validated at boot, not at first use. */
const WorkerEnv = z.object({
  REDIS_URL: z.url().default('redis://127.0.0.1:6379'),
  NEXT_PUBLIC_SUPABASE_URL: z.url(),
  /** The worker acts for the system, so it legitimately holds the service-role key. */
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(8),
  WORKER_HEARTBEAT_MS: z.coerce.number().int().min(1_000).default(30_000),
  /**
   * How often the auto-submit sweeper asks the database for overdue attempts.
   * 15s keeps the worst-case lateness small without hammering the database:
   * one indexed query per tick, regardless of how many exams are running.
   */
  SWEEPER_INTERVAL_MS: z.coerce.number().int().min(1_000).max(300_000).default(15_000),
  /** Attempts finalised per sweep, so a backlog drains over several ticks. */
  SWEEPER_BATCH: z.coerce.number().int().min(1).max(2000).default(200),

  /* --- Pass 4: grading, release, email, analytics ------------------------- */

  /** Ungraded finalised attempts picked up per sweep. */
  GRADE_SWEEPER_BATCH: z.coerce.number().int().min(1).max(500).default(100),
  /** Schedules whose results are overdue for release, per sweep. */
  RELEASE_SWEEPER_BATCH: z.coerce.number().int().min(1).max(500).default(50),
  /** Released results queued for email per sweep. */
  EMAIL_SWEEPER_BATCH: z.coerce.number().int().min(1).max(2000).default(200),
  /**
   * Schedules whose analytics were requested, per sweep. Deliberately small:
   * aggregating a cohort is the heaviest thing this process does, and it must
   * not compete with an exam that is still running.
   */
  ANALYTICS_SWEEPER_BATCH: z.coerce.number().int().min(1).max(50).default(5),

  /* --- Pass 6: PDF-assisted import --------------------------------------- */

  /**
   * Uploaded documents parsed per sweep. Very small on purpose: reading a PDF
   * is the only CPU-bound work this process does, and the sweeper is the
   * backstop rather than the normal path — the queue is.
   */
  IMPORT_SWEEPER_BATCH: z.coerce.number().int().min(1).max(20).default(2),
  /**
   * Pass 8. Larger than the import batch because a scan is seconds rather than a
   * minute, and a lab submitting photographs produces them in bursts.
   */
  SCAN_SWEEPER_BATCH: z.coerce.number().int().min(1).max(200).default(25),

  /* --- Pass 9: proctoring retention -------------------------------------- */

  /**
   * Capture rows destroyed per retention sweep, and the floor on how many
   * storage objects are then removed.
   *
   * Modest: retention is measured in days, so there is no hurry, and a sweep
   * that tried to delete ten thousand objects at once would hold the process
   * while an exam is in progress next door. A backlog drains over several ticks,
   * which for a deadline measured in days is exactly the right trade.
   */
  RETENTION_SWEEPER_BATCH: z.coerce.number().int().min(1).max(1000).default(200),

  /**
   * Email rate limit, applied by BullMQ to the results.deliver queue.
   *
   * Every transactional provider has a per-second ceiling (Resend's default is
   * 2/s on a new account, SES's depends on the sending quota) and a released
   * cohort of six hundred will find it within a second. Default conservatively
   * and raise it per deployment.
   */
  EMAIL_RATE_MAX: z.coerce.number().int().min(1).max(1000).default(8),
  EMAIL_RATE_WINDOW_MS: z.coerce.number().int().min(100).max(60_000).default(1_000),
  /** Parallel sends. Kept low so the limiter, not the pool, sets the pace. */
  EMAIL_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
});

export type WorkerEnv = z.infer<typeof WorkerEnv>;

export function workerEnv(): WorkerEnv {
  const parsed = WorkerEnv.safeParse(process.env);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('\n  ');
    throw new Error(`Worker environment is invalid:\n  ${detail}`);
  }
  return parsed.data;
}
