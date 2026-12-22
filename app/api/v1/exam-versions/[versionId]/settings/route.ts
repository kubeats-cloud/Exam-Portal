import { NextResponse } from 'next/server';
import { updateVersionSettings } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * PUT /api/v1/exam-versions/:versionId/settings — replace a DRAFT's settings.
 *
 * PUT because it is the whole block: `ExamSettingsInput` fills what is missing
 * with defaults, so a partial body would reset the rest. RLS decides who may
 * edit, and the freeze trigger refuses a published version.
 */
export async function PUT(request: Request, context: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await updateVersionSettings(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome);
}
