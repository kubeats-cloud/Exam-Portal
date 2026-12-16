import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CreateAssignmentInput,
  CreateScheduleInput,
  UpdateScheduleInput,
  UpsertAccommodationInput,
} from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import { recordAuditEvent } from '../audit';
import { enqueuePrecreate, enqueueResultRelease } from '@/lib/queue';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Scheduling, assignment and accommodations (docs/BUILD-SPEC.md §9).
 *
 * Every instant crosses this boundary as an ISO string and is stored as
 * timestamptz — UTC. `schedules.timezone` records the zone the window should be
 * RENDERED in, which is a presentation concern, never a storage one. Pass 3's
 * deadline maths works in UTC and the UI formats into the exam's zone.
 */

const fieldIssues = (error: { issues: Array<{ path: PropertyKey[]; message: string }> }) =>
  error.issues.map((i) => ({ path: i.path.join('.'), message: i.message }));

export async function createSchedule(
  supabase: Client,
  orgId: string,
  actorId: string,
  input: unknown,
): Promise<{ scheduleId: string } | Fail> {
  const parsed = CreateScheduleInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }
  const s = parsed.data;

  const { data, error } = await supabase
    .from('schedules')
    .insert({
      exam_version_id: s.examVersionId,
      org_id: orgId,
      name: s.name,
      // new Date(...).toISOString() normalises any offset the client sent to UTC.
      opens_at: new Date(s.opensAt).toISOString(),
      closes_at: new Date(s.closesAt).toISOString(),
      timezone: s.timezone,
      centre_id: s.centreId,
      late_start_limit_sec: s.lateStartLimitSec,
      status: 'scheduled',
      created_by: actorId,
    })
    .select('id')
    .single();

  if (error) {
    // Raised by app.assert_schedule_version_published().
    if (error.message.includes('not published')) {
      return { error: 'That exam version is not published yet, so it cannot be scheduled', status: 409 };
    }
    if (error.message.includes('IANA time zone')) {
      return { error: `"${s.timezone}" is not a known time zone`, status: 400 };
    }
    if (error.code === '42501') {
      return { error: 'Your roles do not permit scheduling this exam', status: 403 };
    }
    if (error.code === '23514') {
      return { error: 'The exam window is not valid (it must close after it opens)', status: 400 };
    }
    return { error: error.message, status: 400 };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'schedule.create',
    entity: 'schedule',
    entityId: data.id,
    after: {
      examVersionId: s.examVersionId,
      opensAt: new Date(s.opensAt).toISOString(),
      closesAt: new Date(s.closesAt).toISOString(),
      timezone: s.timezone,
      lateStartLimitSec: s.lateStartLimitSec,
    },
  });
  if ('error' in audit) console.error('[audit] schedule.create failed', audit.error);

  // Auto-release at closes_at (docs/BUILD-SPEC.md ss11). Queued here rather than
  // at grading time because the moment is a property of the WINDOW, not of any
  // one candidate finishing. Fail-soft: the worker's release sweeper reads
  // due_result_releases() from the database, so a lost job costs one sweep.
  const release = await enqueueResultRelease(data.id, new Date(s.closesAt).getTime());
  if (!release.enqueued) {
    console.warn(`[schedule.create] result release not queued for ${data.id}: ${release.reason}`);
  }

  return { scheduleId: data.id };
}

export async function updateSchedule(
  supabase: Client,
  scheduleId: string,
  input: unknown,
): Promise<{ ok: true } | Fail> {
  const parsed = UpdateScheduleInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }

  const patch: Record<string, unknown> = {};
  if (parsed.data.name !== undefined) patch.name = parsed.data.name;
  if (parsed.data.opensAt !== undefined) patch.opens_at = new Date(parsed.data.opensAt).toISOString();
  if (parsed.data.closesAt !== undefined) patch.closes_at = new Date(parsed.data.closesAt).toISOString();
  if (parsed.data.timezone !== undefined) patch.timezone = parsed.data.timezone;
  if (parsed.data.lateStartLimitSec !== undefined) {
    patch.late_start_limit_sec = parsed.data.lateStartLimitSec;
  }
  if (parsed.data.status !== undefined) patch.status = parsed.data.status;

  if (Object.keys(patch).length === 0) return { error: 'Nothing to update', status: 400 };

  // Qualified UPDATE on the primary key.
  const { error, count } = await supabase
    .from('schedules')
    .update(patch as never, { count: 'exact' })
    .eq('id', scheduleId);

  if (error) {
    if (error.code === '23514') {
      return { error: 'The exam window is not valid (it must close after it opens)', status: 400 };
    }
    return { error: error.message, status: 400 };
  }
  if (count === 0) return { error: 'Schedule not found or not editable', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'schedule.update',
    entity: 'schedule',
    entityId: scheduleId,
    after: patch,
  });
  if ('error' in audit) console.error('[audit] schedule.update failed', audit.error);

  // Moving the close time moves the auto-release with it. The job id is derived
  // from the schedule, so this replaces the old job rather than adding one.
  if (parsed.data.closesAt !== undefined) {
    const release = await enqueueResultRelease(
      scheduleId,
      new Date(parsed.data.closesAt).getTime(),
    );
    if (!release.enqueued) {
      console.warn(`[schedule.update] result release not requeued for ${scheduleId}: ${release.reason}`);
    }
  }

  return { ok: true };
}

