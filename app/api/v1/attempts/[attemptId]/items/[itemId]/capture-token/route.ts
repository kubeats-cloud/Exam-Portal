import { NextResponse } from 'next/server';
import { IssueCaptureTokenInput } from '@/lib/contracts';
import { parseJson, publicOrigin } from '@/lib/services/http';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { issueCaptureToken } from '@/lib/services/artifacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST …/capture-token — mint the QR for §15.2's phone hand-off.
 *
 * Returns a URL and the bare token, for the runner to render as a QR code and as
 * a short code beside it. The token's plaintext exists only in this response; the
 * database holds its sha256.
 *
 * The base URL comes from `publicOrigin()` in lib/services/http: APP_BASE_URL
 * first, the request URL last. See that function for why the order is what it is.
 */

export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string; itemId: string }> },
) {
  const { itemId } = await context.params;

  const id = checkUuid(itemId, 'itemId');
  if (isResponse(id)) return id;

  const parsed = await parseJson(request, IssueCaptureTokenInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await issueCaptureToken(session.supabase, {
    attemptItemId: id,
    baseUrl: publicOrigin(request),
  });

  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.view, {
    status: 201,
    // A capture token must never sit in a shared cache.
    headers: { 'cache-control': 'no-store' },
  });
}
