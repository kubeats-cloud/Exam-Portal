import { NextResponse } from 'next/server';
import { createAssignment, resolveAssignedCandidates } from '@/lib/services/exams';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST — assign a cohort or an individual candidate to a schedule. */
export async function POST(request: Request, context: { params: Promise<{ scheduleId: string }> }) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await createAssignment(session.supabase, id, session.profile.id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 201 });
}

/**
 * GET — the assignments on a schedule, plus the distinct candidates they expand
 * to. Pass 3's pre-create worker needs exactly that candidate list.
 */
export async function GET(_request: Request, context: { params: Promise<{ scheduleId: string }> }) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const { data, error } = await session.supabase
    .from('assignments')
    .select('id, cohort_id, user_id, created_at, cohorts!assignments_cohort_id_fkey ( id, name )')
    .eq('schedule_id', id)
    .order('created_at');

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  const candidates = await resolveAssignedCandidates(session.supabase, id);
  if ('error' in candidates) return failed(candidates);

  return NextResponse.json({
    assignments: data ?? [],
    candidateCount: candidates.userIds.length,
  });
}
