import { NextResponse } from 'next/server';
import { loadSectionState } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/sections — the mode and the section clocks
 * (Pass 10, docs/BUILD-SPEC.md §14).
 *
 * The runner has this already: `loadAttemptState()` carries it, which is the
 * Pass 3 rule that one call restores everything. This endpoint exists for the
 * cases where that is not enough — the invigilator's board asking about one
 * candidate, and the E2E specs asserting what the SERVER says rather than what
 * the screen shows.
 *
 * Authorisation is the RPC's: `get_attempt_sections()` admits the owner, a
 * member of the delivery staff who may watch the attempt, and the system.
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

  const outcome = await loadSectionState(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.state.view, {
    headers: { 'cache-control': 'no-store' },
  });
}
