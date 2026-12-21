import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Card, Hero, InfoNote } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { loadCandidateExams, notificationsFor } from '../_data';
import { OpenExamButton } from '../exams/[scheduleId]/open-exam-button';

export const metadata = { title: 'Practice test' };
export const dynamic = 'force-dynamic';

/**
 * Practice test — the prototype's `practice()`.
 *
 * `head()`, a panel holding a crimson hero with the paper's facts and a launch
 * button, and a notice under it. The reference's own layout.
 *
 * ## It never invents a practice paper
 *
 * The reference launches a hard-coded ten-question demo. A practice paper here
 * is a REAL sitting an examiner published and scheduled for this candidate —
 * one whose exam is named so — and it opens through exactly the same endpoint,
 * the same `start_attempt()` and the same runner as a graded paper. That is the
 * point of a practice test: the interface a candidate rehearses on has to be
 * the interface they sit.
 *
 * With no practice sitting scheduled the page says so and says who schedules
 * one, rather than offering a button that cannot work.
 */
export default async function PracticePage() {
  const profile = await requireGroup('student');

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();
  const exams = await loadCandidateExams(supabase, profile.id, nowMs);

  /*
    Which of this candidate's sittings is a practice one. There is no "practice"
    flag in the schema — adding one would be a migration, which this
    presentational pass may not make — so the sitting's own NAME is the signal,
    which is also how an examiner labels one in the builder.
  */
  const practice = exams.rows.filter((row) =>
    /practice|mock|rehearsal|demo/iu.test(`${row.title} ${row.sessionName}`),
  );
  const next = practice.find((row) => row.windowState === 'open') ?? practice[0] ?? null;

  return (
    <AppShell
      title="Practice test"
      subtitle="Learn the interface before your actual examination."
      profile={profile}
      notifications={notificationsFor(exams)}
    >
      <Card title="Interactive practice assessment">
        {next ? (
          <>
            <Hero
              title={next.title}
              meta={
                <>
                  {next.totalItems > 0 ? `${next.totalItems} questions · ` : ''}
                  {next.durationMin > 0 ? `${next.durationMin} minutes · ` : ''}
                  {next.delivery} · opens {next.opensDate} at {next.opensTime}
                </>
              }
              aside={<Icon name="book" size={70} />}
            >
              <div className="spaced">
                <OpenExamButton
                  scheduleId={next.scheduleId}
                  open={next.windowState === 'open'}
                  inProgress={next.status === 'IN_PROGRESS'}
                />
              </div>
            </Hero>

            <div className="spaced">
              <InfoNote icon={(p) => <Icon {...p} name="help" />}>
                A practice paper runs on the same runner, the same timer and the same answer
                outbox as a graded one, so nothing about the interface changes on the day. Its
                marks are recorded against this sitting only; whether they are released is the
                examiner&rsquo;s choice, like any other paper.
              </InfoNote>
            </div>
          </>
        ) : (
          <>
            <div className="empty">No practice sitting has been scheduled for you.</div>
            <InfoNote icon={(p) => <Icon {...p} name="help" />}>
              A practice paper is a real examination your department schedules and labels as
              practice. Ask your examination coordinator to assign one if you would like to
              rehearse the interface — it opens through the same readiness checks and the same
              runner as a graded paper.
            </InfoNote>
          </>
        )}
      </Card>
    </AppShell>
  );
}
