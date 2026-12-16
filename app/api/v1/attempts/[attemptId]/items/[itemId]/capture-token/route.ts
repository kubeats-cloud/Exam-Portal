import { NextResponse } from 'next/server';
import { IssueCaptureTokenInput } from '@/lib/contracts';
import { parseJson } from '@/lib/services/http';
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
 * ## Where the base URL comes from, and why it is a chain
 *
 * `APP_BASE_URL` first, because a deployment knows its own public name and a QR
 * code is scanned without being read. Then the reverse proxy's
 * `x-forwarded-proto` / `x-forwarded-host`, which §14 requires a deployment to
 * put in front of this app. Then the `Host` header. Only then the request URL.
 *
 * The request URL is LAST and not first, which is the correction this route
 * needed: a standalone Node server binds `0.0.0.0`, so `new URL(request.url)`
 * yields `http://0.0.0.0:3100` — a URL no phone on earth can open. (Found by the
 * end-to-end run, where the phone's `goto` failed with ERR_ADDRESS_INVALID.)
 *
 * Trusting a forwarded or Host header here is a smaller risk than it looks: the
 * request comes from the candidate's own authenticated session, so a poisoned
 * host is a candidate phishing themselves. A deployment that cares sets
 * `APP_BASE_URL` and the chain never reaches a header.
 */

/** The public origin this app is reachable at, most trustworthy source first. */
function publicOrigin(request: Request): string {
  const configured = (process.env.APP_BASE_URL ?? '').trim();
  if (configured !== '') return configured.replace(/\/+$/, '');

  const forwardedHost = request.headers.get('x-forwarded-host');
  const host = forwardedHost ?? request.headers.get('host');

  if (host && host.trim() !== '') {
    const proto = request.headers.get('x-forwarded-proto') ?? new URL(request.url).protocol.replace(':', '');
    return `${proto}://${host}`;
  }

  return new URL(request.url).origin;
}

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
