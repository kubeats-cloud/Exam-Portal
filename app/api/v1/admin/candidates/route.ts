import { NextResponse } from 'next/server';
import { CreateCandidateInput } from '@/lib/contracts';
import { parseJson } from '@/lib/services/http';
import { createCandidate } from '@/lib/services/candidates';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/admin/candidates — create ONE candidate account
 * (parity backlog §E #1).
 *
 * "Validate, delegate, respond", like every other handler here. There is no
 * role check in this file and that is deliberate: the authority is
 * `candidate_provisioning_scope()`, which the service calls as the signed-in
 * user BEFORE anything is created, so a non-administrator is refused by
 * Postgres rather than by a condition somebody could forget to write. A guard
 * here as well would be a second place for the rule to live and a second place
 * for it to be wrong.
 *
 * ## The response carries a plaintext password
 *
 * Once, and only here. `cache-control: no-store` for that reason — the
 * credential must not sit in a proxy or a browser cache — and nothing persists
 * it, so this response is the only copy that will ever exist.
 */
export async function POST(request: Request) {
  const parsed = await parseJson(request, CreateCandidateInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await createCandidate(session.supabase, parsed.data);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, {
    status: outcome.result.created > 0 ? 201 : 200,
    headers: { 'cache-control': 'no-store' },
  });
}
