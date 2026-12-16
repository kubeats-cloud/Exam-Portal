import { NextResponse } from 'next/server';
import { upsertAccommodation } from '@/lib/services/exams';
import {
  checkUuid,
  failed,
  isResponse,
  readJson,
  withSession,
} from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** PUT /api/v1/exams/:examId/accommodations — set a candidate's time multiplier. */
export async function PUT(request: Request, context: { params: Promise<{ examId: string }> }) {
  const { examId } = await context.params;

  const id = checkUuid(examId, 'examId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await upsertAccommodation(session.supabase, id, session.profile.id, body);
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 200 });
}

/** GET — accommodations on this exam (staff see all; a candidate sees their own). */
export async function GET(_request: Request, context: { params: Promise<{ examId: string }> }) {
  const { examId } = await context.params;

  const id = checkUuid(examId, 'examId');
  if (isResponse(id)) return id;

  const session = await withSession();
  if (isResponse(session)) return session;

  const { data, error } = await session.supabase
    .from('accommodations')
    .select('id, user_id, time_multiplier, note, created_at')
    .eq('exam_id', id)
    .order('created_at');

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ accommodations: data ?? [] });
}
