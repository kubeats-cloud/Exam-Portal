import { NextResponse } from 'next/server';
import { QTI_SUMMARY_HEADER } from '@/lib/contracts';
import { hasAnyRole } from '@/lib/auth/roles';
import { exportExamVersionToQti } from '@/lib/services/qti/export';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/exam-versions/:versionId/qti-export (Pass 13).
 *
 * The exam as a QTI 2.1 package: an `<assessmentTest>` with one section per
 * portal section, plus every item it can draw on.
 *
 * A draw rule is exported as QTI's own `<selection select="n">` over the
 * questions its pool held AT EXPORT TIME — the pool is a tag filter and goes on
 * changing, which the README says in as many words rather than leaving the
 * reader to assume the file is a standing definition of the paper.
 *
 * Role-gated exactly as the bank export is, and for the same reason: the package
 * contains the mark scheme.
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

  if (!hasAnyRole(session.profile, ['super_admin', 'org_admin', 'examiner', 'reviewer'])) {
    return NextResponse.json(
      { error: 'A QTI export contains answer keys; your roles do not permit reading them' },
      { status: 403 },
    );
  }

  const outcome = await exportExamVersionToQti(session.supabase, { examVersionId: id });
  if ('error' in outcome) return failed(outcome);

  return new NextResponse(new Uint8Array(outcome.result.bytes), {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${outcome.result.fileName}"`,
      [QTI_SUMMARY_HEADER]: JSON.stringify({
        items: outcome.result.summary.items,
        skipped: outcome.result.summary.skipped.length,
        truncated: outcome.result.summary.truncated,
      }),
      'cache-control': 'no-store',
    },
  });
}
