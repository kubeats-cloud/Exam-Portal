import { NextResponse } from 'next/server';
import { startAttempt } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/start — the timer starts here.
 *
 * O(1) by construction: duration, grace and the accommodation multiplier were
 * resolved at pre-create and live on the attempt row, so no paper composition
 * and no joins happen on this path (docs/BUILD-SPEC.md §6 step 2).
 *
 * Idempotent: a reload or a double-tap resumes rather than restarting.
 */
export async function POST(_request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await startAttempt(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
