import { NextResponse } from 'next/server';
import { removeCohortMember } from '@/lib/services/cohorts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * DELETE /api/v1/cohorts/:id/members/:userId — remove one candidate.
 *
 * `cohort_members_delete_staff` decides. A caller the policy refuses deletes
 * ZERO rows and gets no error, so the service distinguishes "not permitted" from
 * "not a member" by asking whether the row is still visible — the same shape the
 * UPDATE path uses, because a silent no-op reported as success is the worst
 * answer a remove button can give.
 */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ cohortId: string; userId: string }> },
) {
  const { cohortId, userId } = await context.params;

  const id = checkUuid(cohortId, 'cohortId');
  if (isResponse(id)) return id;

  const member = checkUuid(userId, 'userId');
  if (isResponse(member)) return member;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await removeCohortMember(session.supabase, id, member);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
