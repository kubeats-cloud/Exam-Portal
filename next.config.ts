import type { NextConfig } from 'next';

/**
 * The Supabase project's origin, for the CSP.
 *
 * Read from the environment rather than hardcoded, because it differs between
 * the local stack (`http://127.0.0.1:54321`) and a deployed project
 * (`https://<ref>.supabase.co`) — and a header that is right in development and
 * wrong in production is worse than no header, because nobody notices until an
 * exam is running.
 */
function supabaseOrigin(): string | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

const SUPABASE_ORIGIN = supabaseOrigin();

/**
 * `img-src` has to include the Storage origin (Pass 7).
 *
 * A question's figure is served as a 302 to a short-lived SIGNED URL on the
 * Supabase Storage origin — which is what BUILD-SPEC §4 asks for, and what keeps
 * the exam server off the hot path for image bytes. `img-src 'self'` alone
 * silently blocks those loads: the `<img>` element still renders, so the failure
 * looks like a broken picture rather than a policy violation, and the E2E spec
 * that caught it had to assert `naturalWidth > 0` to see it at all.
 *
 * The widening is narrow and worth stating: the bucket is PRIVATE, so the only
 * objects that origin will serve are the ones this application has just signed a
 * URL for. It is not a licence to load third-party images; it is the same origin
 * `connect-src` already trusts, for the same reason.
 *
 * The alternative — proxying every figure through this server so `img-src` can
 * stay `'self'` — was rejected: it puts image bytes on the exam-day request path
 * for every candidate, every question and every reload, to buy a header that is
 * already as tight as the architecture allows.
 */
const imageSources = ["'self'", 'data:', 'blob:', 'https://*.supabase.co'];
const connectSources = ["'self'", 'https://*.supabase.co', 'wss://*.supabase.co'];

if (SUPABASE_ORIGIN && !SUPABASE_ORIGIN.endsWith('.supabase.co')) {
  // A local or self-hosted stack. Also allow its websocket scheme for realtime.
  imageSources.push(SUPABASE_ORIGIN);
  connectSources.push(SUPABASE_ORIGIN);
  connectSources.push(SUPABASE_ORIGIN.replace(/^http/, 'ws'));
}

const securityHeaders = [
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  {
    key: 'Strict-Transport-Security',
    value: 'max-age=63072000; includeSubDomains; preload',
  },
  {
    key: 'Content-Security-Policy',
    // Pass 0 baseline. Tightened (nonces, no unsafe-inline) when the runner UI lands in Pass 3.
    value: [
      "default-src 'self'",
      "script-src 'self' 'unsafe-inline'",
      "style-src 'self' 'unsafe-inline'",
      `img-src ${imageSources.join(' ')}`,
      "font-src 'self'",
      `connect-src ${connectSources.join(' ')}`,
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; '),
  },
];

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  typedRoutes: false,
  // Node host, not Workers (docs/BUILD-SPEC.md, Assumptions). `standalone`
  // produces the self-contained server that docker/Dockerfile.app ships.
  output: 'standalone',
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
};

export default nextConfig;
