import { NextResponse, type NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { publicEnv } from '@/lib/db/env';
import { buildCsp, NONCE_BYTES } from '@/lib/security/headers';
import { reportDeploymentPosture } from '@/lib/security/deployment';
import { groupForPath } from '@/lib/auth/roles';
import { recordSebDecision, sebGateForRequest } from '@/lib/services/seb';

/**
 * Next.js proxy (the former `middleware` convention, renamed in Next 16).
 *
 * Refreshes the Supabase session cookie on every request and bounces anonymous
 * traffic away from the gated route groups.
 *
 * This is a cheap first pass only. The authoritative role check happens in each
 * app/(group)/layout.tsx via requireGroup(), and the real enforcement is RLS in
 * Postgres (docs/BUILD-SPEC.md §5, two-layer rule).
 *
 * ## Pass 11: the Safe Exam Browser gate
 *
 * The ONE thing here that is authoritative rather than a first pass. SEB
 * verification is enforced here because it has to cover EVERY exam request — the
 * runner page and all twenty-five attempt-scoped endpoints — and a check added to
 * each handler would mean one forgotten handler is one hole. A path-shaped gate
 * has no such failure mode, and `gatedAttemptId()` is unit-tested against both the
 * paths it must cover and the ones it must not (the phone capture hand-off, the
 * portal, the login page, this refusal's own destination).
 *
 * It runs BEFORE the session refresh for gated paths, because a request with no
 * valid key should not reach the database at all.
 */
/**
 * A fresh script nonce, 128 bits from the platform CSPRNG.
 *
 * `crypto.getRandomValues` rather than `Math.random`: a guessable nonce is no
 * nonce at all, and this runs on every request so it must be cheap — it is.
 */
function scriptNonce(): string {
  const bytes = new Uint8Array(NONCE_BYTES);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

/**
 * Stamps the per-request CSP onto a response.
 *
 * EVERY exit from the proxy goes through this — the SEB refusals and the two
 * redirects as well as the ordinary pass-through. A redirect with no policy is
 * a small hole, but it is the kind that is found by an attacker rather than by
 * a reviewer.
 */
function withCsp<T extends NextResponse>(response: T, csp: string, nonce: string): T {
  response.headers.set('content-security-policy', csp);
  response.headers.set('x-nonce', nonce);
  return response;
}

export async function proxy(request: NextRequest) {
  /**
   * The CSP nonce, minted before anything else so every exit path can carry it.
   *
   * It goes on the REQUEST headers as well as the response: that is how Next.js
   * learns the nonce and stamps its own inline bootstrap script with it. Without
   * the request header the policy would be correct and the application would be
   * blank.
   */
  // Security pass, F-09. Says once per process what is weaker than it should
  // be in this environment. A no-op outside production.
  reportDeploymentPosture();

  const nonce = scriptNonce();
  /*
    `dev` is the one relaxation in the policy and it is asked for here, on
    purpose: React's development build calls `eval()` and the dev server needs
    its HMR socket, so without it `npm run dev` serves a page that never
    hydrates. A built image has `NODE_ENV=production` and gets neither.
  */
  const csp = buildCsp(nonce, process.env.NEXT_PUBLIC_SUPABASE_URL, {
    dev: process.env.NODE_ENV !== 'production',
  });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('content-security-policy', csp);

  /**
   * Pass 11. Safe Exam Browser, first.
   *
   * `sebGateForRequest()` answers "not required" for every path that is not an
   * exam request, which is almost all of them, and costs one in-process cache
   * read for the rest.
   */
  const gate = await sebGateForRequest(request);

  if (gate.attemptId !== null && gate.verdict.required && !gate.verdict.accepted) {
    /**
     * Recorded, not awaited into the response path's critical section — but
     * awaited all the same, because Next.js may tear the function down as soon as
     * a response is returned and a dropped audit row for a REFUSED exam request
     * is the one we would most want to have.
     */
    await recordSebDecision({
      attemptId: gate.attemptId,
      verdict: gate.verdict,
      url: request.url,
      userAgent: request.headers.get('user-agent'),
    });

    const pathname = request.nextUrl.pathname;

    if (pathname.startsWith('/api/')) {
      return withCsp(
        NextResponse.json(
          {
            error: gate.verdict.message,
            reason: gate.verdict.reason,
            sebRequired: true,
          },
          // 403: the request will never be accepted as sent, whoever is sending it.
          { status: 403, headers: { 'cache-control': 'no-store' } },
        ),
        csp,
        nonce,
      );
    }

    const url = request.nextUrl.clone();
    url.pathname = '/seb-required';
    url.search = `?attempt=${encodeURIComponent(gate.attemptId)}&reason=${encodeURIComponent(gate.verdict.reason)}`;
    return withCsp(NextResponse.redirect(url), csp, nonce);
  }

  if (gate.attemptId !== null && gate.verdict.required && gate.verdict.accepted) {
    // Coalesced in SQL: one acceptance row per candidate per window, not one per
    // autosave. See `record_seb_decision()`.
    await recordSebDecision({
      attemptId: gate.attemptId,
      verdict: gate.verdict,
      url: request.url,
      userAgent: request.headers.get('user-agent'),
    });
  }

  let response = NextResponse.next({ request: { headers: requestHeaders } });

  const env = publicEnv();
  const supabase = createServerClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          for (const { name, value } of cookiesToSet) {
            request.cookies.set(name, value);
          }
          response = NextResponse.next({ request: { headers: requestHeaders } });
          for (const { name, value, options } of cookiesToSet) {
            response.cookies.set(name, value, options);
          }
        },
      },
    },
  );

  // Must be getUser(), not getSession(): it revalidates the JWT with Auth.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const { pathname, search } = request.nextUrl;
  const group = groupForPath(pathname);

  if (group && !user) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    url.search = `?redirectTo=${encodeURIComponent(pathname + search)}`;
    return withCsp(NextResponse.redirect(url), csp, nonce);
  }

  if (pathname === '/login' && user) {
    const url = request.nextUrl.clone();
    url.pathname = '/';
    url.search = '';
    return withCsp(NextResponse.redirect(url), csp, nonce);
  }

  return withCsp(response, csp, nonce);
}

export const config = {
  matcher: [
    /*
     * Everything except static assets, image optimisation and the development
     * hot-reload socket, so the session cookie is refreshed on normal
     * navigations only.
     *
     * `_next/hmr` is excluded because it is a WebSocket UPGRADE: running it
     * through this function answers it with an ordinary HTTP response, the
     * handshake fails with `ERR_INVALID_HTTP_RESPONSE`, and `npm run dev` loses
     * hot reload. It carries no session and names no exam path, so there was
     * never anything here for the proxy to decide about it.
     */
    '/((?!_next/static|_next/image|_next/hmr|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico)$).*)',
  ],
};
