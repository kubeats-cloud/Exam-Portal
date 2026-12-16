import { NextResponse } from 'next/server';
import { CaptureToken } from '@/lib/contracts';
import { resolveCaptureToken } from '@/lib/services/artifacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/capture/:token — what the phone's capture page may know.
 *
 * ## Unauthenticated, and not anonymous
 *
 * The phone has no session and will not get one: a candidate signing in on a
 * second device is exactly what Pass 5's single-active-session rule forbids, and
 * asking them to is how a hand-off becomes a lockout. So the request carries a
 * BEARER CAPABILITY instead, which the server verifies against a stored digest
 * and then acts on with the service role.
 *
 * `anon` is granted nothing by this — not here and not in the database. The
 * distinction matters: a capability authorises one action on one object, a
 * session authorises a principal. Conflating them is how an unauthenticated page
 * becomes an unauthenticated API.
 *
 * ## What a leaked token reveals
 *
 * A question number, a question type and a count of photographs. No name, no
 * exam title, no attempt id, no other item on the paper.
 */
export async function GET(_request: Request, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;

  const parsed = CaptureToken.safeParse(token);
  if (!parsed.success) {
    return NextResponse.json({ error: 'This capture link is not valid' }, { status: 404 });
  }

  const outcome = await resolveCaptureToken(parsed.data);
  if ('error' in outcome) {
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  }

  return NextResponse.json(outcome.resolved.view, {
    headers: { 'cache-control': 'no-store' },
  });
}
