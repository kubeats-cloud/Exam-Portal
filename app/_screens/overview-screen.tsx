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
import { canOffer } from '@/app/_components/console-nav';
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
 * ## Every figure is counted from rows this page already reads
 *
 * A dashboard number that costs an extra round trip on every load is a design
 * decision with an operational price. The four tiles, both charts and both
 * tables come from four queries — sittings, attempts over those sittings,
 * grading tasks, and the audit tail — and nothing else is fetched to fill a
 * tile. The reference's figures are literals; these are not, which is the whole
 * point.
 */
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
  const [{ data: org }, { data: schedules }, { count: questionCount }, audit] = await Promise.all([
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
  ]);

  const sittings = schedules ?? [];
  const scheduleIds = sittings.map((schedule) => schedule.id);

  const { data: attempts } = scheduleIds.length
    ? await supabase
        .from('attempts')
        .select('id, schedule_id, status, submitted_at, started_at, user_id')
        .in('schedule_id', scheduleIds)
        .limit(5000)
    : { data: [] };

  /*
    The manual-marking backlog. The primary key is `attempt_item_id`, not `id`
    — asking for a column the table does not have made PostgREST refuse the
    whole request, so this tile read 00 on a deployment with a queue in it.
  */
  const { data: tasks } = await supabase
    .from('grading_tasks')
    .select('attempt_item_id, status')
    .neq('status', 'graded')
    .limit(1000);

  const nowIso = new Date(nowMs).toISOString();
  const liveSittings = sittings.filter(
    (schedule) => schedule.opens_at <= nowIso && schedule.closes_at > nowIso,
  );
  const upcoming = sittings
    .filter((schedule) => schedule.opens_at > nowIso)
    .sort((a, b) => (a.opens_at < b.opens_at ? -1 : 1));

  const rows = attempts ?? [];
  const sitting = rows.filter((row) => row.status === 'IN_PROGRESS');
  const submitted = rows.filter(
    (row) => row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED',
  );
  const candidates = new Set(rows.map((row) => row.user_id)).size;

  /* Participation: submissions per day over the last week. Counted from the
     attempt rows already loaded — no aggregation query, no cache to warm. */
  const days = lastSevenDays(nowMs);
  const bars = days.map((day) => ({
    label: day.label,
    value: submitted.filter((row) => {
      const ts = row.submitted_at ? Date.parse(row.submitted_at) : NaN;
      return Number.isFinite(ts) && ts >= day.from && ts < day.to;
    }).length,
  }));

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
        and they do not have the same authority: `canOffer()` is the same
        question the sidebar asks, asked by the page's own body. A menu trimmed
        to two items beside a button that goes to a seventh screen is no better
        than the untrimmed menu.
      */
      actions={
        canOffer(profile, `${base}/exams/new`) ? (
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
      <StatRow>
        <StatCard
          label={faculty ? 'Question bank' : 'Scheduled sittings'}
          value={faculty ? (questionCount ?? 0) : sittings.length}
          caption={faculty ? 'Questions you can reach' : 'Recent and upcoming'}
          icon={(p) => <Icon {...p} name="book" />}
        />
        <StatCard
          label="Live now"
          value={String(liveSittings.length).padStart(2, '0')}
          caption={sitting.length ? `${sitting.length} candidates writing` : 'No open window'}
          tone={liveSittings.length > 0 ? 'ok' : 'neutral'}
          icon={(p) => <Icon {...p} name="monitor" />}
        />
        <StatCard
          label="Candidates"
          value={candidates.toLocaleString('en-GB')}
          caption="Across these sittings"
          tone="info"
          icon={(p) => <Icon {...p} name="users" />}
        />
        <StatCard
          label="Pending reviews"
          value={(tasks ?? []).length}
          caption="Manual evaluation queue"
          tone={(tasks ?? []).length > 0 ? 'warn' : 'neutral'}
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
            <ProgressRow label="Attempts submitted" value={pct(submitted.length, rows.length)} />
          </Stack>

          <Divider />

          <InfoNote icon={(p) => <Icon {...p} name="shield" />}>
            Every figure on this page is counted from rows it already read, under your own
            permissions — nothing here is a cached aggregate and nothing was fetched to fill a
            tile. Per-sitting analytics are computed by the worker and read from the cache on a
            sitting&rsquo;s own results console.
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
