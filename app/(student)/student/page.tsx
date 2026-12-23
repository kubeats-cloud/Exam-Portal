import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import {
  ActionLink,
  ButtonLink,
  Card,
  CellStack,
  DataTable,
  DateChip,
  Hero,
  HeroMeta,
  HeroStatus,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { plural } from '@/app/_components/result-format';
import { ExamCards } from './exam-cards';
import { loadCandidateExams, notificationsFor, statusLabelOf } from './_data';

export const metadata = { title: 'Dashboard' };
export const dynamic = 'force-dynamic';

/**
 * The candidate's dashboard — the prototype's `student()`.
 *
 * Its five bands, in the reference's order:
 *
 *   1. `head()` with a Practice test button.
 *   2. The campus hero: next examination, its date line, and the way into the
 *      readiness checks.
 *   3. Four `.dashboard-metrics` tiles.
 *   4. `.dashboard-grid` — My examinations (a table) beside Exam schedule (a
 *      date rail).
 *   5. `.dashboard-assessments` — up to three exam cards.
 *
 * Every figure is this candidate's own, through RLS. The reference's "Readiness"
 * tile counted demo booleans; here it counts the sittings whose window is open,
 * because that is the readiness fact a candidate can act on.
 */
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
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);
  if (exams.error) {
    return (
      <AppShell title="Dashboard" profile={profile}>
        <p className="alert" role="alert">
          {exams.error}
        </p>
      </AppShell>
    );
  }

  const { rows, openNow, upcoming, completed, featured, cohorts } = exams;

  /* Released results are the only ones a candidate can read (RLS enforces it). */
  const { count: released } = await supabase
    .from('results')
    .select('attempt_id', { count: 'exact', head: true })
    .not('released_at', 'is', null);

  const firstName = (profile.full_name || profile.email).split(/[\s@]/u)[0];

  /* The schedule rail: the next few sittings, nearest first. */
  const rail = [...openNow, ...upcoming].slice(0, 3);

  /* What is still to come, then the most recent of the rest. */
  const ahead = new Set([...openNow, ...upcoming]);
  const listed = [...ahead, ...rows.filter((row) => !ahead.has(row)).reverse()].slice(0, 4);

  return (
    <AppShell
      title={`Welcome, ${firstName}!`}
      pageLabel="Dashboard"
      subtitle="Your examinations, schedules and academic results in one place."
      profile={profile}
      denied={denied}
      notifications={notificationsFor(exams)}
      actions={
        <ButtonLink href="/student/practice" variant="secondary" icon={(p) => <Icon {...p} name="book" />}>
          Practice test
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
          variant="campus"
          eyebrow={`Next examination${featured.code ? ` · ${featured.code}` : ''}`}
          title={featured.title}
          meta={
            <>
              <HeroMeta icon={(p) => <Icon {...p} name="calendar" />}>{featured.opensDate}</HeroMeta>
              &nbsp; | &nbsp;
              {featured.opensTime}
              {featured.durationMin > 0 ? ` · ${plural(featured.durationMin, 'minute')}` : ''} ·{' '}
              {featured.delivery}
            </>
          }
          actions={
            <>
              <ButtonLink
                href={`/student/exams/${featured.scheduleId}`}
                variant="secondary"
                icon={(p) => <Icon {...p} name="shield" />}
              >
                Prepare for examination
              </ButtonLink>
              <HeroStatus>
                {featured.windowState === 'open' ? 'Open now' : 'Upcoming'}
              </HeroStatus>
            </>
          }
        />
      ) : null}

      <StatRow className="spaced dashboard-metrics">
        <StatCard
          label="Upcoming exams"
          value={String(upcoming.length).padStart(2, '0')}
          caption={upcoming[0] ? `Next on ${upcoming[0].opensDate}` : 'None scheduled'}
          tone="warn"
          icon={(p) => <Icon {...p} name="calendar" />}
        />
        <StatCard
          label="Completed"
          value={String(completed.length).padStart(2, '0')}
          caption="Submitted attempts"
          tone="ok"
          icon={(p) => <Icon {...p} name="check" />}
        />
        <StatCard
          label="Results published"
          value={released === null ? '—' : String(released).padStart(2, '0')}
          caption="Available in My results"
          tone="warn"
          icon={(p) => <Icon {...p} name="chart" />}
        />
        <StatCard
          label="Open now"
          value={openNow.length ? 'Ready' : 'Not open'}
          caption={openNow.length ? 'An examination is open for you' : 'Nothing open at the moment'}
          tone={openNow.length ? 'ok' : 'warn'}
          icon={(p) => <Icon {...p} name="monitor" />}
        />
      </StatRow>

      <div className="grid split spaced dashboard-grid">
        <DataTable
          title="My examinations"
          aside={<ActionLink href="/student/exams">View all</ActionLink>}
          head={['Course', 'Date & time', 'Status', '']}
          empty="No sitting has been assigned to you yet."
        >
          {listed.map((row) => {
            const status = statusLabelOf(row);
            return (
              <tr key={row.scheduleId}>
                <td>
                  <CellStack primary={row.title} secondary={row.code || row.sessionName} />
                </td>
                <td>
                  <CellStack primary={row.opensDate} secondary={row.opensTime} />
                </td>
                <td>
                  <StatusBadge variant={status.variant} dot={status.label === 'Live'}>
                    {status.label}
                  </StatusBadge>
                </td>
                <td>
                  <ActionLink href={`/student/exams/${row.scheduleId}`}>Details</ActionLink>
                </td>
              </tr>
            );
          })}
        </DataTable>

        <Card
          title="Exam schedule"
          aside={<ActionLink href="/student/schedule">Schedule</ActionLink>}
        >
          {rail.length === 0 ? (
            <div className="empty">No scheduled assessments</div>
          ) : (
            rail.map((row) => (
              <div className="event" key={row.scheduleId}>
                <DateChip day={row.opensDay} month={row.opensMonth} />
                <div style={{ flex: 1 }}>
                  <b>{row.title}</b>
                  <p className="small">
                    {row.opensTime} · {row.delivery}
                  </p>
                </div>
              </div>
            ))
          )}
        </Card>
      </div>

      <div className="dashboard-assessments spaced">
        <Card
          title="Upcoming assessments"
          aside={<ActionLink href="/student/exams">All exams</ActionLink>}
        >
          {upcoming.length || openNow.length ? (
            <ExamCards rows={[...openNow, ...upcoming].slice(0, 3)} />
          ) : (
            <div className="empty">No upcoming examinations</div>
          )}
        </Card>
      </div>

      {cohorts.length > 0 ? (
        <div className="spaced">
          <Card title="Your cohorts">
            <ul className="plain-list">
              {cohorts.map((cohort) => (
                <li key={cohort.id}>{cohort.name}</li>
              ))}
            </ul>
          </Card>
        </div>
      ) : null}
    </AppShell>
  );
}
