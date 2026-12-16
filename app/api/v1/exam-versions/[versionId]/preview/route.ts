import { NextResponse } from 'next/server';
import { z } from 'zod';
import { previewPaper } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { parseQuery } from '@/lib/services/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const PreviewQuery = z.object({
  seed: z.string().trim().min(1).max(64).default('preview'),
});

/**
 * GET /api/v1/exam-versions/:versionId/preview?seed=…
 *
 * Shows the exact paper a given seed produces — the same pure composition the
 * Pass 3 pre-create worker will run. Answer keys are structurally absent from
 * the result (lib/engine/exam/types.ts has no field for one).
 */
export async function GET(request: Request, context: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const query = parseQuery(request, PreviewQuery);
  if (!query.ok) return query.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await previewPaper(session.supabase, id, query.data.seed);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome);
}
