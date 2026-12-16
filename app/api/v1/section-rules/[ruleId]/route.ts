import { NextResponse } from 'next/server';
import { deleteSectionRule } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** DELETE /api/v1/section-rules/:ruleId — remove a question or draw rule. */
export async function DELETE(_request: Request, context: { params: Promise<{ ruleId: string }> }) {
  const { ruleId } = await context.params;

  const id = checkUuid(ruleId, 'ruleId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await deleteSectionRule(session.supabase, id);
  if ('error' in outcome) return failed(outcome);
  return NextResponse.json(outcome);
}
