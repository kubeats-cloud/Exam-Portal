import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { badRequest, unauthorized } from '@/lib/services/http';
import { signMediaAsset } from '@/lib/services/media';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/media/:assetId/file — the image itself, for an AUTHORING role.
 *
 * Answers with a 302 to a short-lived signed URL rather than proxying the bytes,
 * for two reasons. The page can then use a plain `<img src>` and let the browser
 * cache, and this handler never becomes a file proxy with its own streaming
 * semantics to get wrong.
 *
 * `Cache-Control: private, no-store` applies to the REDIRECT, not to the image:
 * the redirect target expires, so a cached 302 would eventually point at a dead
 * URL. The signed URL it hands out is itself cacheable by the browser for its
 * lifetime, which is where the caching that matters happens.
 */
export async function GET(_request: Request, context: { params: Promise<{ assetId: string }> }) {
  const { assetId } = await context.params;

  const id = Uuid.safeParse(assetId);
  if (!id.success) return badRequest('assetId must be a UUID');

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const outcome = await signMediaAsset(supabase, id.data);

  if ('error' in outcome) {
    return NextResponse.json({ error: outcome.error }, { status: outcome.status });
  }

  return NextResponse.redirect(outcome.url, {
    status: 302,
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
