import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Card, Hero, InfoNote } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { plural } from '@/app/_components/result-format';
import { isFinished, loadCandidateExams, notificationsFor } from '../_data';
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

  if (exams.error) {
    return (
      <AppShell title="Practice test" profile={profile}>
        <p className="alert" role="alert">
          {exams.error}
        </p>
      </AppShell>
    );
  }

  /*
    Which of this candidate's sittings is a practice one. There is no "practice"
    flag in the schema — adding one would be a migration, which this
    presentational pass may not make — so the sitting's own NAME is the signal,
    which is also how an examiner labels one in the builder.
  */
  const practice = exams.rows.filter((row) =>
    /practice|mock|rehearsal|demo/iu.test(`${row.title} ${row.sessionName}`),
  );
  /* Only one that can still be sat: a submitted paper cannot be started again. */
  const toSit = practice.filter((row) => !isFinished(row));
  const next =
    toSit.find((row) => row.status === 'IN_PROGRESS') ??
    toSit.find((row) => row.windowState === 'open') ??
    toSit.find((row) => row.windowState === 'before') ??
    null;
  const alreadySat = practice.some(isFinished);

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
                  {next.totalItems > 0 ? `${plural(next.totalItems, 'question')} · ` : ''}
                  {next.durationMin > 0 ? `${plural(next.durationMin, 'minute')} · ` : ''}
                  {next.delivery} · opens {next.opensDate} at {next.opensTime}
                </>
              }
              aside={<Icon name="book" size={70} />}
            >
              <div className="spaced">
                <OpenExamButton
                  scheduleId={next.scheduleId}
                  windowState={next.windowState}
                  inProgress={next.status === 'IN_PROGRESS'}
                />
              </div>
            </Hero>

            <div className="spaced">
              <InfoNote icon={(p) => <Icon {...p} name="help" />}>
                This works exactly like a real exam, so you can get used to it. Your examiner
                decides whether marks are shown.
              </InfoNote>
            </div>
          </>
        ) : (
          <>
            <div className="empty">
              {alreadySat
                ? 'You have already submitted your practice exam.'
                : 'No practice exam is open or coming up for you.'}
            </div>
            <InfoNote icon={(p) => <Icon {...p} name="help" />}>
              Ask your examination coordinator if you would like a practice exam.
            </InfoNote>
          </>
        )}
      </Card>
    </AppShell>
  );
}
