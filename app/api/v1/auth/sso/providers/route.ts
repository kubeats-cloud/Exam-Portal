import { NextResponse } from 'next/server';
import { providerViews } from '@/lib/services/sso';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/auth/sso/providers (Pass 11).
 *
 * What the login page needs in order to offer an institutional button: a slug and
 * a label. Deliberately UNAUTHENTICATED - a person who has not signed in yet is
 * exactly who needs this - and deliberately tiny: a provider's issuer, client id
 * and endpoints are configuration, and its secret is never in this process's
 * output at all.
 *
 * An empty list is the normal answer on a deployment with no identity provider
 * configured, and the login page renders nothing extra for it.
 */
export async function GET() {
  return NextResponse.json(
    { providers: providerViews() },
    { headers: { 'cache-control': 'no-store' } },
  );
}
