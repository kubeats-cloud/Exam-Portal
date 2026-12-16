import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { ScheduleManager } from './schedule-manager';

export const metadata = { title: 'Schedules · Exam Portal' };
export const dynamic = 'force-dynamic';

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

export default async function SchedulesPage() {
  const profile = await requireGroup('examiner');
  const supabase = await createClient();

  // Only published versions can be scheduled; a database trigger enforces it, so
  // the picker only offers those.
  const { data: versions } = await supabase
    .from('exam_versions')
    .select(
      `id, version, published_at,
       exams!exam_versions_exam_id_fkey ( id, title )`,
    )
    .not('published_at', 'is', null)
    .order('published_at', { ascending: false });

  const { data: schedules } = await supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, late_start_limit_sec, status, exam_version_id,
       exam_versions!schedules_exam_version_id_fkey (
         version, exams!exam_versions_exam_id_fkey ( title )
       ),
       assignments!assignments_schedule_id_fkey ( id, cohort_id, user_id )`,
    )
    .order('opens_at', { ascending: false });

  const { data: cohorts } = await supabase.from('cohorts').select('id, name').order('name');

  return (
    <ConsoleShell title="Schedules" profile={profile}>
      <p className="muted">
        Windows are stored in UTC and rendered in each schedule&apos;s own time zone. Only published
        exam versions can be scheduled — the paper must not change under an assigned candidate.
      </p>

      <section className="card">
        <h2>Scheduled windows</h2>
        {schedules && schedules.length > 0 ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Exam</th>
                  <th>Opens</th>
                  <th>Closes</th>
                  <th>Zone</th>
                  <th>Late start</th>
                  <th>Assigned</th>
                  <th>Status</th>
                  <th>Results</th>
                </tr>
              </thead>
              <tbody>
                {schedules.map((schedule) => {
                  const examVersion = schedule.exam_versions;
                  const exam = examVersion?.exams;
                  return (
                    <tr key={schedule.id}>
                      <td>
                        <strong>{exam?.title ?? '—'}</strong>
                        <br />
                        <span className="muted">
                          v{examVersion?.version} {schedule.name ? `· ${schedule.name}` : ''}
                        </span>
                      </td>
                      <td>{inZone(schedule.opens_at, schedule.timezone)}</td>
                      <td>{inZone(schedule.closes_at, schedule.timezone)}</td>
                      <td className="muted">{schedule.timezone}</td>
                      <td className="muted">
                        {schedule.late_start_limit_sec > 0
                          ? `${Math.round(schedule.late_start_limit_sec / 60)} min`
                          : 'none'}
                      </td>
                      <td className="muted">{(schedule.assignments ?? []).length} group(s)</td>
                      <td>{schedule.status}</td>
                      <td>
                        <Link href={`/examiner/schedules/${schedule.id}/results`}>
                          Marks &amp; analytics
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="muted">Nothing scheduled yet.</p>
        )}
      </section>

      <ScheduleManager
        versions={(versions ?? []).map((version) => ({
          id: version.id,
          label: `${version.exams?.title ?? 'Exam'} — v${version.version}`,
        }))}
        schedules={(schedules ?? []).map((schedule) => ({
          id: schedule.id,
          label: `${schedule.exam_versions?.exams?.title ?? 'Exam'} · ${inZone(
            schedule.opens_at,
            schedule.timezone,
          )}`,
        }))}
        cohorts={cohorts ?? []}
      />

      <p>
        <Link href="/examiner/exams">← Exams</Link>
      </p>
    </ConsoleShell>
  );
}