export async function createAssignment(
  supabase: Client,
  scheduleId: string,
  actorId: string,
  input: unknown,
): Promise<{ assignmentId: string } | Fail> {
  const parsed = CreateAssignmentInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }

  const { data, error } = await supabase
    .from('assignments')
    .insert({
      schedule_id: scheduleId,
      cohort_id: parsed.data.cohortId,
      user_id: parsed.data.userId,
      created_by: actorId,
    })
    .select('id')
    .single();

  if (error) {
    if (error.code === '23505') {
      return { error: 'That cohort or candidate is already assigned to this schedule', status: 409 };
    }
    if (error.code === '42501') {
      return { error: 'Your roles do not permit assigning candidates to this schedule', status: 403 };
    }
    if (error.code === '23503') {
      return { error: 'That cohort or candidate does not exist, or you cannot reach it', status: 400 };
    }
    return { error: error.message, status: 400 };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'assignment.create',
    entity: 'assignment',
    entityId: data.id,
    after: { scheduleId, cohortId: parsed.data.cohortId, userId: parsed.data.userId },
  });
  if ('error' in audit) console.error('[audit] assignment.create failed', audit.error);

  // Pre-create at opens_at − 30min (docs/BUILD-SPEC.md §6 step 1). The job id is
  // derived from the schedule, so assigning ten cohorts queues one job. Fail-soft:
  // if Redis is unreachable the start endpoint still builds lazily, so a queue
  // outage degrades exam day rather than stopping it.
  const { data: schedule } = await supabase
    .from('schedules')
    .select('opens_at')
    .eq('id', scheduleId)
    .maybeSingle();

  if (schedule) {
    const queued = await enqueuePrecreate(scheduleId, new Date(schedule.opens_at).getTime());
    if (!queued.enqueued) {
      console.warn(`[assignment.create] pre-create not queued for ${scheduleId}: ${queued.reason}`);
    }
  }

  return { assignmentId: data.id };
}

export async function deleteAssignment(
  supabase: Client,
  assignmentId: string,
): Promise<{ ok: true } | Fail> {
  const { error, count } = await supabase
    .from('assignments')
    .delete({ count: 'exact' })
    .eq('id', assignmentId);

  if (error) return { error: error.message, status: 400 };
  if (count === 0) return { error: 'Assignment not found', status: 404 };

  const audit = await recordAuditEvent(supabase, {
    action: 'assignment.delete',
    entity: 'assignment',
    entityId: assignmentId,
  });
  if ('error' in audit) console.error('[audit] assignment.delete failed', audit.error);

  return { ok: true };
}

/** Sets or replaces a candidate's extra-time multiplier for one exam. */
export async function upsertAccommodation(
  supabase: Client,
  examId: string,
  actorId: string,
  input: unknown,
): Promise<{ accommodationId: string } | Fail> {
  const parsed = UpsertAccommodationInput.safeParse(input);
  if (!parsed.success) {
    return { error: 'Validation failed', status: 400, details: fieldIssues(parsed.error) };
  }

  const { data, error } = await supabase
    .from('accommodations')
    .upsert(
      {
        exam_id: examId,
        user_id: parsed.data.userId,
        time_multiplier: parsed.data.timeMultiplier,
        note: parsed.data.note,
        created_by: actorId,
      },
      { onConflict: 'user_id,exam_id' },
    )
    .select('id')
    .single();

  if (error) {
    if (error.code === '42501') {
      return { error: 'Your roles do not permit setting accommodations for this exam', status: 403 };
    }
    if (error.code === '23514') {
      return { error: 'The time multiplier must be between 1.0 and 3.0', status: 400 };
    }
    return { error: error.message, status: 400 };
  }

  const audit = await recordAuditEvent(supabase, {
    action: 'accommodation.upsert',
    entity: 'accommodation',
    entityId: data.id,
    after: {
      examId,
      userId: parsed.data.userId,
      timeMultiplier: parsed.data.timeMultiplier,
    },
  });
  if ('error' in audit) console.error('[audit] accommodation.upsert failed', audit.error);

  return { accommodationId: data.id };
}

/**
 * PostgREST caps every response at `api.max_rows` (1000 by default), and it does
 * so SILENTLY — a 1,200-candidate batch comes back as 1,000 rows with no error.
 * Everything that enumerates candidates must therefore page explicitly, or
 * attempts simply go missing for the candidates past the cap. Found by the
 * synchronized-start load test at 1,200.
 */
const PAGE_SIZE = 1000;

/**
 * Expands a schedule's assignments into the distinct candidates it covers.
 *
 * Pass 3's pre-create worker needs exactly this list, and it has to be complete:
 * a candidate missing from it has no attempt on exam morning. Reads run as the
 * caller, so RLS limits it to schedules and cohorts the staff member may see.
 */
export async function resolveAssignedCandidates(
  supabase: Client,
  scheduleId: string,
): Promise<{ userIds: string[] } | Fail> {
  const userIds = new Set<string>();
  const cohortIds: string[] = [];

  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data, error } = await supabase
      .from('assignments')
      .select('cohort_id, user_id')
      .eq('schedule_id', scheduleId)
      .order('id')
      .range(offset, offset + PAGE_SIZE - 1);

    if (error) return { error: error.message, status: 400 };

    for (const assignment of data ?? []) {
      if (assignment.user_id) userIds.add(assignment.user_id);
      if (assignment.cohort_id) cohortIds.push(assignment.cohort_id);
    }

    if (!data || data.length < PAGE_SIZE) break;
  }

  for (const cohortId of cohortIds) {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { data, error } = await supabase
        .from('cohort_members')
        .select('user_id')
        .eq('cohort_id', cohortId)
        .order('user_id')
        .range(offset, offset + PAGE_SIZE - 1);

      if (error) return { error: error.message, status: 400 };
      for (const member of data ?? []) userIds.add(member.user_id);
      if (!data || data.length < PAGE_SIZE) break;
    }
  }

  return { userIds: [...userIds].sort() };
}
