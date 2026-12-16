import { NextResponse } from 'next/server';
import { releaseScheduleResults } from '@/lib/services/results';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/schedules/:scheduleId/release-results — the staff release (§12).
 *
 * The manual override beside the automatic policy. Authorisation is decided
 * inside `release_schedule_results()`, which also writes the audit row in the
 * same transaction as the release — so the trail and the state cannot disagree.
 * This handler validates, delegates and responds, and holds no policy of its own.
 *
 * Safe to call twice: already-released results keep their original timestamp, so
 * a second call releases only what was still held and reports 0 otherwise.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ scheduleId: string }> },
) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  // An empty body is the common case ("release it now"), so tolerate one.
  const raw = await readJson(request).catch(() => ({}));
  const body = isResponse(raw) ? {} : raw;

  const outcome = await releaseScheduleResults(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.outcome, { headers: { 'cache-control': 'no-store' } });
}
