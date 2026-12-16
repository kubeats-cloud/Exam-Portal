import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { AuditQueryInput } from '@/lib/contracts';
import { listAuditEvents } from '@/lib/services/audit';
import { parseQuery, serverError, unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/audit — the audit trail visible to the caller.
 *
 * No role check is hard-coded here on purpose: RLS decides the rows (own actions,
 * or the whole org for an org admin), and the query string is validated with Zod.
 */
export async function GET(request: Request) {
  const parsed = parseQuery(request, AuditQueryInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const result = await listAuditEvents(supabase, parsed.data);
  if ('error' in result) return serverError(result.error);

  return NextResponse.json({ rows: result.rows });
}
