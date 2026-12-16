import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { UploadMediaInput } from '@/lib/contracts';
import { parseMultipart, serverError, unauthorized } from '@/lib/services/http';
import { listMediaAssets, uploadMediaAsset } from '@/lib/services/media';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/media — the org's image library.
 *
 * Reach is RLS: the 0010 select policy admits the authoring roles and a
 * read-only reviewer, within their own org. A candidate signing in and calling
 * this gets an empty list, not a catalogue of unreleased figures.
 */
export async function GET() {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const outcome = await listMediaAssets(supabase);

  if ('error' in outcome) {
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  }
  return NextResponse.json({ assets: outcome.assets });
}

/**
 * POST /api/v1/media — upload an image for a question.
 *
 * Multipart: `file`, plus `bankId` and `altText`. Alt text is a required FIELD,
 * not an optional nicety — the schema refuses a blank one, and so do the engine
 * and a CHECK constraint. There is no way to put an undescribed image into this
 * system.
 */
export async function POST(request: Request) {
  const parsed = await parseMultipart(request, UploadMediaInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  try {
    const supabase = await createClient();
    const outcome = await uploadMediaAsset(supabase, {
      bankId: parsed.data.bankId,
      altText: parsed.data.altText,
      file: parsed.file,
    });

    if ('error' in outcome) {
      return NextResponse.json({ error: outcome.error }, { status: outcome.status });
    }

    // 200 rather than 201 for a deduplicated upload: nothing was created.
    return NextResponse.json(
      { asset: outcome.asset },
      { status: outcome.asset.deduplicated ? 200 : 201 },
    );
  } catch (cause) {
    console.error('[media.upload]', cause);
    return serverError('Could not read the uploaded image');
  }
}
