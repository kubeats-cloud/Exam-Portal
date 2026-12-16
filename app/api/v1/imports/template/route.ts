import { importTemplateBytes } from '@/lib/services/imports';
import { unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/imports/template — the blank XLSX template.
 *
 * Generated from TEMPLATE_HEADERS rather than a checked-in binary, so the
 * template and the parser can never drift apart.
 */
export async function GET() {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const bytes = importTemplateBytes();

  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      'content-type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'content-disposition': 'attachment; filename="exam-portal-question-template.xlsx"',
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
    },
  });
}
