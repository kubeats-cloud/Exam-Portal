import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { MyExamsList, type ExamRow } from './my-exams-list';
import { CampusBackdrop } from '@/app/_components/brand';
import {
  ButtonLink,
  Card,
  CardGrid,
  DataTable,
  Hero,
  HeroMeta,
  MetaTag,
  StatCard,
  StatRow,
  StatusBadge,
  CellStack,
  ActionLink,
} from '@/app/_components/kit';
import {
  CalendarIcon,
  ChartIcon,
  CheckIcon,
  ClockIcon,
  MonitorIcon,
  ShieldIcon,
  UsersIcon,
} from '@/app/_components/icons';

export const metadata = { title: 'Dashboard' };
export const dynamic = 'force-dynamic';

/** Whether a window is yet to open, open now, or already closed. */
function windowStateOf(
  opensAt: string,
  closesAt: string,
  nowMs: number,
): 'before' | 'open' | 'after' {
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

/** One part of an instant, in the exam's own zone. Falsy-safe for a bad zone. */
function partInZone(iso: string, timeZone: string, options: Intl.DateTimeFormatOptions): string {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone, ...options }).format(new Date(iso));
  } catch {
    return '';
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

  const rows: ExamRow[] = (schedules ?? []).map((schedule) => {
    const attempt = bySchedule.get(schedule.id);
    return {
      scheduleId: schedule.id,
      attemptId: attempt?.id ?? null,
      title: schedule.exam_versions?.exams?.title ?? 'Exam',
      sessionName: schedule.name,
      opensAtLabel: inZone(schedule.opens_at, schedule.timezone),
      closesAtLabel: inZone(schedule.closes_at, schedule.timezone),
      /* Day and month are split out for the schedule rail's date chip. Same
         row, same query — the rail renders what the list already has. */
      opensDay: partInZone(schedule.opens_at, schedule.timezone, { day: '2-digit' }),
      opensMonth: partInZone(schedule.opens_at, schedule.timezone, { month: 'short' }).toUpperCase(),
      opensTime: partInZone(schedule.opens_at, schedule.timezone, {
        hour: '2-digit',
        minute: '2-digit',
      }),
      opensDate: partInZone(schedule.opens_at, schedule.timezone, {
        day: 'numeric',
        month: 'short',
        year: 'numeric',
      }),
      timezone: schedule.timezone,
      windowState: windowStateOf(schedule.opens_at, schedule.closes_at, nowMs),
      status: attempt?.status ?? null,
      totalItems: attempt?.total_items ?? 0,
      totalMarks: Number(attempt?.total_marks ?? 0),
    };
  });

  const finished = (row: ExamRow) =>
    row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED' || row.status === 'NEEDS_MANUAL';

  const openNow = rows.filter((row) => row.windowState === 'open' && !finished(row));
  const upcoming = rows.filter((row) => row.windowState === 'before' && !finished(row));
  const completed = rows.filter(finished);

  /*
    The banner's exam: whatever the candidate should look at first. An open
    window beats a future one, because that is the thing they can act on now;
    `rows` is ordered by `opens_at`, so the first of either list is the nearest.
  */
  const featured = openNow[0] ?? upcoming[0] ?? null;

  const firstName = (profile.full_name || profile.email).split(/[\s@]/u)[0];

  const cohorts = (memberships ?? []).map((membership) => {
    const cohort = membership.cohorts as unknown as { name: string } | null;
    return { id: membership.cohort_id, name: cohort?.name ?? membership.cohort_id };
  });

  /* The schedule rail: the next few sittings, nearest first. */
  const rail = [...openNow, ...upcoming].slice(0, 4);

  return (
    <AppShell
      title={`Welcome, ${firstName}!`}
      pageLabel="Dashboard"
      subtitle="Your examinations, schedules and academic results in one place."
      profile={profile}
      denied={denied}
      actions={
        <ButtonLink href="/student/results" variant="secondary" icon={ChartIcon}>
          My results
        </ButtonLink>
      }
    >
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {featured ? (
        <Hero
          media={<CampusBackdrop />}
          eyebrow={`Next examination · ${featured.sessionName || 'Scheduled sitting'}`}
          title={featured.title}
          meta={
            <>
              <HeroMeta icon={CalendarIcon}>{featured.opensDate}</HeroMeta>
              <HeroMeta icon={ClockIcon}>
                {featured.opensTime} · {featured.timezone}
              </HeroMeta>
              {featured.totalItems > 0 ? (
                <HeroMeta icon={MonitorIcon}>{featured.totalItems} questions</HeroMeta>
              ) : null}
            </>
          }
          actions={
            <>
              <ButtonLink href="#my-examinations" variant="primary" icon={ShieldIcon}>
                Prepare for examination
              </ButtonLink>
              <MetaTag>
                {featured.windowState === 'open' ? 'Open now' : 'Proctored assessment'}
              </MetaTag>
            </>
          }
        />
      ) : null}

      <StatRow>
        <StatCard
          label="Available now"
          value={String(openNow.length).padStart(2, '0')}
          caption={openNow.length ? 'Ready to start' : 'Nothing open yet'}
          tone="accent"
          icon={MonitorIcon}
        />
        <StatCard
          label="Upcoming exams"
          value={String(upcoming.length).padStart(2, '0')}
          caption={upcoming[0] ? `Next on ${upcoming[0].opensDate}` : 'None scheduled'}
          tone="warn"
          icon={CalendarIcon}
        />
        <StatCard
          label="Completed"
          value={String(completed.length).padStart(2, '0')}
          caption="Submitted attempts"
          tone="ok"
          icon={CheckIcon}
        />
        <StatCard
          label="Your cohorts"
          value={String(cohorts.length).padStart(2, '0')}
          caption={cohorts.length ? cohorts.map((cohort) => cohort.name).join(' · ') : 'Not assigned yet'}
          tone="purple"
          icon={UsersIcon}
        />
      </StatRow>

      <div className="split-main">
        <DataTable
          title="My examinations"
          aside={<ActionLink href="#my-examinations">View all</ActionLink>}
          head={['Examination', 'Date & time', 'Status', '']}
          empty="No sitting has been assigned to you yet."
        >
          {rows.slice(0, 5).map((row) => (
            <tr key={row.scheduleId}>
              <td>
                <CellStack primary={row.title} secondary={row.sessionName} />
              </td>
              <td>
                <CellStack primary={row.opensDate} secondary={row.opensTime} />
              </td>
              <td>
                {finished(row) ? (
                  <StatusBadge variant="success">Completed</StatusBadge>
                ) : row.windowState === 'open' ? (
                  <StatusBadge variant="danger" dot>
                    Live
                  </StatusBadge>
                ) : row.windowState === 'before' ? (
                  <StatusBadge variant="success">Upcoming</StatusBadge>
                ) : (
                  <StatusBadge>Closed</StatusBadge>
                )}
              </td>
              <td>
                <ActionLink href="#my-examinations">Details</ActionLink>
              </td>
            </tr>
          ))}
        </DataTable>

        <Card
          title="Exam schedule"
          aside={<ActionLink href="#my-examinations">Schedule</ActionLink>}
        >
          {rail.length === 0 ? (
            <p className="empty-note">Nothing scheduled.</p>
          ) : (
            <ul className="date-rail">
              {rail.map((row) => (
                <li key={row.scheduleId}>
                  <span className="date-chip" aria-hidden="true">
                    <strong>{row.opensDay}</strong>
                    <small>{row.opensMonth}</small>
                  </span>
                  <span className="date-rail-body">
                    <strong>{row.title}</strong>
                    <span>
                      {row.opensTime} · {row.timezone}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <section id="my-examinations">
        <MyExamsList rows={rows} />
      </section>

      {cohorts.length > 0 ? (
        <CardGrid cols={2}>
          <Card title="Your cohorts">
            <ul className="plain-list">
              {cohorts.map((cohort) => (
                <li key={cohort.id}>{cohort.name}</li>
              ))}
            </ul>
          </Card>
        </CardGrid>
      ) : null}
    </AppShell>
  );
}
