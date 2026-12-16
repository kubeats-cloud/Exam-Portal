import { NextResponse } from 'next/server';
import { MyExamsQuery, type MyExamRow } from '@/lib/contracts';
import { isResponse, withSession } from '@/lib/services/api/route-helpers';
import { parseQuery } from '@/lib/services/http';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/v1/me/exams — the candidate's own exams (docs/BUILD-SPEC.md §12).
 *
 * RLS does the work: `schedules_select_assigned` returns only the windows this
 * candidate is assigned to, and `attempts_select_own` only their own attempt.
 * There is no filter on user id anywhere in this handler because there does not
 * need to be one.
 */
export async function GET(request: Request) {
  const parsed = parseQuery(request, MyExamsQuery);
  if (!parsed.ok) return parsed.response;

  const session = await withSession();
  if (isResponse(session)) return session;

  let builder = session.supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, late_start_limit_sec, status,
       exam_versions!schedules_exam_version_id_fkey (
         id, exams!exam_versions_exam_id_fkey ( id, title )
       )`,
    )
    .neq('status', 'cancelled')
    .order('opens_at');

  if (parsed.data.includePast === 'false') {
    builder = builder.gte('closes_at', new Date().toISOString());
  }

  const { data: schedules, error } = await builder;
  if (error) return NextResponse.json({ error: error.message }, { status: 400 });

  const scheduleIds = (schedules ?? []).map((schedule) => schedule.id);

  const { data: attempts } = scheduleIds.length
    ? await session.supabase
        .from('attempts')
        .select('id, schedule_id, status, total_items, total_marks')
        .in('schedule_id', scheduleIds)
    : { data: [] };

  const bySchedule = new Map((attempts ?? []).map((attempt) => [attempt.schedule_id, attempt]));

  const rows: MyExamRow[] = (schedules ?? []).map((schedule) => {
    const attempt = bySchedule.get(schedule.id);
    return {
      scheduleId: schedule.id,
      attemptId: attempt?.id ?? null,
      title: schedule.exam_versions?.exams?.title ?? 'Exam',
      sessionName: schedule.name,
      opensAt: schedule.opens_at,
      closesAt: schedule.closes_at,
      timezone: schedule.timezone,
      lateStartLimitSec: schedule.late_start_limit_sec,
      status: (attempt?.status as MyExamRow['status']) ?? null,
      totalItems: attempt?.total_items ?? 0,
      totalMarks: Number(attempt?.total_marks ?? 0),
    };
  });

  return NextResponse.json({ exams: rows }, { headers: { 'cache-control': 'no-store' } });
}
