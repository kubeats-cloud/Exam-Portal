import { NextResponse } from 'next/server';
import { CandidateBulkCommitInput } from '@/lib/contracts';
import { parseMultipart } from '@/lib/services/http';
import { commitCandidateRoster } from '@/lib/services/candidates';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/admin/candidates/commit — create every account the preview
 * promised (parity backlog §E #1).
 *
 * `fingerprint` ties the confirm to the bytes that were previewed, exactly as
 * the question import's commit does, so a confirm cannot be pointed at a
 * different sheet than the one the administrator read.
 *
 * ## The response carries plaintext passwords
 *
 * One per CREATED account, once. `cache-control: no-store` for that reason, and
 * nothing persists them — the console builds the credential file from this
 * response and a reload loses it.
 *
 * ## Why this is not all-or-nothing
 *
 * The question import refuses unless every row is clean, because half a paper
 * is not a paper. A roster is different: forty candidates enrolled and sixty
 * reported by row number is exactly what an administrator wants when one
 * address in the sheet is a typo, and re-uploading the corrected sheet skips
 * the forty rather than duplicating them. Rows that cannot be used at all are
 * still refused BEFORE anything is created — see the service.
 */
export async function POST(request: Request) {
  const parsed = await parseMultipart(request, CandidateBulkCommitInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await commitCandidateRoster(
    session.supabase,
    { name: parsed.file.name, bytes: parsed.file.bytes },
    { fingerprint: parsed.data.fingerprint, sendEmail: parsed.data.sendEmail },
  );
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
