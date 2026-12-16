import { NextResponse } from 'next/server';
import { unlockLogin } from '@/lib/services/invigilation';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/unlock (docs/BUILD-SPEC.md §12).
 *
 * The counterpart to the login throttle: a candidate locked out by repeated
 * failed sign-ins on a lab machine, let back in by the invigilator standing next
 * to them rather than by waiting out a backoff.
 *
 * Addressed by ATTEMPT, as §12 lists it, because that is what the invigilator is
 * looking at — a row on the live board — and resolving the candidate from the
 * attempt means the request cannot name an account the caller has no business
 * with. The RPC still checks the org and the roles itself.
 */
export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  // Read as the invigilator: `attempts_select_staff` limits this to their own
  // org, so an attempt they cannot watch is simply not found.
  const { data: attempt } = await session.supabase
    .from('attempts')
    .select('user_id')
    .eq('id', id)
    .maybeSingle();

  if (!attempt) {
    return NextResponse.json({ error: 'Attempt not found' }, { status: 404 });
  }

  const payload = typeof body === 'object' && body !== null ? body : {};
  const outcome = await unlockLogin(session.supabase, { ...payload, userId: attempt.user_id });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
