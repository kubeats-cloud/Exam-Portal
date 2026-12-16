import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { removeAnswerArtifact, signArtifact } from '@/lib/services/artifacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET …/artifacts/:artifactId — the file itself.
 *
 * A 302 to a short-lived signed URL, like Pass 7's question media and for the
 * same reasons: the page uses a plain `<img src>`, the browser caches, and this
 * handler never becomes a file proxy. Every request is re-authorised by
 * `artifact_storage_key()`, which admits the candidate who owns the file and a
 * marker with reach over its schedule — and refuses a quarantined file to both.
 *
 * The signed URL's path is `<attemptItemId>/<random>`. It names no candidate.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ artifactId: string }> },
) {
  const { artifactId } = await context.params;

  const id = checkUuid(artifactId, 'artifactId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await signArtifact(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.redirect(outcome.url, {
    status: 302,
    // The REDIRECT is uncacheable because its target expires; the signed URL it
    // hands out is itself cacheable for its lifetime, which is where the caching
    // that matters happens.
    headers: { 'Cache-Control': 'private, no-store' },
  });
}

/**
 * DELETE …/artifacts/:artifactId — the candidate removes one of their files.
 *
 * Soft: `detach_answer_artifact()` marks it removed and rewrites the response
 * from the table. The row stays, so what was uploaded during the sitting remains
 * on the record — a replaced photograph is an ordinary act, and erasing the
 * trace of it is not ours to do mid-exam.
 */
export async function DELETE(
  _request: Request,
  context: { params: Promise<{ artifactId: string }> },
) {
  const { artifactId } = await context.params;

  const id = checkUuid(artifactId, 'artifactId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const outcome = await removeAnswerArtifact(session.supabase, id);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome);
}
