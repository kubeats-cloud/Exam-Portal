import { NextResponse } from 'next/server';
import { QtiBankExportQuery, QTI_SUMMARY_HEADER } from '@/lib/contracts';
import { hasAnyRole } from '@/lib/auth/roles';
import { exportBankToQti } from '@/lib/services/qti/export';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/banks/:bankId/qti-export (Pass 13).
 *
 * A QTI 2.1 content package for one question bank: `imsmanifest.xml`, one
 * `<assessmentItem>` per question, and a README naming everything the format
 * could not carry.
 *
 * ## Who may call it
 *
 * Three layers, in this order:
 *
 *   1. a session (`withSession`);
 *   2. an ANSWER-KEY role here — a package contains mark schemes, so this is the
 *      same role set `app.is_answer_key_role()` admits, checked early so that a
 *      candidate gets one clear refusal rather than a 404 from RLS followed by a
 *      403 from the key reader;
 *   3. RLS and `public.get_answer_key()` in Postgres, which are the authority.
 *      The check above is the UI-side half of §5's two-layer rule and never the
 *      only one.
 *
 * Every key read is audited by `get_answer_key()` itself, and the export as a
 * whole writes one `qti.export` row.
 */
export async function GET(
  request: Request,
  context: { params: Promise<{ bankId: string }> },
) {
  const { bankId } = await context.params;

  const id = checkUuid(bankId, 'bankId');
  if (isResponse(id)) return id;

  const query = QtiBankExportQuery.safeParse(
    Object.fromEntries(new URL(request.url).searchParams),
  );
  if (!query.success) {
    return NextResponse.json(
      {
        error: 'Validation failed',
        details: query.error.issues.map((issue) => ({
          path: issue.path.join('.'),
          message: issue.message,
        })),
      },
      { status: 400 },
    );
  }

  const session = await withSession();
  if (isResponse(session)) return session;

  if (!hasAnyRole(session.profile, ['super_admin', 'org_admin', 'examiner', 'reviewer'])) {
    return NextResponse.json(
      { error: 'A QTI export contains answer keys; your roles do not permit reading them' },
      { status: 403 },
    );
  }

  const outcome = await exportBankToQti(session.supabase, {
    bankId: id,
    includeRetired: query.data.includeRetired,
  });
  if ('error' in outcome) return failed(outcome);

  return new NextResponse(new Uint8Array(outcome.result.bytes), {
    headers: {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${outcome.result.fileName}"`,
      // What was left out, for a caller that is not a browser. The same facts
      // are in the package's README for one that is.
      [QTI_SUMMARY_HEADER]: JSON.stringify({
        items: outcome.result.summary.items,
        skipped: outcome.result.summary.skipped.length,
        truncated: outcome.result.summary.truncated,
      }),
      'cache-control': 'no-store',
    },
  });
}
