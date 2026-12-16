import type { Job } from 'bullmq';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { loadBlueprint } from '../../lib/services/exams';
import { buildAttempt, loadScheduleContext } from '../../lib/services/attempts/build';
import { cachePaper } from '../../lib/services/attempts/cache';
import { resolveAssignedCandidates } from '../../lib/services/exams/scheduling';

/**
 * Pre-create (docs/BUILD-SPEC.md §6 step 1).
 *
 * Fires at opens_at − 30min. For every assigned candidate it builds an attempt
 * with its paper — resolving section_rules, drawing from pools and shuffling via
 * the PURE engine with a per-attempt seed, answer keys stripped — stores it in
 * attempts.paper_jsonb at status PRECREATED, and caches it to Redis.
 *
 * Properties that matter on exam morning:
 *   * **Idempotent.** `unique (schedule_id, user_id)` means a re-run, a retry or a
 *     race with a lazy build cannot produce a second attempt.
 *   * **Partial progress is kept.** A candidate who fails to build does not stop
 *     the batch; the job reports the failures and the lazy path covers them.
 *   * **Never load-bearing.** If this job never runs, every start still works —
 *     it just pays the composition cost once, at start.
 *
 * Runs as service_role: composing a paper requires reading the exam definition
 * and writing attempts, neither of which any candidate may do.
 */

export interface PrecreateResult {
  scheduleId: string;
  candidates: number;
  created: number;
  existing: number;
  failed: number;
  errors: string[];
}

export function serviceClient(): SupabaseClient<Database> {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) {
    throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required');
  }
  return createClient<Database>(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function precreateForSchedule(
  service: SupabaseClient<Database>,
  scheduleId: string,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<PrecreateResult> {
  const result: PrecreateResult = {
    scheduleId,
    candidates: 0,
    created: 0,
    existing: 0,
    failed: 0,
    errors: [],
  };

  const context = await loadScheduleContext(service, scheduleId);
  if ('error' in context) {
    result.errors.push(context.error);
    return result;
  }

  if (context.context.status === 'cancelled') {
    log('precreate.skipped', { scheduleId, reason: 'schedule cancelled' });
    return result;
  }

  const candidates = await resolveAssignedCandidates(service, scheduleId);
  if ('error' in candidates) {
    result.errors.push(candidates.error);
    return result;
  }
  result.candidates = candidates.userIds.length;

  if (candidates.userIds.length === 0) {
    log('precreate.empty', { scheduleId });
    return result;
  }

  // One blueprint read for the whole batch: the pools are the same for everyone,
  // only the seed differs. This is what keeps 600 pre-creates cheap.
  const blueprint = await loadBlueprint(service, context.context.examVersionId);
  if ('error' in blueprint) {
    result.errors.push(blueprint.error);
    return result;
  }

  for (const userId of candidates.userIds) {
    const built = await buildAttempt(service, {
      context: context.context,
      userId,
      blueprint,
    });

    if ('error' in built) {
      result.failed += 1;
      // Keep the message, carry on: one bad candidate must not stop the batch.
      result.errors.push(`${userId}: ${built.error}`);
      continue;
    }

    if (built.attempt.created) result.created += 1;
    else result.existing += 1;

    if (built.paper) await cachePaper(built.attempt.attemptId, built.paper);
  }

  // Audited as the system: actor_id is null, which the append-only trail allows.
  const { error: auditError } = await service.from('audit_log').insert({
    actor_id: null,
    org_id: context.context.orgId,
    action: 'attempt.precreate',
    entity: 'schedule',
    entity_id: scheduleId,
    after_jsonb: {
      candidates: result.candidates,
      created: result.created,
      existing: result.existing,
      failed: result.failed,
    },
  });
  if (auditError) log('precreate.audit_failed', { scheduleId, error: auditError.message });

  return result;
}

export async function processPrecreate(job: Job<{ scheduleId: string }>): Promise<PrecreateResult> {
  const { scheduleId } = job.data;
  if (!scheduleId) throw new Error('precreate job has no scheduleId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }));
  };

  log('precreate.start', { scheduleId });
  const result = await precreateForSchedule(serviceClient(), scheduleId, log);
  log('precreate.done', { ...result, errors: result.errors.slice(0, 5) });

  // Only a total failure is worth a retry; partial failures are reported and the
  // lazy path at start covers the affected candidates.
  if (result.candidates > 0 && result.created === 0 && result.existing === 0) {
    throw new Error(`pre-create produced no attempts: ${result.errors.slice(0, 3).join('; ')}`);
  }

  return result;
}
