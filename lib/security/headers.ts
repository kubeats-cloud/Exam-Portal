/**
 * The HTTP security headers, in one place (security-hardening pass).
 *
 * ## Why the CSP is built here and emitted from `proxy.ts`
 *
 * Until this pass the policy lived in `next.config.ts` and read
 * `script-src 'self' 'unsafe-inline'` — with a comment promising it would be
 * tightened "when the runner UI lands in Pass 3". It never was. `'unsafe-inline'`
 * in `script-src` defeats the entire point of a CSP: any injected `<script>`
 * runs, which is precisely what the policy exists to stop.
 *
 * A static header cannot carry a nonce, and Next.js needs one: the App Router
 * emits inline bootstrap scripts of its own. So the policy is BUILT here, given
 * a fresh nonce per request by the proxy, and set on both the request (which is
 * how Next learns the nonce and stamps its own scripts with it) and the
 * response.
 *
 * `next.config.ts` therefore emits every header EXCEPT the CSP. Two
 * `Content-Security-Policy` headers are intersected by the browser, so a static
 * fallback alongside a nonce policy would mean nothing executes at all.
 *
 * ## `'strict-dynamic'`
 *
 * With it, a browser ignores host allow-lists and `'unsafe-inline'` for scripts
 * and trusts only what a nonced script loads. That is exactly Next.js's shape:
 * one nonced bootstrap pulls every chunk. It also makes the policy immune to the
 * classic "but `'self'` already allows it" bypass through an open redirect or an
 * uploaded file on the same origin.
 *
 * ## What is deliberately NOT tightened
 *
 * `style-src` keeps `'unsafe-inline'`. React sets inline styles for every
 * `style={{…}}` prop and this codebase uses hundreds of them; removing it would
 * break the interface, and CSS injection without script execution is a far
 * smaller problem than the one this header is here to solve. Stated rather than
 * silently left, because an auditor will look for it.
 *
 * ## The one development-only relaxation
 *
 * React's DEVELOPMENT build calls `eval()` — it reconstructs stack frames
 * across the server/client boundary with it — and Next's dev server opens an
 * HMR WebSocket. Under this policy both are refused, so `npm run dev` served a
 * page whose client bundle never hydrated: no handler anywhere fired, the login
 * form fell back to a native GET and every console in the portal was inert. The
 * E2E suite never saw it because it runs against `start:standalone`, i.e. the
 * production build, where React needs no `eval` at all.
 *
 * So `buildCsp(nonce, url, { dev: true })` adds `'unsafe-eval'` and the HMR
 * socket, and NOTHING else — and `dev` defaults to FALSE, so a caller has to
 * ask for it on purpose. `proxy.ts` asks only when `NODE_ENV !== 'production'`,
 * which is never true of a built image. A guard asserts the production policy
 * has no `'unsafe-eval'` in it, so this cannot drift into a deployment: see
 * `tests/unit/security-guards.test.ts`.
 */

/** Script nonce length in bytes before base64. 16 bytes = 128 bits. */
export const NONCE_BYTES = 16;

/**
 * Origins the browser may reach.
 *
 * `img-src` has to include the Storage origin: a question's figure is a 302 to
 * a short-lived SIGNED URL there (BUILD-SPEC §4), which keeps the exam server
 * off the hot path for image bytes. The bucket is PRIVATE, so the only objects
 * that origin serves are ones this application has just signed a URL for.
 */
export function cspSources(supabaseUrl: string | undefined): {
  img: string[];
  connect: string[];
} {
  const img = ["'self'", 'data:', 'blob:', 'https://*.supabase.co'];
  const connect = ["'self'", 'https://*.supabase.co', 'wss://*.supabase.co'];

  let origin: string | null = null;
  try {
    origin = supabaseUrl ? new URL(supabaseUrl).origin : null;
  } catch {
    origin = null;
  }

  // A local or self-hosted stack, which is not under *.supabase.co.
  if (origin && !origin.endsWith('.supabase.co')) {
    img.push(origin);
    connect.push(origin);
    connect.push(origin.replace(/^http/, 'ws'));
  }

  return { img, connect };
}

/**
 * The Content-Security-Policy for one request.
 *
 * `nonce` is required: a policy without one would have to fall back to
 * `'unsafe-inline'`, which is the finding this function exists to close.
 */
export function buildCsp(
  nonce: string,
  supabaseUrl: string | undefined,
  options?: { dev?: boolean },
): string {
  const { img, connect } = cspSources(supabaseUrl);

  /*
    Development only, and asked for explicitly — see the header note. React's
    dev build needs `eval`, and the dev server needs its HMR socket; a built
    image needs neither, and `proxy.ts` passes `dev` only when `NODE_ENV` is
    not `production`.
  */
  const dev = options?.dev === true;
  const scriptExtra = dev ? " 'unsafe-eval'" : '';
  const connectSources = dev ? [...connect, 'ws://localhost:*', 'ws://127.0.0.1:*'] : connect;

  /*
    `upgrade-insecure-requests` rewrites every http:// subresource to https://.

    On an all-TLS deployment that is free defence. On a stack whose Supabase
    origin is plain http — the local one, and any self-hosted install that
    terminates TLS elsewhere — it silently breaks every question figure: the
    browser upgrades the signed Storage URL to a port that is not listening, the
    <img> still renders an element, and the failure looks like a broken picture
    rather than a policy decision.

    So it is emitted only when nothing this policy allows is plain http. That is
    exactly the condition under which the directive has anything to do, and the
    E2E suite is what found it: the Pass 7 spec asserts `naturalWidth > 0`
    precisely so a blocked image cannot pass as a rendered one.
  */
  const anyPlainHttp = [...img, ...connectSources].some((source) =>
    source.startsWith('http://'),
  );

  return [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${scriptExtra}`,
    // See the header note: React inline styles, and CSS injection is not the
    // threat this policy is for.
    "style-src 'self' 'unsafe-inline'",
    `img-src ${img.join(' ')}`,
    "font-src 'self'",
    `connect-src ${connectSources.join(' ')}`,
    "media-src 'self' blob:",
    // No plugins, ever. <object>/<embed> are a script-execution path of their own.
    "object-src 'none'",
    "frame-ancestors 'none'",
    "frame-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    // A worker inheriting a laxer policy is a known CSP bypass.
    "worker-src 'self' blob:",
    ...(anyPlainHttp ? [] : ['upgrade-insecure-requests']),
  ].join('; ');
}

/**
 * Headers that do not vary per request.
 *
 * Emitted by `next.config.ts` for every path, including the static assets the
 * proxy's matcher skips.
 *
 * `Permissions-Policy` allows `camera` on this origin ONLY because the portal
 * genuinely uses it — the identity check, the photo answer and the phone
 * capture hand-off (Passes 8 and 9). Microphone, geolocation, payment and USB
 * are denied outright: nothing in an examination needs them, and an unused
 * capability left enabled is a capability an injected script can ask for.
 */
export const STATIC_SECURITY_HEADERS: ReadonlyArray<{ key: string; value: string }> = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  // Belt and braces with `frame-ancestors 'none'`, for anything that still
  // honours the older header.
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=63072000; includeSubDomains; preload' },
  {
    key: 'Permissions-Policy',
    value: [
      'camera=(self)',
      'microphone=()',
      'geolocation=()',
      'payment=()',
      'usb=()',
      'magnetometer=()',
      'gyroscope=()',
      'accelerometer=()',
      'browsing-topics=()',
    ].join(', '),
  },
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Cross-Origin-Resource-Policy', value: 'same-origin' },
  { key: 'X-Permitted-Cross-Domain-Policies', value: 'none' },
];
