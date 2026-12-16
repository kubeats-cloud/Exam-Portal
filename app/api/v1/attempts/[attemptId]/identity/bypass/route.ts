import { NextResponse } from 'next/server';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';
import { bypassIdentityCheck } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/identity/bypass — §15.1's "or is bypassed by
 * policy", at the level where policy actually meets a person.
 *
 * The per-exam switch is the blunt instrument. This is the one an invigilator
 * reaches for at 09:05 when a webcam will not open, or when somebody declined
 * and is now sitting in the lab exactly as the alternative told them to. It
 * requires a reason and is recorded in `invigilator_actions`, `audit_log` and
 * the integrity timeline — a waiver nobody can account for afterwards would be
 * worse than no waiver at all.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await bypassIdentityCheck(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
