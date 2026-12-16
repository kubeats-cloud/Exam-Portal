import { NextResponse } from 'next/server';
import { reopenAttempt } from '@/lib/services/invigilation';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/reopen (docs/BUILD-SPEC.md §12).
 *
 * The handler validates and delegates; it decides nothing. The RPC underneath
 * checks `app.can_invigilate_attempt()` itself and writes invigilator_actions,
 * audit_log and an integrity_events row in the same transaction as the change,
 * so a button rendered to the wrong person still changes nothing.
 */
export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await reopenAttempt(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
