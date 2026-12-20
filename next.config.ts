import type { NextConfig } from 'next';
import { STATIC_SECURITY_HEADERS } from './lib/security/headers';

/**
 * Security headers, minus the CSP.
 *
 * The Content-Security-Policy is emitted by `proxy.ts` instead, because it
 * carries a per-request nonce — see `lib/security/headers.ts`. It must NOT also
 * be sent from here: a browser intersects two `Content-Security-Policy`
 * headers, so a static fallback beside a nonce policy would mean no script runs
 * at all.
 *
 * Everything below is request-independent and is therefore sent for every path,
 * including the static assets the proxy's matcher deliberately skips.
 */
const securityHeaders = [...STATIC_SECURITY_HEADERS];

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
