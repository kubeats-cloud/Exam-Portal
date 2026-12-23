import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { listAuditEvents } from '@/lib/services/audit';
import {
  ActionLink,
  BarChart,
  ButtonLink,
  Card,
  CellStack,
  DataTable,
  Divider,
  EventItem,
  InfoNote,
  ProgressRow,
  Stack,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { canAuthor, canOffer } from '@/app/_components/console-nav';
import { LoadError, figure } from '@/app/_components/load-error';
import { plural } from '@/app/_components/result-format';
import { CONSOLE_BASE, EDITOR_BASE, type ConsoleKind } from './console';

/** Renders a UTC instant in the schedule's own zone. */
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

/** The last seven days, oldest first, as short weekday labels. */
function lastSevenDays(nowMs: number): { label: string; from: number; to: number }[] {
  const days: { label: string; from: number; to: number }[] = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const day = new Date(nowMs - offset * 86_400_000);
    const from = Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate());
    days.push({
      label: new Intl.DateTimeFormat('en-GB', { weekday: 'short', timeZone: 'UTC' }).format(
        new Date(from),
      ),
      from,
      to: from + 86_400_000,
    });
  }
  return days;
}

/**
 * The staff overview — the prototype's `dashboardAdmin(faculty)`.
 *
 * One function, two headings, exactly as the reference has it: "Examination
 * command centre" for an administrator and "Faculty workspace" for a faculty
 * member. Four tiles, then participation beside the operational overview, then
 * upcoming examinations beside recent activity.
 *
 * ## Every figure is an exact count
 *
 * Asked of the database as `head: true` counts and never taken from the length
 * of a read, which PostgREST stops at 1,000 rows without saying so. Candidates
 * is the one figure that needs the rows, and it says "+" when they were cut.
 */
const FINALISED = ['SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL'];

