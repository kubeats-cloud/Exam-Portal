import { NextResponse } from 'next/server';
import { loadAttemptResult } from '@/lib/services/results';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/result — what the receipt polls.
 *
 * `{ released: false }` is a 200, not a 404: "your exam is recorded and your
 * result is not out yet" is a successful answer, and it is the one a candidate
 * needs on the screen immediately after submitting. The held shape carries no
 * score field at all, so a client bug cannot reveal a mark that is still held.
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

  const outcome = await loadAttemptResult(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.view, { headers: { 'cache-control': 'no-store' } });
}
