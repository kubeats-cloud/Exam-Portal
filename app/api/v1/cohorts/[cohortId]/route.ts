import { NextResponse } from 'next/server';
import { listCohortMembers, updateCohort } from '@/lib/services/cohorts';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET — one cohort's membership. Named where the caller may read the directory. */
export async function GET(_request: Request, context: { params: Promise<{ cohortId: string }> }) {
  const { cohortId } = await context.params;

  const id = checkUuid(cohortId, 'cohortId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await listCohortMembers(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}

/**
 * PATCH /api/v1/cohorts/:id — rename, archive, or restore.
 *
 * There is deliberately NO DELETE beside this. `cohorts_delete_admin` exists and
 * an org admin could use it, but `assignments.cohort_id` is ON DELETE CASCADE
 * (migration 0004): deleting a cohort silently removes its assignment from every
 * scheduled sitting, including one that opens tomorrow, and leaves any attempt
 * already pre-created behind with nothing explaining why its candidates are no
 * longer assigned. Un-assigning a sitting is a decision about an EXAM and
 * belongs on the schedule, where `assignment.delete` audits it; retiring a
 * cohort is `status = 'archived'`, which is reversible because last year's
 * Section A still names who sat last year's paper.
 */
export async function PATCH(request: Request, context: { params: Promise<{ cohortId: string }> }) {
  const { cohortId } = await context.params;

  const id = checkUuid(cohortId, 'cohortId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await updateCohort(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
