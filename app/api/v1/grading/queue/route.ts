import { NextResponse } from 'next/server';
import { GradingQueueQuery } from '@/lib/contracts';
import { parseQuery } from '@/lib/services/http';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { listGradingQueue } from '@/lib/services/grading';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/grading/queue — the manual marking queue (§12).
 *
 * Reach is RLS: `grading_tasks_select` is `app.can_grade_schedule()`, which
 * admits the grader role and the staff who own the exam, scoped to their org.
 * The handler adds no filter of its own.
 *
 * Nothing in a row identifies a candidate, and that is not a projection chosen
 * here — `grading_tasks` has no `user_id` column, and `attempts` (which does) is
 * unreadable to a grader because `app.is_delivery_staff()` excludes the role.
 * Blind marking is the shape of the schema.
 */
export async function GET(request: Request) {
  const parsed = parseQuery(request, GradingQueueQuery);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await listGradingQueue(session.supabase, {
    scheduleId: parsed.data.scheduleId,
    status: parsed.data.status,
    mine: parsed.data.mine === 'true',
    limit: parsed.data.limit,
    graderId: session.profile.id,
  });

  if ('error' in outcome) return failed(outcome);

  return NextResponse.json({ rows: outcome.rows }, { headers: { 'cache-control': 'no-store' } });
}
