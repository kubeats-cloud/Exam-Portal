import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';
import { recordConsent } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/identity/consent
 *
 * The candidate's answer to the consent question (docs/BUILD-SPEC.md §15.1).
 *
 * A DECLINE is as valid a response as a consent and is recorded identically —
 * it is the positive record that we asked and captured nothing, which is the
 * thing an empty table could never show. The handler validates and delegates;
 * `record_identity_consent()` owns the authorisation, the audit and (on a
 * withdrawal) the destruction of anything already captured.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await recordConsent(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
