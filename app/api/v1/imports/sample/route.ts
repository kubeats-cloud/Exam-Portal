import { sampleDocumentPdf, sampleDocumentText } from '@/lib/services/imports/sample-document';
import { unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/imports/sample[?format=txt] — the PDF-assisted import's worked
 * example.
 *
 * The counterpart of `/api/v1/imports/template` for the other path. The
 * spreadsheet import has had a downloadable template since Pass 1; the
 * document import had nothing but prose, so the only way to find out what
 * layout it reads was to upload a paper and see. This serves a document that
 * demonstrates every convention `pdf-structure.ts` recognises — and, because
 * the importer takes a plain Q&A document as well, uploading what comes back
 * imports four questions, so it is a specification that can be executed.
 *
 * Generated from `SAMPLE_DOCUMENT_LINES` rather than checked in as a binary,
 * for the same reason the spreadsheet template is: a sample that can drift from
 * the parser is worse than no sample at all.
 */
export async function GET(request: Request) {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const wantsText =
    new URL(request.url).searchParams.get('format')?.trim().toLowerCase() === 'txt';

  const bytes = wantsText
    ? new TextEncoder().encode(sampleDocumentText())
    : sampleDocumentPdf();

  return new Response(bytes as BodyInit, {
    status: 200,
    headers: {
      'content-type': wantsText ? 'text/plain; charset=utf-8' : 'application/pdf',
      'content-disposition': `attachment; filename="exam-portal-sample-question-paper.${
        wantsText ? 'txt' : 'pdf'
      }"`,
      'content-length': String(bytes.byteLength),
      'cache-control': 'no-store',
    },
  });
}
