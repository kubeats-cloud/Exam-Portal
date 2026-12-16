import { NextResponse } from 'next/server';
import { UploadSnapshotInput } from '@/lib/contracts';
import { parseMultipart, serverError } from '@/lib/services/http';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { uploadProctorSnapshot } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/snapshots
 *
 * One periodic still during the sitting (§15.1 — "snapshots, not continuous
 * video").
 *
 * The candidate's own session posts it, because their browser is the only thing
 * with a camera. What that session does NOT get to decide is whether the still
 * counts, when the next one is allowed, or what the timeline says: the engine
 * supplies the interval and the cap, and `record_proctor_snapshot()` applies
 * both atomically and writes the `integrity_events` row itself.
 *
 * A 429 means "not due yet", so the runner backs off instead of retrying.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const parsed = await parseMultipart(request, UploadSnapshotInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  try {
    const outcome = await uploadProctorSnapshot(session.supabase, {
      attemptId: id,
      file: parsed.file,
      ...(parsed.data.clientTs ? { clientTs: parsed.data.clientTs } : {}),
    });

    if ('error' in outcome) return failed(outcome);
    return NextResponse.json(outcome, {
      status: 201,
      headers: { 'cache-control': 'no-store' },
    });
  } catch (cause) {
    console.error('[proctoring.snapshot]', cause);
    return serverError('That snapshot could not be stored');
  }
}
