import { NextResponse } from 'next/server';
import { addCohortMembers } from '@/lib/services/cohorts';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/cohorts/:id/members — enrol one or more candidates.
 *
 * A LIST, because enrolling a section is one act performed once rather than
 * forty requests, and because one statement cannot leave half a cohort enrolled.
 * `cohort_members_insert_staff` decides, per row, against the cohort's own org.
 */
export async function POST(request: Request, context: { params: Promise<{ cohortId: string }> }) {
  const { cohortId } = await context.params;

  const id = checkUuid(cohortId, 'cohortId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await addCohortMembers(session.supabase, id, session.profile.id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 201, headers: { 'cache-control': 'no-store' } });
}
