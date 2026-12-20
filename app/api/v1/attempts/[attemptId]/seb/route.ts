import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/seb (Pass 11).
 *
 * What the candidate's own browser may know: that this exam requires Safe Exam
 * Browser, and what to say about it. No key, by construction — the RPC behind
 * this reads `settings_jsonb.seb`, which is policy, and never touches
 * `exam_seb_configs`, which is secret.
 *
 * Note the path: `/api/v1/attempts/:id/...` is itself SEB-gated by the proxy, so
 * on a locked-down exam this endpoint is reachable only from inside SEB. That is
 * correct — the screen that tells a candidate to open SEB is rendered from the
 * attempt state the page already has, not from this call.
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

  const { data, error } = await session.supabase.rpc('attempt_seb_requirement', {
    p_attempt_id: id,
  });

  if (error) {
    return failed({
      error: error.message,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 403 : 400,
    });
  }

  return NextResponse.json(data, { headers: { 'cache-control': 'no-store' } });
}
