import { NextResponse } from 'next/server';
import { checkUuid, failed, isResponse, withSession } from '@/lib/services/api/route-helpers';
import { signArtifact } from '@/lib/services/artifacts';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/grading/artifacts/:artifactId — a candidate's answer file, for a
 * marker.
 *
 * ## Why this exists beside the candidate's own route
 *
 * The candidate's route is nested under their attempt
 * (`/attempts/:id/items/:itemId/artifacts/:artifactId`), which is the right
 * shape for them and the wrong one for a marker: a grader does not know, and
 * must not be told, which attempt an item belongs to. Blind marking would be
 * undone by the URL alone.
 *
 * Both routes resolve through the same `artifact_storage_key()`, which is the
 * single authority: the candidate who owns the file, or a marker with
 * `app.can_grade_schedule()` on its schedule — and neither for a quarantined
 * one. The grading path is the ONLY way a marker reaches these bytes; the
 * bucket has no policy, so there is no direct access to fall back on.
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
    headers: { 'Cache-Control': 'private, no-store' },
  });
}
