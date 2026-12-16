import { NextResponse } from 'next/server';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';
import { verifyIdentity } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/identity/verify — the invigilator's judgement
 * (§15.1: "shown on the invigilator dashboard for manual verification").
 *
 * `app.can_invigilate_attempt()` is the authority and it excludes `reviewer` —
 * Pass 5's rule that watching a sitting and acting on one are different
 * authorities. A reviewer can see the photographs and cannot decide about them,
 * which is what auditing means.
 *
 * A rejection must carry a note, enforced by Zod and again by a CHECK
 * constraint: refusing somebody their exam is the most consequential thing on
 * this screen, and an intervention nobody wrote a reason for is the one that
 * cannot be explained to an appeal three months later.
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

  const outcome = await verifyIdentity(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
