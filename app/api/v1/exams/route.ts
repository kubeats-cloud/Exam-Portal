import { NextResponse } from 'next/server';
import { createClient } from '@/lib/db/server';
import { createExam } from '@/lib/services/exams';
import { serverError, unauthorized } from '@/lib/services/http';
import { getSessionProfile } from '@/lib/auth/session';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/v1/exams — the exams RLS lets the caller see. */
export async function GET() {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();

  const supabase = await createClient();
  const { data, error } = await supabase
    .from('exams')
    .select(
      `id, title, description, mode_key, status, owner_id, created_at,
       exam_versions!exam_versions_exam_id_fkey ( id, version, published_at )`,
    )
    .order('title');

  if (error) return serverError(error.message);
  return NextResponse.json({ exams: data ?? [] });
}

/** POST /api/v1/exams — create an exam plus its first draft version. */
export async function POST(request: Request) {
  const profile = await getSessionProfile();
  if (!profile) return unauthorized();
  if (!profile.org_id) return serverError('This profile has no organisation');

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Body must be valid JSON' }, { status: 400 });
  }

  const supabase = await createClient();
  const outcome = await createExam(supabase, profile.org_id, profile.id, body);

  if ('error' in outcome) {
    return NextResponse.json(
      { error: outcome.error, details: outcome.details ?? null },
      { status: outcome.status },
    );
  }

  return NextResponse.json(outcome, { status: 201 });
}
