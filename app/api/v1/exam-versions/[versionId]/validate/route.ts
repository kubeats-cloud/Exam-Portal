import { NextResponse } from 'next/server';
import { validateDraft } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/exam-versions/:versionId/validate
 *
 * The publish check without publishing — what the builder shows live. The verdict
 * is lib/engine's; this handler only shapes the response.
 */
export async function GET(_request: Request, context: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await validateDraft(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json({ publishable: true, report: outcome.report });
}
