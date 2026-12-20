import { NextResponse } from 'next/server';
import { SetSsoRoleMappingInput } from '@/lib/contracts';
import { parseJson } from '@/lib/services/http';
import { setSsoRoleMapping } from '@/lib/services/sso';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET/PUT /api/v1/admin/sso/role-mappings (Pass 11).
 *
 * The configurable half of "role elevation is an explicit admin action or a
 * verified IdP group claim": which group claim grants which role, per org and per
 * provider.
 *
 * The schema refuses `super_admin` and the `global` scope, the engine refuses them
 * again when a login tries to use one, and the table refuses `super_admin` by
 * CHECK constraint. Three layers for one rule, because the failure mode is that
 * whoever can edit a directory group owns the deployment.
 *
 * Authorisation is `set_sso_role_mapping()`'s own `app.is_org_admin()` check,
 * which also writes the audit row in the same transaction.
 */
export async function GET(request: Request) {
  const session = await withSession();
  if (isResponse(session)) return session;

  const url = new URL(request.url);
  const provider = url.searchParams.get('provider');

  // Read as the CALLER: `sso_role_mappings_select_staff` is what limits this to
  // the staff of the org that owns the rules.
  let query = session.supabase
    .from('sso_role_mappings')
    .select('id, provider, claim, claim_value, role_key, scope_type, scope_id, created_at')
    .order('claim')
    .order('claim_value');

  if (provider) query = query.eq('provider', provider);

  const { data, error } = await query;
  if (error) return failed({ error: error.message, status: 400 });

  return NextResponse.json(
    {
      mappings: (data ?? []).map((row) => ({
        id: row.id,
        provider: row.provider,
        claim: row.claim,
        claimValue: row.claim_value,
        roleKey: row.role_key,
        scopeType: row.scope_type,
        scopeId: row.scope_id,
        createdAt: row.created_at,
      })),
    },
    { headers: { 'cache-control': 'no-store' } },
  );
}

export async function PUT(request: Request) {
  const parsed = await parseJson(request, SetSsoRoleMappingInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await setSsoRoleMapping(session.supabase, parsed.data);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
