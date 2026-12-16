import { NextResponse } from 'next/server';
import { EnsureAttemptInput } from '@/lib/contracts';
import { ensureAttempt } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { parseJson } from '@/lib/services/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/me/exams/:scheduleId/attempt
 *
 * Returns the candidate's attempt for a schedule, building it if pre-create
 * never ran for them (a late assignment, a worker that was down, a Redis flush).
 * §6 is explicit: never fail a start because pre-create did not run.
 *
 * Assignment is confirmed AS THE CANDIDATE first — RLS only shows a schedule they
 * are assigned to — before the build runs with elevated rights.
 */
export async function POST(request: Request, context: { params: Promise<{ scheduleId: string }> }) {
  const { scheduleId } = await context.params;

  const id = checkUuid(scheduleId, 'scheduleId');
  if (isResponse(id)) return id;

  const parsed = await parseJson(request, EnsureAttemptInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await ensureAttempt(session.supabase, {
    scheduleId: id,
    userId: session.profile.id,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: outcome.created ? 201 : 200 });
}
