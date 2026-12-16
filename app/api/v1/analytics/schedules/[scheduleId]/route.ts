import { NextResponse } from 'next/server';
import { readScheduleAnalytics } from '@/lib/services/analytics';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/analytics/schedules/:scheduleId — score distribution and item
 * difficulty (§11, §12).
 *
 * Reads the CACHE. If nothing is cached it asks the worker for a computation and
 * answers 202 with `status: "pending"` — it never computes inline. A
 * 600-candidate, 200-question paper is 120,000 grade rows, and an examiner
 * holding down F5 must not be able to put that on a request thread.
 *
 * Item difficulty is paginated (`limit`, `offset`); the cached payload holds the
 * whole report and this slices it.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ scheduleId: string }> },
) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const query = Object.fromEntries(new URL(request.url).searchParams.entries());
  const outcome = await readScheduleAnalytics(session.supabase, id, query);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.response, {
    status: outcome.response.status === 'ready' ? 200 : 202,
    headers: { 'cache-control': 'no-store' },
  });
}
