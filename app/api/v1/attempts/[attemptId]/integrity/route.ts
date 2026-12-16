import { NextResponse } from 'next/server';
import { reportIntegrityEvent } from '@/lib/services/integrity';
import { clientIp } from '@/lib/services/http';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/integrity — report one signal.
 *
 * The candidate's browser says WHAT it saw. The server decides what it means:
 * the count comes from `count(*)` over `integrity_events`, the warn/suspend
 * decision from lib/engine, and the suspension itself is applied with the
 * service-role client so it cannot be performed with a candidate's credentials.
 *
 * There is deliberately no field in the body through which a client could send a
 * count, a warning number or a verdict.
 */
export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await reportIntegrityEvent(session.supabase, {
    attemptId: id,
    input: body,
    ip: clientIp(request),
    userAgent: request.headers.get('user-agent'),
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
