import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { MyExamsList } from './my-exams-list';
import { BRAND_TEXT, CampusBackdrop } from '@/app/_components/brand';

export const metadata = { title: 'My exams · KU Exam360' };
export const dynamic = 'force-dynamic';

/** Whether a window is yet to open, open now, or already closed. */
function windowStateOf(opensAt: string, closesAt: string, nowMs: number): 'before' | 'open' | 'after' {
  if (nowMs < Date.parse(opensAt)) return 'before';
  if (nowMs >= Date.parse(closesAt)) return 'after';
  return 'open';
}

/** Renders a UTC instant in the exam's own zone. */
function inZone(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}

export default async function StudentPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('student');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;
  const error = typeof params.error === 'string' ? params.error : undefined;

  // A Server Component renders once per request, so reading the clock here is
  // both correct and unavoidable: a page that says "open now" has to know the
  // time, and keeping that decision on the server is the point (§1, the server
  // owns exam time). react-hooks/purity cannot tell a Server Component from a
  // client one, so it is suppressed on this single line rather than the file.
  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();

  const supabase = await createClient();

  // RLS does the filtering: `schedules_select_assigned` returns only the windows
  // this candidate is assigned to, and `attempts_select_own` only their attempt.
  const { data: schedules } = await supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, late_start_limit_sec, status,
       exam_versions!schedules_exam_version_id_fkey (
         exams!exam_versions_exam_id_fkey ( title )
       )`,
    )
    .neq('status', 'cancelled')
    .gte('closes_at', new Date(nowMs - 86_400_000).toISOString())
    .order('opens_at');

  const scheduleIds = (schedules ?? []).map((schedule) => schedule.id);

  const { data: attempts } = scheduleIds.length
    ? await supabase
        .from('attempts')
        .select('id, schedule_id, status, total_items, total_marks, submitted_at')
        .in('schedule_id', scheduleIds)
    : { data: [] };

  const bySchedule = new Map((attempts ?? []).map((attempt) => [attempt.schedule_id, attempt]));

  const { data: memberships } = await supabase
    .from('cohort_members')
    .select('cohort_id, cohorts(name)')
    .eq('user_id', profile.id);

  const rows = (schedules ?? []).map((schedule) => {
    const attempt = bySchedule.get(schedule.id);
    return {
      scheduleId: schedule.id,
      attemptId: attempt?.id ?? null,
      title: schedule.exam_versions?.exams?.title ?? 'Exam',
      sessionName: schedule.name,
      opensAtLabel: inZone(schedule.opens_at, schedule.timezone),
      closesAtLabel: inZone(schedule.closes_at, schedule.timezone),
      timezone: schedule.timezone,
      windowState: windowStateOf(schedule.opens_at, schedule.closes_at, nowMs),
      status: attempt?.status ?? null,
      totalItems: attempt?.total_items ?? 0,
      totalMarks: Number(attempt?.total_marks ?? 0),
    };
  });

  /*
    Pass 14. The greeting on the hero, chosen from the hour.

    Server-rendered like everything else on this page, which already reads the
    clock to decide whether a window is open — so this costs nothing new and
    cannot disagree with the rows beneath it.
  */
  const hour = new Date(nowMs).getUTCHours();
  const greeting = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
  const firstName = (profile.full_name || profile.email).split(/[\s@]/u)[0];

  return (
    <ConsoleShell title="My exams" profile={profile} denied={denied}>
      <section className="hero">
        <CampusBackdrop />
        <span className="hero-eyebrow">{BRAND_TEXT.institution}</span>
        <h2>
          {greeting}, {firstName} 👋
        </h2>
        <p>Here are your exams, results and updates.</p>
      </section>

      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <MyExamsList rows={rows} />

      <p>
        <Link href="/student/results">View my results &rarr;</Link>
      </p>

      <section className="card">
        <h2>Your cohorts</h2>
        {memberships && memberships.length > 0 ? (
          <ul>
            {memberships.map((membership) => {
              const cohort = membership.cohorts as unknown as { name: string } | null;
              return <li key={membership.cohort_id}>{cohort?.name ?? membership.cohort_id}</li>;
            })}
          </ul>
        ) : (
          <p className="muted">You are not in a cohort yet.</p>
        )}
      </section>
    </ConsoleShell>
  );
}
