import { NextResponse } from 'next/server';
import { finishSection } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/sections/:sectionId/finish (Pass 10).
 *
 * IRREVERSIBLE under sectional navigation: the section locks and its questions
 * can no longer be answered. `FinishSectionInput` therefore requires
 * `confirm: true` rather than defaulting it — an endpoint that performs an
 * irreversible act on an empty body is one stray retry away from doing it by
 * accident, and the runner asks the candidate before sending it.
 *
 * The RPC locks this section AND opens the next one in the same transaction, so
 * a crash between the two cannot leave the candidate with a locked section and
 * nowhere to be.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string; sectionId: string }> },
) {
  const { attemptId, sectionId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const section = checkUuid(sectionId, 'sectionId');
  if (isResponse(section)) return section;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await finishSection(session.supabase, {
    attemptId: id,
    sectionId: section,
    input: body,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
