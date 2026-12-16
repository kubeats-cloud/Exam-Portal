import { NextResponse } from 'next/server';
import { publishExamVersion } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/exam-versions/:versionId/publish
 *
 * Validates with lib/engine, then freezes the version through
 * public.publish_exam_version(), which re-checks and audits in one transaction.
 */
export async function POST(_request: Request, context: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await publishExamVersion(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 200 });
}
