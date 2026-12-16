import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { badRequest, forbidden, unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/question-versions/:versionId/answer-key
 *
 * The ONLY API path that returns an answer key, and it does not read the column
 * itself: `authenticated` has no SELECT grant on question_versions.answer_key_jsonb.
 * It calls public.get_answer_key(), which checks that the caller holds an
 * authoring role (examiner / reviewer / org_admin / super_admin) AND can access
 * the owning bank, then returns the key. A student gets 403 from Postgres, not
 * from a check in this handler.
 */
export async function GET(
  _request: Request,
  context: { params: Promise<{ versionId: string }> },
) {
  const { versionId } = await context.params;

  const id = Uuid.safeParse(versionId);
  if (!id.success) return badRequest('versionId must be a UUID');

  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const { data, error } = await supabase.rpc('get_answer_key', {
    p_question_version_id: id.data,
  });

  if (error) {
    if (error.code === '42501') return forbidden('Answer keys are restricted to authoring roles');
    if (error.code === 'P0002') {
      return NextResponse.json({ error: 'Question version not found' }, { status: 404 });
    }
    return NextResponse.json({ error: error.message }, { status: 400 });
  }

  return NextResponse.json({ questionVersionId: id.data, answerKey: data });
}
