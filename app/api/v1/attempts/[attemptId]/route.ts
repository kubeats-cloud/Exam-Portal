import { NextResponse } from 'next/server';
import { loadAttemptState } from '@/lib/services/attempts';
import { ExamSessionId } from '@/lib/contracts';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId
 *
 * The whole of a candidate's attempt: paper, answers, flags, status, deadline and
 * server_now. One call restores everything after a refresh (docs/BUILD-SPEC.md §6).
 * RLS limits it to the candidate's own attempt.
 */
function parseSessionId(raw: string | null): string | null {
  if (!raw) return null;
  const parsed = ExamSessionId.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function GET(request: Request, context: { params: Promise<{ attemptId: string }> }) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  // Pass 5: the runner passes its session id so a reload in a superseded tab is
  // told so immediately rather than finding out on its first save.
  const sessionId = parseSessionId(new URL(request.url).searchParams.get('sessionId'));

  const outcome = await loadAttemptState(session.supabase, id, sessionId);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.state, {
    // Exam state is never cacheable.
    headers: { 'cache-control': 'no-store' },
  });
}
