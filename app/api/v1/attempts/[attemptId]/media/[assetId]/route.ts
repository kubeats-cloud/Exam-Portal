import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { badRequest, unauthorized } from '@/lib/services/http';
import { signAttemptMedia } from '@/lib/services/media';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/media/:assetId — a figure on a candidate's
 * own paper (Pass 7).
 *
 * ## What the candidate's browser holds
 *
 * An asset id and an attempt id, and nothing else. The question payload the
 * runner receives carries `{ assetId, alt }` — no storage key, no bank, no
 * question id, no hash — and this endpoint turns that into a 302 to a signed URL
 * valid for ten minutes. Every request is authorised afresh by
 * `public.attempt_media_asset()`, which checks that the attempt is theirs, that
 * it has started, and that the asset is genuinely referenced by a question
 * version on this attempt's items.
 *
 * The signed URL's path is `<orgId>/<sha256>`. It therefore discloses nothing
 * about which bank the figure came from, which question uses it, or anything
 * key-shaped — an exam figure's URL is as uninformative as the picture itself.
 *
 * ## Why a redirect rather than the bytes
 *
 * The runner then uses an ordinary `<img src>` and the browser caches the signed
 * URL for its lifetime; the exam server never streams image bytes on the hot
 * path. A long sitting re-authorises on each fresh fetch, which is the right
 * side of the trade: an attempt that is paused, suspended or finalised stops
 * being a valid context the moment the next request is made.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ attemptId: string; assetId: string }> },
) {
  const { attemptId, assetId } = await context.params;

  const attempt = Uuid.safeParse(attemptId);
  if (!attempt.success) return badRequest('attemptId must be a UUID');

  const asset = Uuid.safeParse(assetId);
  if (!asset.success) return badRequest('assetId must be a UUID');

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const outcome = await signAttemptMedia(supabase, attempt.data, asset.data);

  if ('error' in outcome) {
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  }

  return NextResponse.redirect(outcome.url, {
    status: 302,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
