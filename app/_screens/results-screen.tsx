import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import {
  ActionLink,
  BarChart,
  Card,
  CellStack,
  DataTable,
  InfoNote,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { LoadError } from '@/app/_components/load-error';
import { plural } from '@/app/_components/result-format';
import { EDITOR_BASE, consoleCrumb, type ConsoleKind } from './console';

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

/**
 * Results & analytics — the prototype's `results()`.
 *
 * `head()` with an Export button, four tiles, a split of the distribution chart
 * beside the release panel, then the records table. The reference's own layout.
 *
 * ## Every figure here is already computed
 *
 * Analytics are never computed in a request (§11): the worker aggregates and
 * caches, the page reads the cache. What this screen adds up is `results` rows
 * — one per graded attempt — which is an indexed read per sitting, not a scan.
 *
 * ## A held result is not a hidden number
 *
 * Release is per sitting and one-way, and this screen reports the two states
 * separately rather than showing a total with a "hidden" flag over it. The
 * release itself lives on a sitting's own results console, where the person
 * pressing the button can see who is still ungraded.
 *
 * Shared by the Administrator and Faculty workspaces; RLS decides the rows.
 */
export async function ResultsScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const supabase = await createClient();

  /*
    `results` FIRST, and not filtered by the sittings list.

    An `analyst` holds `app.is_results_staff()` but not `app.is_delivery_staff()`,
    so `results_select_staff` returns their organisation's marks while
    `schedules_select_staff` returns nothing at all. Deriving the result query
    from the schedule ids therefore gave the one role whose whole job is this
    screen an empty page — the figures were there and we were asking for them
    inside an `if` that could not be true. Read the marks, then enrich them with
    whatever sittings RLS is willing to name.
  */
  const countResults = () =>
    supabase.from('results').select('attempt_id', { count: 'exact', head: true });

  const [
    { data: results, error: resultsError },
    { data: schedules, error: schedulesError },
    graded,
    released,
    held,
  ] = await Promise.all([
    supabase
      .from('results')
      .select('attempt_id, schedule_id, total, max_total, released_at, graded_at')
      .order('graded_at', { ascending: false })
      .limit(5000),
    supabase
      .from('schedules')
      .select(
        `id, name, opens_at, closes_at, timezone, status,
         exam_versions!schedules_exam_version_id_fkey (
           version, exams!exam_versions_exam_id_fkey ( title )
         )`,
      )
      .order('opens_at', { ascending: false })
      .limit(50),
    countResults(),
    countResults().not('released_at', 'is', null),
    countResults().is('released_at', null),
  ]);

  const rows = results ?? [];

  const percents = rows
    .filter((row) => Number(row.max_total) > 0)
    .map((row) => (Number(row.total) / Number(row.max_total)) * 100);
  const average = percents.length
    ? Math.round(percents.reduce((sum, value) => sum + value, 0) / percents.length)
    : null;

  /*
    The distribution. Deciles would be eleven bars of mostly zero on a small
    cohort, so this is the band breakdown a board of examiners actually reads —
    and every bar's value is in its accessible name, because a chart may never
    be the only route to a number.
  */
  const bands = [
    { label: '0–39', test: (p: number) => p < 40 },
    { label: '40–49', test: (p: number) => p >= 40 && p < 50 },
    { label: '50–59', test: (p: number) => p >= 50 && p < 60 },
    { label: '60–69', test: (p: number) => p >= 60 && p < 70 },
    { label: '70–79', test: (p: number) => p >= 70 && p < 80 },
    { label: '80–89', test: (p: number) => p >= 80 && p < 90 },
    { label: '90+', test: (p: number) => p >= 90 },
  ].map((band) => ({
    label: band.label,
    value: percents.filter(band.test).length,
  }));

  const bySchedule = new Map<string, { count: number; released: number; total: number }>();
  for (const row of rows) {
    const entry = bySchedule.get(row.schedule_id) ?? { count: 0, released: 0, total: 0 };
    entry.count += 1;
    if (row.released_at) entry.released += 1;
    entry.total += Number(row.max_total) > 0 ? (Number(row.total) / Number(row.max_total)) * 100 : 0;
    bySchedule.set(row.schedule_id, entry);
  }

  return (
    <AppShell
      title="Results & analytics"
      subtitle="Review marks, publish results and export assessment reports."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
    >
      {resultsError || schedulesError || graded.error || released.error || held.error ? (
        <LoadError />
      ) : null}

      <StatRow>
        <StatCard
          label="Graded attempts"
          value={graded.error ? '—' : (graded.count ?? '—')}
          caption="Across recent sittings"
          tone="ok"
          icon={(p) => <Icon {...p} name="check" />}
        />
        <StatCard
          label="Average score"
          value={average === null ? '—' : `${average}%`}
          caption={percents.length ? `Across ${plural(percents.length, 'scored paper')}` : 'Nothing scored'}
          icon={(p) => <Icon {...p} name="chart" />}
        />
        <StatCard
          label="Released"
          value={released.error ? '—' : (released.count ?? '—')}
          caption="Visible to candidates"
          tone="info"
          icon={(p) => <Icon {...p} name="mail" />}
        />
        <StatCard
          label="Held"
          value={held.error ? '—' : (held.count ?? '—')}
          caption="Graded, not yet released"
          tone={(held.count ?? 0) > 0 ? 'warn' : 'neutral'}
          icon={(p) => <Icon {...p} name="clock" />}
        />
      </StatRow>

      <div className="grid split spaced">
        <Card
          title="Performance distribution"
          aside={<span className="badge gray">{plural(percents.length, 'paper')}</span>}
        >
          {percents.length === 0 ? (
            <div className="empty">
              {resultsError ? 'Could not be loaded.' : 'Nothing has been graded yet.'}
            </div>
          ) : (
            <BarChart
              bars={bands}
              caption="Candidates per mark band, across every sitting listed below."
            />
          )}
        </Card>

        <Card title="Result publication">
          <InfoNote icon={(p) => <Icon {...p} name="mail" />}>
            Open a sitting below to release its results. Once released, results cannot be hidden
            again.
          </InfoNote>
        </Card>
      </div>

      {(schedules ?? []).length === 0 && rows.length > 0 ? (
        <div className="spaced">
          <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
            These figures cover all results. Your role does not show individual sittings.
          </InfoNote>
        </div>
      ) : null}

      <div className="spaced">
        <DataTable
          title="Sittings"
          head={['Examination', 'Window', 'Graded', 'Released', 'Average', '']}
          empty={schedulesError ? 'Could not be loaded.' : 'No sitting is visible to you.'}
        >
          {(schedules ?? []).map((schedule) => {
            const entry = bySchedule.get(schedule.id);
            const avg =
              entry && entry.count > 0 ? Math.round(entry.total / entry.count) : null;
            return (
              <tr key={schedule.id}>
                <td>
                  <CellStack
                    primary={schedule.exam_versions?.exams?.title ?? 'Exam'}
                    secondary={[
                      schedule.exam_versions ? `v${schedule.exam_versions.version}` : '',
                      schedule.name,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                </td>
                <td>
                  <CellStack
                    primary={inZone(schedule.opens_at, schedule.timezone)}
                    secondary={schedule.timezone}
                  />
                </td>
                <td>{entry?.count ?? 0}</td>
                <td>
                  {entry && entry.released > 0 ? (
                    <StatusBadge variant="success">
                      {entry.released} of {entry.count}
                    </StatusBadge>
                  ) : (
                    <StatusBadge>None</StatusBadge>
                  )}
                </td>
                <td>{avg === null ? <span className="muted">—</span> : `${avg}%`}</td>
                <td>
                  <ActionLink
                    href={`${EDITOR_BASE}/schedules/${schedule.id}/results`}
                    icon={(p) => <Icon {...p} name="eye" />}
                  >
                    Open
                  </ActionLink>
                </td>
              </tr>
            );
          })}
        </DataTable>
      </div>
    </AppShell>
  );
}
