import { rosterTemplateCsv, rosterTemplateWorkbook } from '@/lib/services/candidates';
import { unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/admin/candidates/template[?format=csv] — the blank roster
 * (parity backlog §E #1).
 *
 * Two formats from one definition, like the question import's template: the
 * headers come from `CANDIDATE_COLUMNS`, which is the same list the reader
 * matches against, so a column renamed in one place cannot keep working in the
 * other. Neither is a checked-in binary for that reason.
 *
 * `.xlsx` is the default because a registry office keeps its roster in Excel.
 */
export async function GET(request: Request) {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const wantsCsv =
    new URL(request.url).searchParams.get('format')?.trim().toLowerCase() === 'csv';

  const bytes = wantsCsv ? rosterTemplateCsv() : rosterTemplateWorkbook();

  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      'content-type': wantsCsv
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="exam-portal-candidate-roster-template.${
        wantsCsv ? 'csv' : 'xlsx'
      }"`,
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
    },
  });
}
