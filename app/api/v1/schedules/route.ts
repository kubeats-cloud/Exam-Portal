import { NextResponse } from 'next/server';
import { createSchedule } from '@/lib/services/exams';
import { failed, isResponse, readJson, withSession } from '@/lib/services/api/route-helpers';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** GET /api/v1/schedules — schedules the caller may see (staff: org-wide; candidate: own). */
export async function GET() {
  const session = await withSession();
  if (isResponse(session)) return session;

  const { data, error } = await session.supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, late_start_limit_sec, status, exam_version_id,
       exam_versions!schedules_exam_version_id_fkey (
         id, version, published_at,
         exams!exam_versions_exam_id_fkey ( id, title )
       )`,
    )
    .order('opens_at', { ascending: false });

  if (error) return NextResponse.json({ error: error.message }, { status: 400 });
  return NextResponse.json({ schedules: data ?? [] });
}

/**
 * POST /api/v1/schedules — open a window on a PUBLISHED exam version.
 *
 * opens_at / closes_at are stored UTC; `timezone` is the zone the window is
 * rendered in. A draft version is refused by a database trigger.
 */
export async function POST(request: Request) {
  const session = await withSession();
  if (isResponse(session)) return session;
  if (!session.profile.org_id) {
    return NextResponse.json({ error: 'This profile has no organisation' }, { status: 500 });
  }

  const body = await readJson(request);
  if (isResponse(body)) return body;

  const outcome = await createSchedule(
    session.supabase,
    session.profile.org_id,
    session.profile.id,
    body,
  );
  if ('error' in outcome) return failed(outcome);

  return NextResponse.json(outcome, { status: 201 });
}
