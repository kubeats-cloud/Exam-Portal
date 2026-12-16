import { NextResponse } from 'next/server';
import { RecordMarkInput } from '@/lib/contracts';
import { parseJson } from '@/lib/services/http';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { loadGradingItem, recordMark } from '@/lib/services/grading';
import { enqueueGrading } from '@/lib/queue';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/grading/items/:attemptItemId — one item, as a marker sees it.
 *
 * Everything confidential is decided in `get_grading_item()`: the rubric, the
 * candidate's answer, the marker's own previous mark, the EXISTENCE of a peer's
 * mark but not its value, and a name only if the exam switched blind marking off.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ attemptItemId: string }> },
) {
  const { attemptItemId } = await context.params;

  const id = checkUuid(attemptItemId, 'attemptItemId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await loadGradingItem(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.item, { headers: { 'cache-control': 'no-store' } });
}

/**
 * PUT /api/v1/grading/items/:attemptItemId — record a mark.
 *
 * The handler validates the body and delegates. What the mark is WORTH is
 * `lib/engine`'s (`scoreFromRubric`); what a set of marks MEANS is also
 * `lib/engine`'s (`reconcileMarks`); who may record one is
 * `app.can_record_mark()`'s, and who may settle a disagreement is
 * `app.can_reconcile_mark()`'s. This file decides none of it.
 *
 * When a mark completes an attempt's marking, the result is recomputed — by the
 * same `gradeAttemptById()` the submit path ran, now with the human marks
 * supplied alongside the responses and keys. The recompute needs answer keys, so
 * it runs in the WORKER rather than in this request; `attempts_ready_for_result()`
 * is the sweeper that catches it if the queue is down.
 */
export async function PUT(
  request: Request,
  context: { params: Promise<{ attemptItemId: string }> },
) {
  const { attemptItemId } = await context.params;

  const id = checkUuid(attemptItemId, 'attemptItemId');
  if (isResponse(id)) return id;

  const parsed = await parseJson(request, RecordMarkInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await recordMark(session.supabase, {
    attemptItemId: id,
    graderId: session.profile.id,
    input: parsed.data,
    onAttemptComplete: async (attemptId) => {
      /**
       * Enqueued, not awaited-on-success: a grader's "save" must not fail
       * because Redis is down, and the sweeper reads
       * `attempts_ready_for_result()` from the database either way. Fail-soft,
       * as every queue call in this system is.
       */
      const queued = await enqueueGrading(attemptId);
      if (!queued.enqueued) {
        console.warn('[grading] result recompute not queued; the sweeper will', queued.reason);
      }
    },
  });

  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result);
}
