import { NextResponse } from 'next/server';
import { scheduleResultsSummary } from '@/lib/services/results';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/schedules/:scheduleId/results — the staff overview.
 *
 * How many attempts exist, how many are graded, how many are released, and how
 * the emails went. Scoped by the `results_select_staff` policy to the caller's
 * own org; the email figures come from an aggregate RPC, because the delivery
 * ledger names every candidate and is readable row by row only by the worker.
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

  const outcome = await scheduleResultsSummary(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.summary, { headers: { 'cache-control': 'no-store' } });
}
