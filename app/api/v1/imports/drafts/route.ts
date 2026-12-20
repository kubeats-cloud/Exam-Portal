import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { CreateImportDraftInput, Uuid } from '@/lib/contracts';
import { parseMultipart, serverError, unauthorized } from '@/lib/services/http';
import { createImportDraft, listImportDrafts } from '@/lib/services/imports/drafts';
import { enqueueImportParse } from '@/lib/queue';
import { getSessionProfile } from '@/lib/auth/session';
import { failed, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/imports/drafts — upload a PDF, a Q&A document, or (Pass 13) a
 * QTI 2.1 content package (§8 path 2).
 *
 * Stores the bytes and queues a parse. It does NOT parse: opening a PDF — or
 * unzipping an archive and reading XML out of it — on a request thread is
 * exactly what the Pass 6 brief forbids, and the handler returns as soon as the
 * staging row exists. Which reader runs is decided from the BYTES, in the
 * service, and recorded as the draft's `source_kind`.
 *
 * Nothing is written to the question bank here, or by the worker, or by anything
 * short of a human pressing confirm on the review screen.
 */
export async function POST(request: Request) {
  const parsed = await parseMultipart(request, CreateImportDraftInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  try {
    const supabase = await createClient();
    const outcome = await createImportDraft(supabase, {
      input: { bankId: parsed.data.bankId },
      file: { name: parsed.file.name, bytes: parsed.file.bytes, type: parsed.file.type },
    });

    if ('error' in outcome) {
      return NextResponse.json(
        { error: outcome.error, details: outcome.details ?? null },
        { status: outcome.status },
      );
    }

    /**
     * Fail-soft, like every other enqueue in this system. If Redis is down the
     * upload still exists and `pending_import_drafts()` picks it up on the next
     * sweep — the examiner waits, rather than being told to upload it again.
     */
    const queued = await enqueueImportParse(outcome.draftId);
    if (!queued.enqueued) {
      console.warn(`[imports.drafts] parse not queued for ${outcome.draftId}: ${queued.reason}`);
    }

    return NextResponse.json(
      { ...outcome, queued: queued.enqueued },
      { status: 202, headers: { 'cache-control': 'no-store' } },
    );
  } catch (cause) {
    console.error('[imports.drafts]', cause);
    return serverError('Could not store the uploaded document');
  }
}

/** GET /api/v1/imports/drafts — the caller's own drafts. RLS does the limiting. */
export async function GET(request: Request) {
  const session = await withSession();
  if (isResponse(session)) return session;

  const bankParam = new URL(request.url).searchParams.get('bankId');
  const bankId = bankParam && Uuid.safeParse(bankParam).success ? bankParam : undefined;

  const outcome = await listImportDrafts(session.supabase, { bankId });
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
