import { NextResponse } from 'next/server';
import { checkUuid, isResponse, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/v1/exams/:examId/versions */
export async function GET(_request: Request, context: { params: Promise<{ examId: string }> }) {
  const { examId } = await context.params;

  const id = checkUuid(examId, 'examId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const { data, error } = await session.supabase
    .from('exam_versions')
    .select('id, version, settings_jsonb, published_at, published_by, summary_jsonb, created_at')
    .eq('exam_id', id)
    .order('version', { ascending: false });

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ versions: data ?? [] });
}
