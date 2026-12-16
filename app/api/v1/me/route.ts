import { NextResponse } from 'next/server';
import { getSessionProfile } from '@/lib/auth/session';
import { allowedGroups } from '@/lib/auth/roles';
import { unauthorized } from '@/lib/services/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/v1/me — the session profile, as RLS sees it. */
export async function GET() {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  return NextResponse.json({
    id: profile.id,
    email: profile.email,
    org_id: profile.org_id,
    full_name: profile.full_name,
    status: profile.status,
    roles: profile.roles,
    groups: allowedGroups(profile),
  });
}
