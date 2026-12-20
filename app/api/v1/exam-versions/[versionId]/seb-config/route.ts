import { NextResponse } from 'next/server';
import { sebConfigStatus, setExamSebConfig } from '@/lib/services/seb';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET/PUT /api/v1/exam-versions/:versionId/seb-config (Pass 11).
 *
 * The one endpoint in this application that accepts a SECRET. The response never
 * returns one: `SebConfigStatusView` carries `hasConfigKey`, never `configKey`,
 * and there is deliberately no endpoint that reads a key back. A staff member who
 * has lost the Config Key copies it out of the SEB Config Tool again.
 *
 * Authorisation is the RPC's — `set_exam_seb_config()` checks the authoring role
 * and the org and writes the audit row in the same transaction — so a form
 * rendered to the wrong person still changes nothing.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ versionId: string }> },
) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await sebConfigStatus(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.status, { headers: { 'cache-control': 'no-store' } });
}

export async function PUT(
  request: Request,
  context: { params: Promise<{ versionId: string }> },
) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await setExamSebConfig(session.supabase, {
    examVersionId: id,
    input: body,
    request,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.status, { headers: { 'cache-control': 'no-store' } });
}
