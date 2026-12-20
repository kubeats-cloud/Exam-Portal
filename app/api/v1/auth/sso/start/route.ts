import { NextResponse } from 'next/server';
import { beginSsoLogin } from '@/lib/services/sso';
import { failed } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/auth/sso/start?provider=oidc:university (Pass 11).
 *
 * Mints `state`, `nonce` and a PKCE verifier, stashes them in a signed httpOnly
 * cookie, and redirects the browser to the identity provider.
 *
 * ## Why the cookie is what it is
 *
 *   httpOnly   — no script may read the nonce the ID token will be bound to.
 *   SameSite=Lax — the callback arrives as a top-level GET redirect from the IdP,
 *                which `Lax` permits and `Strict` would silently block. `None`
 *                would offer it to any cross-site POST, which is what `state`
 *                exists to prevent in the first place.
 *   secure     — in production. Off on plain-HTTP local development, otherwise no
 *                login works at all on a developer's machine, and the whole flow
 *                would go untested.
 *   600s       — a login nobody completes in ten minutes is abandoned.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);

  const outcome = beginSsoLogin(request, {
    provider: url.searchParams.get('provider') ?? '',
    ...(url.searchParams.get('redirectTo')
      ? { redirectTo: url.searchParams.get('redirectTo') }
      : {}),
    ...(url.searchParams.get('prompt') ? { prompt: url.searchParams.get('prompt') } : {}),
  });

  if ('error' in outcome) return failed(outcome);

  const response = NextResponse.redirect(outcome.redirect.authorizationUrl);

  response.cookies.set({
    name: outcome.redirect.cookie.name,
    value: outcome.redirect.cookie.value,
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/api/v1/auth/sso',
    maxAge: outcome.redirect.cookie.maxAgeSec,
  });

  // Belt and braces: never let an intermediary cache a redirect carrying state.
  response.headers.set('cache-control', 'no-store');
  return response;
}
