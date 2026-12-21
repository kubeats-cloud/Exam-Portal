import { NextResponse } from 'next/server';
import { createCohort, listCohorts } from '@/lib/services/cohorts';
import { failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/cohorts — every cohort the caller can see, with member and
 * assignment counts.
 *
 * `cohorts_select_own_org` is org-wide READ, so this answers for a reviewer and
 * an analyst too. The management screen reads the same service server-side; this
 * route exists for the integrator surface and for the picker's refresh.
 */
export async function GET() {
  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await listCohorts(session.supabase);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}

/**
 * POST /api/v1/cohorts — create one (parity backlog §E #2).
 *
 * `cohorts_insert_staff` decides: `super_admin`, `org_admin` and `examiner`
 * inside their own org. Nothing in this handler or its service re-states that
 * list as a check — a caller the policy refuses gets `42501`, which the service
 * turns into a 403.
 *
 * `org_id` comes from the SESSION, never from the body. The policy's
 * `org_id = app.current_org_id()` would refuse a forged one anyway; not having
 * a field for it means there is nothing to forge.
 */
export async function POST(request: Request) {
  const session = await withSession();
  if (isResponse(session)) return session;

  if (!session.profile.org_id) {
    return NextResponse.json(
      { error: 'Your account is not attached to an organisation, so it cannot own a cohort' },
      { status: 409 },
    );
  }

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await createCohort(
    session.supabase,
    session.profile.org_id,
    session.profile.id,
    body,
  );
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 201, headers: { 'cache-control': 'no-store' } });
}
