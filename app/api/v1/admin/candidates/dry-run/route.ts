import { NextResponse } from 'next/server';
import { z } from 'zod';
import { parseMultipart } from '@/lib/services/http';
import { dryRunCandidateRoster } from '@/lib/services/candidates';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/admin/candidates/dry-run — check a roster, create nothing
 * (parity backlog §E #1).
 *
 * The same preview-then-commit shape the question import has used since
 * Pass 1, and for the same reason: an administrator is about to create a
 * hundred accounts and send a hundred emails, and the only honest way to offer
 * that is to say exactly what will happen first.
 *
 * It writes nothing — no account, no profile, no role, no audit row. The one
 * thing it reads that a session could not read for itself is which of the
 * addresses already have accounts, and that goes through
 * `candidate_emails_in_use()`, which refuses a non-administrator and answers
 * with nothing but the subset of the addresses it was given.
 */
export async function POST(request: Request) {
  const parsed = await parseMultipart(request, z.object({}).passthrough());
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await dryRunCandidateRoster(session.supabase, {
    name: parsed.file.name,
    bytes: parsed.file.bytes,
  });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
