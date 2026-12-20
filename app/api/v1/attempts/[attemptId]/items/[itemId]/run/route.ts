import { NextResponse } from 'next/server';
import { runVisibleTests } from '@/lib/services/coding';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/items/:itemId/run (Pass 12, BUILD-SPEC §14).
 *
 * Runs the candidate's code against the VISIBLE tests. The hidden tests are not
 * read on this path at all - it reads the payload through
 * `get_attempt_questions()`, the same function the runner renders from, so the
 * tests that run are exactly the tests the candidate was shown.
 *
 * ## What the candidate cannot reach
 *
 * Judge0. The execution service has no published port, lives on its own network,
 * and its URL exists only in this process's environment. The browser asks THIS
 * endpoint; the server does the running, attaches the limits, records what
 * happened, and returns per-test verdicts.
 *
 * ## Refusals a candidate can act on
 *
 *   429  the rate limit, with how long until a run comes back
 *   423  the attempt is submitted, paused, superseded, or its section has closed
 *   503  this deployment has no execution service, or cannot run that language
 *   502  the service was reached and failed
 *
 * In every one of them the candidate's code is already saved: running is not
 * saving, and the save path is Pass 3's and untouched.
 */
export async function POST(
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

  const outcome = await runVisibleTests(session.supabase, {
    attemptId: attempt,
    attemptItemId: item,
    input: body,
  });

  if ('error' in outcome) {
    const response = failed(outcome);
    // A 429 says when, not just no.
    if (outcome.status === 429) {
      const retry = (outcome.details as { retryAfterSec?: number } | undefined)?.retryAfterSec;
      if (typeof retry === 'number') response.headers.set('retry-after', String(retry));
    }
    return response;
  }

  return NextResponse.json(outcome.run, { headers: { 'cache-control': 'no-store' } });
}
