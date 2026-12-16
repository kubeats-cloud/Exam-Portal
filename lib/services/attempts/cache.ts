import 'server-only';

import IORedis from 'ioredis';
import type { ComposedPaper } from '@/lib/engine';

/**
 * Redis cache for composed papers (docs/BUILD-SPEC.md §6 step 1: "Cache to Redis
 * too").
 *
 * Every function here is best-effort. The database is the source of truth; this
 * only keeps the synchronized start off the database for the few minutes when
 * hundreds of candidates press "I am ready" at once. A cache miss, a timeout or
 * no Redis at all costs one extra single-row read, never a failed start.
 */

let client: IORedis | null = null;
let disabled = false;

function getClient(): IORedis | null {
  if (disabled) return null;

  const url = process.env.REDIS_URL;
  if (!url || url.trim().length === 0) {
    disabled = true;
    return null;
  }

  if (!client) {
    client = new IORedis(url, {
      maxRetriesPerRequest: 1,
      enableReadyCheck: false,
      // Exam day: a slow cache must never become a slow start.
      connectTimeout: 2000,
      commandTimeout: 1000,
      lazyConnect: false,
    });
    client.on('error', (error) => {
      console.error('[paper-cache] redis error', error.message);
    });
  }
  return client;
}

const paperKey = (attemptId: string) => `attempt:${attemptId}:paper`;

/** Papers live a little beyond the longest exam, then expire on their own. */
export const PAPER_TTL_SEC = 12 * 3600;

export async function cachePaper(attemptId: string, paper: ComposedPaper): Promise<boolean> {
  const redis = getClient();
  if (!redis) return false;

  try {
    await redis.set(paperKey(attemptId), JSON.stringify(paper), 'EX', PAPER_TTL_SEC);
    return true;
  } catch (cause) {
    console.error('[paper-cache] write failed', cause instanceof Error ? cause.message : cause);
    return false;
  }
}

export async function readCachedPaper(attemptId: string): Promise<ComposedPaper | null> {
  const redis = getClient();
  if (!redis) return null;

  try {
    const raw = await redis.get(paperKey(attemptId));
    if (!raw) return null;
    return JSON.parse(raw) as ComposedPaper;
  } catch (cause) {
    console.error('[paper-cache] read failed', cause instanceof Error ? cause.message : cause);
    return null;
  }
}

/** Dropped once an attempt is finalised; the paper is no longer a hot read. */
export async function dropCachedPaper(attemptId: string): Promise<void> {
  const redis = getClient();
  if (!redis) return;
  try {
    await redis.del(paperKey(attemptId));
  } catch {
    // A stale cache entry expires on its own; nothing to do.
  }
}

export async function closePaperCache(): Promise<void> {
  if (!client) return;
  await client.quit().catch(() => client?.disconnect());
  client = null;
}
