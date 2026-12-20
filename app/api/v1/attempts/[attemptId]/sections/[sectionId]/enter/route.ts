import { NextResponse } from 'next/server';
import { enterSection } from '@/lib/services/attempts';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/sections/:sectionId/enter (Pass 10).
 *
 * Opening a section is a SERVER act, not a client one: under per-section timing
 * it starts that section's clock, and under sectional navigation it is what the
 * order of sections is enforced against. The handler validates and delegates;
 * `enter_attempt_section()` underneath checks ownership, the attempt's status,
 * the exam session and the navigation rules itself, so a request from a tab that
 * should not be able to make it changes nothing.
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

  const outcome = await enterSection(session.supabase, {
    attemptId: id,
    sectionId: section,
    input: body,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
