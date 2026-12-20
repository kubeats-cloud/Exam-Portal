import { NextResponse } from 'next/server';
import { sebConfigDownload } from '@/lib/services/seb';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/exam-versions/:versionId/seb-config/download (Pass 11).
 *
 * The generated `.seb` file, for distribution to the lab machines. BUILD-SPEC §14
 * puts the push itself in the deployment step; this is the part that belongs in
 * the application — one authoritative copy of the configuration, downloadable by
 * the staff who may read the exam, byte-identical every time so that the Config
 * Key taken from it stays valid.
 *
 * The file contains NO key. SEB derives the Config Key from the configuration, so
 * putting one inside would hand every lab machine the secret it is meant to prove
 * it holds.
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

  const outcome = await sebConfigDownload(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return new NextResponse(outcome.xml, {
    headers: {
      // SEB's own media type: a browser hands the file to the installed client.
      'content-type': 'application/seb',
      'content-disposition': `attachment; filename="${outcome.filename}"`,
      'cache-control': 'no-store',
    },
  });
}
