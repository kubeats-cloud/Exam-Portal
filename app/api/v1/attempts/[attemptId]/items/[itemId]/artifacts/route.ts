import { NextResponse } from 'next/server';
import { UploadArtifactInput } from '@/lib/contracts';
import { parseMultipart, serverError } from '@/lib/services/http';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { listItemArtifacts, uploadAnswerArtifact } from '@/lib/services/artifacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/attempts/:attemptId/items/:itemId/artifacts
 *
 * The candidate's own files for one question. `get_item_artifacts()` checks
 * ownership; this handler decides nothing.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ attemptId: string; itemId: string }> },
) {
  const { itemId } = await context.params;

  const id = checkUuid(itemId, 'itemId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await listItemArtifacts(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json({ artifacts: outcome.artifacts }, {
    headers: { 'cache-control': 'no-store' },
  });
}

/**
 * POST /api/v1/attempts/:attemptId/items/:itemId/artifacts
 *
 * One answer file, from the device or from the browser's camera (§15.2 methods 1
 * and 2; method 3 arrives at `/api/v1/capture/:token/upload` instead).
 *
 * The handler validates the multipart shape and delegates. Everything that
 * decides whether this upload is allowed — the attempt is the caller's, it is in
 * progress, the question takes a file answer — is inside
 * `attach_answer_artifact()`, and everything that decides whether the FILE is
 * acceptable is in `lib/services/artifacts`, against the bytes.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string; itemId: string }> },
) {
  const { itemId } = await context.params;

  const id = checkUuid(itemId, 'itemId');
  if (isResponse(id)) return id;

  const parsed = await parseMultipart(request, UploadArtifactInput);
  if (!parsed.ok) return parsed.response;

  // The QR path has its own route; accepting 'phone' here would let a candidate
  // mislabel an ordinary upload and muddy the capture log §15.2 asks for.
  if (parsed.data.captureMethod === 'phone') {
    return NextResponse.json(
      { error: 'A phone capture is uploaded through its own capture link' },
      { status: 400 },
    );
  }

  const session = await withSession();
  if (isResponse(session)) return session;

  try {
    const outcome = await uploadAnswerArtifact(session.supabase, {
      attemptItemId: id,
      file: parsed.file,
      captureMethod: parsed.data.captureMethod,
    });

    if ('error' in outcome) return failed(outcome);
    return NextResponse.json(outcome, { status: 201 });
  } catch (cause) {
    console.error('[artifacts.upload]', cause);
    return serverError('That file could not be uploaded');
  }
}
