import { NextResponse } from 'next/server';
import { SubmitAttemptInput } from '@/lib/contracts';
import { submitAttempt } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { parseJson } from '@/lib/services/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/submit — explicit submit (§6 step 4).
 *
 * finalize_attempt() does the transition in ONE transaction and is idempotent, so
 * a double-tap, a retry, or a race with the delayed auto-submit job all end with
 * one finalised attempt and one receipt. Grading is enqueued, not performed —
 * that is Pass 4.
 */
export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const parsed = await parseJson(request, SubmitAttemptInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await submitAttempt(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