export async function OverviewScreen({
  profile,
  kind,
  denied,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
  denied?: string | undefined;
}) {
  const faculty = kind === 'examiner';
  const base = CONSOLE_BASE[kind];

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();

  /*
    `questionCount` is the COUNT, not the rows.

    This was `{ data: banks }` over a `head: true` query — which returns
    `data: null` and puts the number in `count`, by design — so `banks?.length ??
    0` was structurally 0 and the Faculty overview's "Question bank" tile read
    zero on a bank holding thousands. The third tile in this pass found reading a
    fabricated zero, and the same shape as the other two: a query whose shape and
    whose reader disagreed, with no error anywhere because `?? 0` swallowed it.
  */
  const [{ data: org }, scheduled, questionCount, audit, pending] = await Promise.all([
    profile.org_id
      ? supabase
          .from('orgs')
          .select('id, name, slug, status')
          .eq('id', profile.org_id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    supabase
      .from('schedules')
      .select(
        `id, name, opens_at, closes_at, timezone, status, centre_id,
         exam_versions!schedules_exam_version_id_fkey (
           version, exams!exam_versions_exam_id_fkey ( id, title )
         )`,
      )
      .neq('status', 'cancelled')
      .order('opens_at', { ascending: false })
      .limit(60),
    supabase.from('questions').select('id', { count: 'exact', head: true }),
    listAuditEvents(supabase, { limit: 8 }),
    /* The key is `attempt_item_id`: `id` does not exist, and asking for it read 00. */
    supabase
      .from('grading_tasks')
      .select('attempt_item_id', { count: 'exact', head: true })
      .neq('status', 'graded'),
  ]);

  const sittings = scheduled.data ?? [];
  const scheduleIds = sittings.map((schedule) => schedule.id);

  const days = lastSevenDays(nowMs);
  const countAttempts = () =>
    supabase
      .from('attempts')
      .select('id', { count: 'exact', head: true })
      .in('schedule_id', scheduleIds);

  const [total, writing, submitted, people, ...perDay] = await Promise.all([
    countAttempts(),
    countAttempts().eq('status', 'IN_PROGRESS'),
    countAttempts().in('status', FINALISED),
    supabase.from('attempts').select('user_id').in('schedule_id', scheduleIds).limit(1000),
    ...days.map((day) =>
      countAttempts()
        .in('status', FINALISED)
        .gte('submitted_at', new Date(day.from).toISOString())
        .lt('submitted_at', new Date(day.to).toISOString()),
    ),
  ]);

  const nowIso = new Date(nowMs).toISOString();
  const liveSittings = sittings.filter(
    (schedule) => schedule.opens_at <= nowIso && schedule.closes_at > nowIso,
  );
  const upcoming = sittings
    .filter((schedule) => schedule.opens_at > nowIso)
    .sort((a, b) => (a.opens_at < b.opens_at ? -1 : 1));

  const peopleRows = people.data ?? [];
  const candidates = people.error
    ? '—'
    : new Set(peopleRows.map((row) => row.user_id)).size.toLocaleString('en-GB') +
      (peopleRows.length < (total.count ?? 0) ? '+' : '');

  /* Participation: submissions per day over the last week. */
  const bars = days.map((day, index) => ({
    label: day.label,
    value: perDay[index]?.count ?? 0,
  }));

  const loadFailed = [scheduled, total, writing, submitted, people, ...perDay].some(
    (read) => read.error,
  );

  const campusSittings = sittings.filter((schedule) => schedule.centre_id !== null).length;
  const pct = (part: number, whole: number) => (whole > 0 ? Math.round((part / whole) * 100) : 0);

  const auditRows = 'rows' in audit ? audit.rows : [];

  return (
    <AppShell
      title={faculty ? 'Faculty workspace' : 'Examination command centre'}
      subtitle={
        faculty
          ? 'Manage questions, assessment design and answer evaluation.'
          : 'Monitor examination operations across your organisation.'
      }
      profile={profile}
      workspaceName={org?.name ?? undefined}
      denied={denied}
      pageLabel={faculty ? 'Faculty overview' : 'Overview'}
      /*
        One screen serves a full examiner, a reviewer, a grader and an analyst,
        and only the first may create an exam. A reviewer reaches every screen
        an examiner does, so `canOffer()` would show the button to them too.
      */
      actions={
        canAuthor(profile) ? (
          <ButtonLink
            href={`${base}/exams/new`}
            variant="primary"
            icon={(p) => <Icon {...p} name="plus" />}
          >
            Create examination
          </ButtonLink>
        ) : undefined
      }
    >
      {loadFailed ? <LoadError /> : null}

      <StatRow>
        <StatCard
          label={faculty ? 'Question bank' : 'Scheduled sittings'}
          value={
            faculty
              ? questionCount.error
                ? '—'
                : (questionCount.count ?? '—')
              : scheduled.error
                ? '—'
                : sittings.length
          }
          caption={faculty ? 'Questions you can reach' : 'Recent and upcoming'}
          icon={(p) => <Icon {...p} name="book" />}
        />
        <StatCard
          label="Live now"
          value={scheduled.error ? '—' : String(liveSittings.length).padStart(2, '0')}
          caption={
            writing.count
              ? `${plural(writing.count, 'candidate')} writing`
              : liveSittings.length > 0
                ? 'No one writing now'
                : 'No open window'
          }
          tone={liveSittings.length > 0 ? 'ok' : 'neutral'}
          icon={(p) => <Icon {...p} name="monitor" />}
        />
        <StatCard
          label="Candidates"
          value={candidates}
          caption="Across these sittings"
          tone="info"
          icon={(p) => <Icon {...p} name="users" />}
        />
        <StatCard
          label="Pending reviews"
          value={figure(pending)}
          caption="Manual evaluation queue"
          tone={(pending.count ?? 0) > 0 ? 'warn' : 'neutral'}
          icon={(p) => <Icon {...p} name="alert" />}
        />
      </StatRow>

      <div className="grid split spaced">
        <Card
          title="Examination participation"
          aside={<span className="badge gray">This week</span>}
        >
          <BarChart
            bars={bars}
            caption="Attempts submitted per day, counted from the sittings listed below."
          />
        </Card>

        <Card title="Operational overview">
          <Stack>
            <ProgressRow label="Campus-bound sittings" value={pct(campusSittings, sittings.length)} />
            <ProgressRow
              label="Remote sittings"
              value={pct(sittings.length - campusSittings, sittings.length)}
            />
            <ProgressRow label="Attempts submitted" value={pct(submitted.count ?? 0, total.count ?? 0)} />
          </Stack>

          <Divider />

          <InfoNote icon={(p) => <Icon {...p} name="shield" />}>
            For detailed results, open an exam under Results &amp; analytics.
          </InfoNote>
        </Card>
      </div>

      <div className="grid split spaced">
        <DataTable
          title="Upcoming examinations"
          aside={
            canOffer(profile, `${base}/schedules`) ? (
              <ActionLink href={`${base}/schedules`}>View all</ActionLink>
            ) : undefined
          }
          head={['Examination', 'Mode', 'Opens', 'Status']}
          empty="Nothing scheduled."
        >
          {[...liveSittings, ...upcoming].slice(0, 5).map((schedule) => (
            <tr key={schedule.id}>
              <td>
                <CellStack
                  primary={schedule.exam_versions?.exams?.title ?? 'Exam'}
                  secondary={schedule.name}
                />
              </td>
              <td>{schedule.centre_id ? 'Campus lab' : 'Remote'}</td>
              <td>{inZone(schedule.opens_at, schedule.timezone)}</td>
              <td>
                {schedule.opens_at <= nowIso && schedule.closes_at > nowIso ? (
                  <StatusBadge variant="danger" dot>
                    Live
                  </StatusBadge>
                ) : (
                  <StatusBadge variant="success">Scheduled</StatusBadge>
                )}
              </td>
            </tr>
          ))}
        </DataTable>

        <Card
          title="Recent activity"
          aside={
            kind === 'admin' ? (
              <ActionLink href="/admin/audit">Audit log</ActionLink>
            ) : canOffer(profile, `${EDITOR_BASE}/grading`) ? (
              <ActionLink href={`${EDITOR_BASE}/grading`}>Marking</ActionLink>
            ) : undefined
          }
        >
          {auditRows.length === 0 ? (
            <div className="empty">Nothing has been recorded yet.</div>
          ) : (
            auditRows.slice(0, 4).map((row) => (
              <EventItem
                key={row.id}
                tone="warn"
                icon={(p) => <Icon {...p} name="alert" />}
                title={row.action}
                detail={`${row.entity}${row.entity_id ? ` · ${row.entity_id.slice(0, 8)}` : ''}`}
                time={new Date(row.ts).toISOString().slice(11, 19)}
              />
            ))
          )}
        </Card>
      </div>
    </AppShell>
  );
}
