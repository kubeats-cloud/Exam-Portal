import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { loadGradingProgress } from '@/lib/services/grading';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/grading/schedules/:scheduleId — how much marking is outstanding.
 *
 * Read by the results console before it offers a release, so "12 papers are
 * still being marked" is a sentence a staff member sees rather than a silently
 * smaller number of released results.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ scheduleId: string }> },
) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await loadGradingProgress(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.progress, { headers: { 'cache-control': 'no-store' } });
}
