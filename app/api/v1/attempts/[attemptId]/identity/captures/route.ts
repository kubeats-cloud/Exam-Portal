import { NextResponse } from 'next/server';
import { UploadIdentityCaptureInput } from '@/lib/contracts';
import { parseMultipart, serverError } from '@/lib/services/http';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { uploadIdentityCapture } from '@/lib/services/proctoring';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/attempts/:attemptId/identity/captures
 *
 * One identity photograph — the ID card (file or camera) or the candidate's face
 * (camera), chosen by the `kind` field (§15.1).
 *
 * Everything that decides whether this upload may happen is elsewhere: the
 * engine's `captureAccepted()` (which checks consent first, for every kind) and
 * `attach_identity_capture()` in Postgres. Everything that decides whether the
 * FILE is acceptable is in `lib/services/proctoring`, against the bytes.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ attemptId: string }> },
) {
  const { attemptId } = await context.params;

  const id = checkUuid(attemptId, 'attemptId');
  if (isResponse(id)) return id;

  const parsed = await parseMultipart(request, UploadIdentityCaptureInput);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  try {
    const outcome = await uploadIdentityCapture(session.supabase, {
      attemptId: id,
      kind: parsed.data.kind,
      file: parsed.file,
    });

    if ('error' in outcome) return failed(outcome);
    return NextResponse.json(outcome, {
      status: 201,
      headers: { 'cache-control': 'no-store' },
    });
  } catch (cause) {
    console.error('[proctoring.identity-capture]', cause);
    return serverError('That photograph could not be uploaded');
  }
}
