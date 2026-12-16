import { NextResponse } from 'next/server';
import { createSection } from '@/lib/services/exams';
import { checkUuid, failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** POST /api/v1/exam-versions/:versionId/sections — add a section to a draft. */
export async function POST(request: Request, context: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await createSection(session.supabase, id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 201 });
}

/** GET — the sections of a version, with their rules. */
export async function GET(_request: Request, context: { params: Promise<{ versionId: string }> }) {
  const { versionId } = await context.params;

  const id = checkUuid(versionId, 'versionId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const { data, error } = await session.supabase
    .from('sections')
    .select(
      `id, ord, title, duration_sec, scoring_policy_jsonb,
       section_rules!section_rules_section_id_fkey (
         id, ord, kind, question_version_id, pool_filter_jsonb, draw_count, marks_override
       )`,
    )
    .eq('exam_version_id', id)
    .order('ord');

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ sections: data ?? [] });
}
