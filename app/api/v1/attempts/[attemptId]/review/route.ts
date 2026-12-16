import { NextResponse } from 'next/server';
import { loadAttemptReview } from '@/lib/services/results';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/review — the candidate's own paper with the
 * correct answers.
 *
 * The only endpoint in the system that returns an answer key to a non-staff
 * caller, and every gate is in `get_attempt_review()`: ownership, the result
 * being released, the exam opting in, and no sitting on the schedule still being
 * open. A 403 from here is that function refusing, not a check in this file.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await loadAttemptReview(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
