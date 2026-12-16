import { NextResponse } from 'next/server';
import { loadLiveBoard } from '@/lib/services/invigilation';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/schedules/:scheduleId/live — the invigilator's live view (§12).
 *
 * Short-poll rather than a socket. §12 writes "(WS)" and the Pass 5 brief allows
 * either; the trade is argued in lib/services/invigilation. In short: this app
 * is a Next.js route handler on a Node host with no socket server of its own,
 * the underlying data moves on a 30-second heartbeat, and a five-second poll of
 * one indexed query degrades to "slightly stale" rather than "silently
 * disconnected" — which on exam day is the better failure.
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

  const outcome = await loadLiveBoard(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.board, { headers: { 'cache-control': 'no-store' } });
}
