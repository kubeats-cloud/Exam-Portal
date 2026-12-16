import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { refreshScheduleAnalytics } from '../../lib/services/analytics';
import { serviceClient } from './precreate';

/**
 * Staff analytics (docs/BUILD-SPEC.md §11: "generated async, cached,
 * paginated").
 *
 * This is the "async" half. A 600-candidate, 200-question paper is 120,000
 * grade rows; aggregating it is minutes of database work on a bad day and must
 * never happen inside an HTTP request. The API reads the cache and, when it is
 * cold, asks for a computation by marking the row pending — which the sweeper
 * below picks up.
 */

export interface AnalyticsJobResult {
  scheduleId: string;
  sampleSize: number;
  items: number;
}

export async function processAnalytics(
  job: Job<{ scheduleId: string }>,
): Promise<AnalyticsJobResult> {
  const { scheduleId } = job.data;
  if (!scheduleId) throw new Error('analytics job has no scheduleId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  const started = Date.now();
  const outcome = await refreshScheduleAnalytics(serviceClient(), scheduleId);

  if ('error' in outcome) {
    if (/schedule not found/i.test(outcome.error)) {
      log('analytics.gone', { scheduleId });
      return { scheduleId, sampleSize: 0, items: 0 };
    }
    log('analytics.failed', { scheduleId, error: outcome.error });
    throw new Error(outcome.error);
  }

  log('analytics.done', { scheduleId, ...outcome, ms: Date.now() - started });
  return { scheduleId, ...outcome };
}

/**
 * Picks up the analytics a staff member asked for.
 *
 * `request_schedule_analytics()` marks a row pending when the API finds a cold
 * cache; this is what turns that request into work. Running it on the sweeper
 * rather than from the request is the whole point — an examiner holding down F5
 * cannot start a hundred aggregations.
 */
export async function sweepPendingAnalytics(
  service: SupabaseClient<Database>,
  limit = 5,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ pending: number; computed: number; failed: number }> {
  const summary = { pending: 0, computed: 0, failed: 0 };

  const { data, error } = await service
    .from('schedule_analytics')
    .select('schedule_id')
    .eq('status', 'pending')
    .order('requested_at')
    .limit(Math.max(1, Math.min(limit, 50)));

  if (error) {
    log('analytics_sweeper.query_failed', { error: error.message });
    return summary;
  }

  // Both kinds are computed in one pass, so the same schedule listed twice is
  // one piece of work.
  const scheduleIds = [...new Set((data ?? []).map((row) => row.schedule_id))];
  summary.pending = scheduleIds.length;
  if (scheduleIds.length === 0) return summary;

  for (const scheduleId of scheduleIds) {
    const outcome = await refreshScheduleAnalytics(service, scheduleId);
    if ('error' in outcome) {
      summary.failed += 1;
      log('analytics_sweeper.failed', { scheduleId, error: outcome.error });
      continue;
    }
    summary.computed += 1;
  }

  log('analytics_sweeper.done', summary);
  return summary;
}
