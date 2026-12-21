import { importTemplateBytes, importTemplateCsvBytes } from '@/lib/services/imports';
import { unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/imports/template[?format=csv] — the blank import template.
 *
 * Two formats, one definition. Both are generated from `TEMPLATE_HEADERS` and
 * `TEMPLATE_EXAMPLES`, so the columns mean the same thing in each and neither
 * can drift from the parser — which is why neither is a checked-in binary.
 *
 * `.xlsx` stays the DEFAULT, so every link written before the CSV half existed
 * still downloads what it always did. An author who would rather fill the sheet
 * in as text asks for it: `?format=csv`.
 */
export async function GET(request: Request) {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const wantsCsv =
    new URL(request.url).searchParams.get('format')?.trim().toLowerCase() === 'csv';

  const bytes = wantsCsv ? importTemplateCsvBytes() : importTemplateBytes();

  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      'content-type': wantsCsv
        ? 'text/csv; charset=utf-8'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': `attachment; filename="exam-portal-question-template.${
        wantsCsv ? 'csv' : 'xlsx'
      }"`,
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
    },
  });
}
