import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { UpdateMediaInput, Uuid } from '@/lib/contracts';
import { badRequest, parseJson, unauthorized } from '@/lib/services/http';
import { updateMediaAltText } from '@/lib/services/media';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * PATCH /api/v1/media/:assetId — correct an image's description.
 *
 * The only mutable field an asset has. Its bytes, its hash and its mime are
 * immutable by trigger (0010 §2), because re-pointing an id at different content
 * would silently change every frozen paper that shows it.
 *
 * A correction applies to future authoring. A question version already written
 * keeps the description its payload snapshotted — `question_versions` is
 * immutable, and those are the words a reviewer approved.
 */
export async function PATCH(
  request: Request,
  context: { params: Promise<{ assetId: string }> },
) {
  const { assetId } = await context.params;

  const id = Uuid.safeParse(assetId);
  if (!id.success) return badRequest('assetId must be a UUID');

  const parsed = await parseJson(request, UpdateMediaInput);
  if (!parsed.ok) return parsed.response;

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const outcome = await updateMediaAltText(supabase, id.data, parsed.data.altText);

  if ('error' in outcome) {
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  }
  return NextResponse.json({ asset: outcome.asset });
}
