import { NextResponse } from 'next/server';
import { HeartbeatInput } from '@/lib/contracts';
import { heartbeat } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { parseJson } from '@/lib/services/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/heartbeat — clock re-sync (§6 step 3).
 *
 * The client uses `serverNow` to re-anchor its countdown, so the device clock
 * never influences exam time. From Pass 5 it is also how invigilator changes
 * reach the candidate — a moved deadline, a pause, a superseded session — and
 * how presence reaches the invigilator's board.
 */
export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  // Validated even though the body is near-empty: every input goes through Zod.
  const parsed = await parseJson(request, HeartbeatInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await heartbeat(session.supabase, id, parsed.data.sessionId ?? null);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
