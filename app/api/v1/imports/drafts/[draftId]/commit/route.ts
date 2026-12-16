import { NextResponse } from 'next/server';
import { commitImportDraft } from '@/lib/services/imports/drafts';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/imports/drafts/:draftId/commit — the mandatory confirm (§8).
 *
 * The ONLY path from a parsed document into the question bank, and it requires a
 * human to have pressed a button. The rows in the body are the reviewer's, so
 * they are re-validated from scratch through the same pipeline an XLSX import
 * uses, and the write goes through the same `import_questions_batch()` RPC: one
 * transaction, nothing on error, one audit entry.
 */
export async function POST(request: Request, context: { params: Promise<{ draftId: string }> }) {
  const { draftId } = await context.params;

  const id = checkUuid(draftId, 'draftId');
  if (isResponse(id)) return id;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await commitImportDraft(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome.result, { headers: { 'cache-control': 'no-store' } });
}
