import { NextResponse } from 'next/server';
import {
  cancelImportDraft,
  loadImportDraft,
  saveImportDraftRows,
} from '@/lib/services/imports/drafts';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/imports/drafts/:draftId — one draft, for the review screen.
 *
 * Every row comes back already validated through the SAME pipeline the commit
 * will run, so the screen shows exactly the errors a confirm would hit. RLS
 * limits it to the uploader (or an org admin).
 */
export async function GET(_request: Request, context: { params: Promise<{ draftId: string }> }) {
  const { draftId } = await context.params;

  const id = checkUuid(draftId, 'draftId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await loadImportDraft(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.draft, { headers: { 'cache-control': 'no-store' } });
}

/**
 * PUT /api/v1/imports/drafts/:draftId — save the reviewer's work in progress.
 *
 * Reviewing fifty questions takes time, and losing an hour of it to a closed tab
 * would be the kind of thing that makes people paste into a spreadsheet instead.
 * Saving changes nothing about the import: a saved draft is still a draft.
 */
export async function PUT(request: Request, context: { params: Promise<{ draftId: string }> }) {
  const { draftId } = await context.params;

  const id = checkUuid(draftId, 'draftId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await saveImportDraftRows(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}

/** DELETE /api/v1/imports/drafts/:draftId — abandon it. The row stays. */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ draftId: string }> },
) {
  const { draftId } = await context.params;

  const id = checkUuid(draftId, 'draftId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await cancelImportDraft(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { headers: { 'cache-control': 'no-store' } });
}
