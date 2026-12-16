import { NextResponse } from 'next/server';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';
import { purgeAttemptCaptures } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/captures/purge — the erasure path (§15.1's
 * "short, configurable retention"; the DPDP Act's right to erasure).
 *
 * Destroys every capture for one attempt: the rows here, the bytes through the
 * tombstone queue, which the service drains before returning — so somebody who
 * asked for their photographs to be deleted and then asked whether it had
 * happened gets the honest answer.
 *
 * `purge_attempt_captures()` admits an org admin or the system, and nobody else.
 * An invigilator can waive a check and judge a photograph; destroying records is
 * a different authority again.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await purgeAttemptCaptures(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
