import { NextResponse } from 'next/server';
import { addFixedQuestions, createSectionRule } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/sections/:sectionId/rules
 *
 * Adds a fixed question reference, a draw-from-pool rule, or — when the body
 * carries `questionVersionIds` — several fixed questions at once.
 */
export async function POST(request: Request, context: { params: Promise<{ sectionId: string }> }) {
  const { sectionId } = await context.params;

  const id = checkUuid(sectionId, 'sectionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const isBulk =
    typeof body === 'object' && body !== null && 'questionVersionIds' in body;

  const outcome = isBulk
    ? await addFixedQuestions(session.supabase, id, body)
    : await createSectionRule(session.supabase, id, body);

  if ('error' in outcome) return failed(outcome);
  return NextResponse.json(outcome, { status: 201 });
}
