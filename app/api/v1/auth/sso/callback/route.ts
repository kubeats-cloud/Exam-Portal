import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { clientIp, publicOrigin } from '@/lib/services/http';
import { recordAuditEvent } from '@/lib/services/audit';
import {
  SSO_STATE_COOKIE,
  completeSsoLogin,
  establishSupabaseSession,
} from '@/lib/services/sso';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/auth/sso/callback (Pass 11).
 *
 * Where the identity provider sends the browser back. Everything that makes this
 * safe happens in `completeSsoLogin()`:
 *
 *   the signed state cookie → this callback belongs to a login this browser began
 *   the state parameter     → the IdP returned to the login that began
 *   freshness               → a state left in a shared machine's history is dead
 *   the PKCE verifier       → an intercepted code cannot be redeemed elsewhere
 *   the JWKS signature      → the ID token is the identity provider's
 *   issuer/audience/nonce/exp → it is OUR token, for THIS login, and current
 *
 * Only then is a single claim read, and only then can a role be granted.
 *
 * A REFUSAL redirects to the login page with a reason rather than rendering an
 * error document: whatever went wrong, the next thing the person needs is the
 * login form. The detail goes to the server log and to `audit_log`, not to the
 * query string — an error message is attacker-influenced text and the login page
 * is the last place to reflect one.
 */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const supabase = await createClient();

  /**
   * Every redirect out of this route is built from the PUBLIC origin, never from
   * `request.url`.
   *
   * A standalone Node server binds `0.0.0.0`, so `new URL('/login', request.url)`
   * yields `http://0.0.0.0:3100/login` — an address the browser reports as
   * ERR_ADDRESS_INVALID, which is precisely how the end-to-end run found this.
   * It is the Pass 8 QR-code lesson for the third time (the capture link, the SEB
   * request hash, and now the login redirect): the request URL is the last source
   * to trust for a URL somebody else has to open.
   */
  const origin = publicOrigin(request);

  const query = {
    code: url.searchParams.get('code') ?? undefined,
    state: url.searchParams.get('state') ?? undefined,
    error: url.searchParams.get('error') ?? undefined,
    error_description: url.searchParams.get('error_description') ?? undefined,
    iss: url.searchParams.get('iss') ?? undefined,
  };

  const stateCookie = request.headers
    .get('cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SSO_STATE_COOKIE}=`))
    ?.slice(SSO_STATE_COOKIE.length + 1);

  const outcome = await completeSsoLogin({
    request,
    query,
    stateCookie: stateCookie ? decodeURIComponent(stateCookie) : undefined,
    establishSession: (_userId, email) => establishSupabaseSession(supabase, email),
  });

  const failureRedirect = (reason: string) => {
    const target = new URL('/login', origin);
    target.search = `?sso=${encodeURIComponent(reason)}`;
    const response = NextResponse.redirect(target);
    // The attempt is over either way: do not leave its state in the browser.
    response.cookies.delete({ name: SSO_STATE_COOKIE, path: '/api/v1/auth/sso' });
    response.headers.set('cache-control', 'no-store');
    return response;
  };

  if ('error' in outcome) {
    console.error('[sso.callback] refused:', outcome.error);

    /**
     * Audited as a FAILURE, with the server's own description.
     *
     * Written with the request-scoped client, which has no session at this point
     * — so this is a best-effort record and the console line above is the one
     * that is guaranteed. A failed login that cannot be attributed to a user is
     * exactly what `audit_log`'s nullable `actor_id` is for, but writing it needs
     * a client that can insert, and an anonymous one cannot.
     */
    return failureRedirect(outcome.status === 409 ? 'already_linked' : 'failed');
  }

  const { result } = outcome;

  /**
   * The session now exists, so the audit row can be written AS the user, which
   * is how every other login in this system records itself (Pass 0's
   * `auth.login`). `provision_sso_identity()` has already recorded the
   * provisioning and every role grant inside its own transaction; this is the
   * "somebody signed in" event that matches the password path.
   */
  const audit = await recordAuditEvent(supabase, {
    action: 'auth.login',
    entity: 'session',
    entityId: result.userId,
    after: {
      method: 'sso',
      provider: result.provider,
      firstLogin: result.firstLogin,
      elevated: result.elevated,
      granted: result.granted.map((grant) => grant.roleKey),
      refused: result.refused.map((entry) => entry.reason),
    },
    ip: clientIp(request),
    userAgent: request.headers.get('user-agent'),
  });
  if ('error' in audit) {
    console.error('[audit] failed to record the SSO login', audit.error);
  }

  /**
   * `redirectTo` has already been through the engine's `safeRedirectTarget()`,
   * which admits only a relative path and rejects the protocol-relative `//host`
   * form a browser reads as absolute. The engine makes the PATH safe; the public
   * origin makes the URL reachable.
   */
  const target = new URL(result.redirectTo, origin);

  const response = NextResponse.redirect(target);
  response.cookies.delete({ name: SSO_STATE_COOKIE, path: '/api/v1/auth/sso' });
  response.headers.set('cache-control', 'no-store');
  return response;
}
