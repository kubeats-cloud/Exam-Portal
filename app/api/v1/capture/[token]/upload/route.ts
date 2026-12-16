import { NextResponse } from 'next/server';
import { CaptureToken } from '@/lib/contracts';
import { serverError } from '@/lib/services/http';
import { uploadFromCaptureToken } from '@/lib/services/artifacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /api/v1/capture/:token/upload — the photograph, from the phone (§15.2).
 *
 * ## What this token can and cannot do
 *
 *   * upload ONE image to ONE `attempt_item_id`, while that attempt is in
 *     progress, before it expires, once;
 *   * nothing else. It cannot read the paper, see another question, see a name,
 *     or be widened — the attempt item is baked into the stored row and is never
 *     taken from the request.
 *
 * The token is consumed on SUCCESS, inside the same transaction as the upload:
 * a phone whose connection drops mid-send has not burned its one use, while two
 * concurrent uploads cannot both succeed on a single-use token.
 *
 * No `attemptItemId` parameter exists on this route, and that is the design: the
 * phone cannot name a target, so there is nothing for it to name wrongly.
 */
export async function POST(request: Request, context: { params: Promise<{ token: string }> }) {
  const { token } = await context.params;

  const parsed = CaptureToken.safeParse(token);
  if (!parsed.success) {
    return NextResponse.json({ error: 'This capture link is not valid' }, { status: 404 });
  }

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return NextResponse.json({ error: 'Send the photo as a form upload' }, { status: 400 });
  }

  const upload = form.get('file');
  if (!(upload instanceof File)) {
    return NextResponse.json({ error: 'No photo was attached' }, { status: 400 });
  }

  try {
    const outcome = await uploadFromCaptureToken(parsed.data, {
      name: upload.name,
      type: upload.type,
      bytes: new Uint8Array(await upload.arrayBuffer()),
    });

    if ('error' in outcome) {
      return NextResponse.json({ error: outcome.error }, { status: outcome.status });
    }
    return NextResponse.json(outcome, {
      status: 201,
      headers: { 'cache-control': 'no-store' },
    });
  } catch (cause) {
    console.error('[capture.upload]', cause);
    return serverError('That photo could not be uploaded');
  }
}
