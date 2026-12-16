import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { loadAttemptCaptures } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/captures
 *
 * The identity record and the snapshot timeline for one attempt (§15.1: the
 * captures are "shown on the invigilator dashboard", and the snapshots
 * "surfaced to the invigilator/review queue with any flags").
 *
 * One endpoint for the invigilator's panel and for a candidate reading their own
 * record, because `app.can_view_captures()` already defines who may look and two
 * endpoints would be two places for that to drift. Nothing here returns a
 * storage key: each capture is addressed by id, and the bytes come from
 * `/captures/:captureId`, which re-authorises per request.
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

  const outcome = await loadAttemptCaptures(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.view, { headers: { 'cache-control': 'no-store' } });
}
