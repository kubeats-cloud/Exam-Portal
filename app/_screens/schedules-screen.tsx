import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { ScheduleManager } from '@/app/(examiner)/examiner/schedules/schedule-manager';
import {
  ActionLink,
  ButtonLink,
  CellStack,
  DataTable,
  InfoNote,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { canAuthor, canOffer } from '@/app/_components/console-nav';
import { LoadError } from '@/app/_components/load-error';
import { plural } from '@/app/_components/result-format';
import { CONSOLE_BASE, EDITOR_BASE, consoleCrumb, type ConsoleKind } from './console';
import { ScheduleRowActions } from './schedule-actions';

/** Renders a UTC instant in the schedule's own zone, which is the point of storing one. */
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
 * Schedules & batches — the prototype's `batches()`.
 *
 * `head()` with a Create examination button, three metric tiles, then the
 * scheduled-sittings panel. The reference's own layout, with the schedule
 * manager under it — a sitting has to be creatable from the screen that lists
 * them, and the reference's version simply has nowhere to do it.
 *
 * ## Two facts the reference does not have to carry
 *
 * Windows are stored in UTC and rendered in each sitting's own zone, which is
 * the point of storing one. And only PUBLISHED exam versions can be scheduled —
 * a database trigger enforces it, so the picker offers only those: the paper
 * must not change under an assigned candidate.
 *
 * Shared by the Administrator and Faculty workspaces; RLS decides the rows.
 */
export async function SchedulesScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const base = CONSOLE_BASE[kind];
  const supabase = await createClient();

  const mayEdit = canAuthor(profile);

  const { data: versions, error: versionsError } = await supabase
    .from('exam_versions')
    .select(
      `id, version, published_at,
       exams!exam_versions_exam_id_fkey ( id, title )`,
    )
    .not('published_at', 'is', null)
    .order('published_at', { ascending: false });

  const { data: schedules, error: schedulesError } = await supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, late_start_limit_sec, status, centre_id,
       exam_versions!schedules_exam_version_id_fkey (
         version, exams!exam_versions_exam_id_fkey ( title )
       ),
       assignments!assignments_schedule_id_fkey ( id, cohort_id, user_id )`,
    )
    .order('opens_at', { ascending: false });

  /*
    ACTIVE cohorts only. That is what archiving is for: a retired section stays
    in the record of who sat last year's paper and stops being offered for next
    year's. The tile above counts every cohort, which is a different question.
  */
  const { data: cohorts, error: cohortsError } = await supabase
    .from('cohorts')
    .select('id, name')
    .eq('status', 'active')
    .order('name');

  const rows = schedules ?? [];
  const campus = rows.filter((schedule) => schedule.centre_id !== null).length;

  return (
    <AppShell
      title="Schedules & batches"
      subtitle="Manage cohort eligibility and sitting arrangements."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
      actions={
        <>
          {/*
            A sitting is assigned to a COHORT, and until §E #2 there was no
            screen that could make one — so the picker below could be empty with
            nowhere to go from it.
          */}
          {canOffer(profile, `${base}/cohorts`) ? (
            <ButtonLink
              href={`${base}/cohorts`}
              variant="secondary"
              icon={(p) => <Icon {...p} name="id" />}
            >
              Manage cohorts
            </ButtonLink>
          ) : null}
          {mayEdit ? (
            <ButtonLink
              href={`${base}/exams/new`}
              variant="primary"
              icon={(p) => <Icon {...p} name="plus" />}
            >
              Create examination
            </ButtonLink>
          ) : null}
        </>
      }
    >
      {versionsError || schedulesError || cohortsError ? <LoadError /> : null}

      <StatRow>
        <StatCard
          label="Eligible cohorts"
          value={cohortsError ? '—' : String((cohorts ?? []).length).padStart(2, '0')}
          caption="Active, across your organisation"
          icon={(p) => <Icon {...p} name="id" />}
        />
        <StatCard
          label="Campus sittings"
          value={schedulesError ? '—' : String(campus).padStart(2, '0')}
          caption="Bound to a centre"
          tone="info"
          icon={(p) => <Icon {...p} name="monitor" />}
        />
        <StatCard
          label="Remote sittings"
          value={schedulesError ? '—' : String(rows.length - campus).padStart(2, '0')}
          caption="Taken online"
          tone="purple"
          icon={(p) => <Icon {...p} name="wifi" />}
        />
        <StatCard
          label="Publishable versions"
          value={versionsError ? '—' : String((versions ?? []).length).padStart(2, '0')}
          caption="Frozen and schedulable"
          tone="ok"
          icon={(p) => <Icon {...p} name="file" />}
        />
      </StatRow>

      <div className="spaced">
        <DataTable
          title="Scheduled sittings"
          head={['Examination', 'Opens', 'Closes', 'Zone', 'Late start', 'Assigned', 'Status', '']}
          empty={schedulesError ? 'Could not be loaded.' : 'Nothing scheduled yet.'}
        >
          {rows.map((schedule) => {
            const examVersion = schedule.exam_versions;
            const exam = examVersion?.exams;
            return (
              <tr key={schedule.id} data-testid={`schedule-${schedule.id}`}>
                <td>
                  <CellStack
                    primary={exam?.title ?? '—'}
                    secondary={[examVersion ? `v${examVersion.version}` : '', schedule.name]
                      .filter(Boolean)
                      .join(' · ')}
                  />
                </td>
                <td>{inZone(schedule.opens_at, schedule.timezone)}</td>
                <td>{inZone(schedule.closes_at, schedule.timezone)}</td>
                <td className="muted">{schedule.timezone}</td>
                <td className="muted">
                  {schedule.late_start_limit_sec > 0
                    ? `${Math.round(schedule.late_start_limit_sec / 60)} min`
                    : 'No limit'}
                </td>
                <td className="muted">{plural((schedule.assignments ?? []).length, 'assignment')}</td>
                <td>
                  <StatusBadge variant={schedule.status === 'open' ? 'success' : 'neutral'}>
                    {schedule.status}
                  </StatusBadge>
                </td>
                <td>
                  <span className="row wrap">
                    <ActionLink
                      href={`${EDITOR_BASE}/schedules/${schedule.id}/results`}
                      icon={(p) => <Icon {...p} name="chart" />}
                    >
                      Results
                    </ActionLink>
                    {/*
                      Moving or calling off a sitting — Pass 2's PATCH, which
                      had no control at all until the integration pass.
                    */}
                    {mayEdit ? (
                      <ScheduleRowActions
                        scheduleId={schedule.id}
                        label={exam?.title ?? 'Sitting'}
                        opensAt={schedule.opens_at}
                        closesAt={schedule.closes_at}
                        timezone={schedule.timezone}
                        lateStartLimitSec={schedule.late_start_limit_sec}
                        status={schedule.status}
                      />
                    ) : null}
                  </span>
                </td>
              </tr>
            );
          })}
        </DataTable>
      </div>

      {mayEdit ? (
        <>
          <div className="spaced">
            <ScheduleManager
              versions={(versions ?? []).map((version) => ({
                id: version.id,
                label: `${version.exams?.title ?? 'Exam'} — v${version.version}`,
              }))}
              schedules={rows.map((schedule) => ({
                id: schedule.id,
                label: `${schedule.exam_versions?.exams?.title ?? 'Exam'} · ${inZone(
                  schedule.opens_at,
                  schedule.timezone,
                )}`,
              }))}
              cohorts={cohorts ?? []}
            />
          </div>

          <div className="spaced">
            <InfoNote icon={(p) => <Icon {...p} name="clock" />}>
              Only published exams can be scheduled.
            </InfoNote>
          </div>
        </>
      ) : null}
    </AppShell>
  );
}
