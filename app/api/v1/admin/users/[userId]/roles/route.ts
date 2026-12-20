import { NextResponse } from 'next/server';
import { GrantUserRoleInput } from '@/lib/contracts';
import { parseJson } from '@/lib/services/http';
import { changeUserRole } from '@/lib/services/sso';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/admin/users/:userId/roles (Pass 11).
 *
 * The EXPLICIT administrator path for role elevation - the other half of the
 * brief's "an explicit admin action or a verified IdP group claim", and the only
 * path by which `super_admin` or a global role can ever be granted. A claim
 * cannot reach either, at any layer.
 *
 * `revoke: true` removes instead, because taking authority away must be as
 * ordinary and as auditable as giving it. Both record the REASON, which is the
 * question an audit of an exam board actually asks: who made this person an
 * examiner, and why.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;

  const id = checkUuid(userId, 'userId');
  if (isResponse(id)) return id;

  const parsed = await parseJson(request, GrantUserRoleInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await changeUserRole(session.supabase, {
    userId: id,
    roleKey: parsed.data.roleKey,
    scopeType: parsed.data.scopeType,
    scopeId: parsed.data.scopeId,
    reason: parsed.data.reason,
    revoke: parsed.data.revoke,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
