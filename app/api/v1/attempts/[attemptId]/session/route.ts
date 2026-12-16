import { NextResponse } from 'next/server';
import { claimExamSession } from '@/lib/services/integrity';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/session — claim THE exam session.
 *
 * docs/BUILD-SPEC.md §13: "single active exam session per student". The runner
 * calls this on mount; a second window, device or sign-in claims it and the
 * previous claimant's saves are refused from that moment — in `save_response()`
 * itself, not merely in the browser it belongs to.
 */
export async function POST(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await claimExamSession(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
