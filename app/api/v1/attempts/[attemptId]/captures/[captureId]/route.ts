import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { signCapture } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/captures/:captureId — the bytes of one
 * capture, as a 302 to a short-lived signed URL.
 *
 * ## Why a redirect rather than the bytes
 *
 * The panel then uses an ordinary `<img src>` and the browser caches the signed
 * URL for its lifetime, so the exam server never streams image bytes. The trade
 * runs the right way for a privacy control too: five minutes is short enough
 * that a forwarded URL is useless by the time it arrives, and every fresh fetch
 * re-authorises against `app.can_view_captures()` — so an invigilator who loses
 * the role stops being able to look on their next request rather than at the end
 * of a session.
 *
 * The `attemptId` in the path is for readability and routing; the AUTHORITY is
 * `capture_storage_key()`, which resolves the capture's own attempt and checks
 * the caller against that. A mismatched pair simply fails.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ attemptId: string; captureId: string }> },
) {
  const { attemptId, captureId } = await context.params;

  const attempt = checkUuid(attemptId, 'attemptId');
  if (isResponse(attempt)) return attempt;

  const capture = checkUuid(captureId, 'captureId');
  if (isResponse(capture)) return capture;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await signCapture(session.supabase, capture);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.redirect(outcome.url, {
    status: 302,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
