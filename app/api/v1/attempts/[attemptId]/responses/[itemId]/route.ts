import { NextResponse } from 'next/server';
import { saveResponse } from '@/lib/services/attempts';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * PUT /api/v1/attempts/:attemptId/responses/:itemId — autosave (§6 step 3).
 *
 * Body: { value, seq, idempotencyKey, clientTs }.
 *
 *   * Only a strictly HIGHER seq is accepted, so a replayed outbox item can
 *     never overwrite a newer answer.
 *   * `idempotencyKey` is unique in the database, so a retry of a write that
 *     actually landed is reported as a duplicate rather than applied twice.
 *   * After finalisation the write is refused with 423 and a clear message, both
 *     here and by a database trigger.
 */
export async function PUT(
  request: Request,
  context: { params: Promise<{ attemptId: string; itemId: string }> },
) {
  const { attemptId, itemId } = await context.params;

  const attempt = checkUuid(attemptId, 'attemptId');
  if (isResponse(attempt)) return attempt;

  const item = checkUuid(itemId, 'itemId');
  if (isResponse(item)) return item;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await saveResponse(session.supabase, {
    attemptId: attempt,
    attemptItemId: item,
    input: body,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
