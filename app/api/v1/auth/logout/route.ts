import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { LogoutInput } from '@/lib/contracts';
import { clientIp, parseJson } from '@/lib/services/http';
import { recordAuditEvent } from '@/lib/services/audit';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/v1/auth/logout — audit first (while the session still exists), then sign out. */
export async function POST(request: Request) {
  const parsed = await parseJson(request, LogoutInput);
  if (!parsed.ok) return parsed.response;

  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (user) {
    const audit = await recordAuditEvent(supabase, {
      action: 'auth.logout',
      entity: 'session',
      entityId: user.id,
      ip: clientIp(request),
      userAgent: request.headers.get('user-agent'),
    });
    if ('error' in audit) console.error('[audit] failed to record auth.logout', audit.error);
  }

  await supabase.auth.signOut();
  return NextResponse.json({ ok: true, redirectTo: '/login' });
}
