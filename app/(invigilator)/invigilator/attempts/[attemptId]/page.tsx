import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { loadAttemptCaptures } from '@/lib/services/proctoring';
import { listIntegrityEvents } from '@/lib/services/integrity';
import { AppShell } from '@/app/_components/app-shell';
import { CapturePanel } from './capture-panel';

export const metadata = {
  title: 'Identity check',
  robots: { index: false, follow: false },
};
export const dynamic = 'force-dynamic';

/**
 * One candidate's proctoring record (docs/BUILD-SPEC.md §15.1 — Pass 9).
 *
 * §15.1 asks for the captures to be "shown on the invigilator dashboard for
 * manual verification" and the stills to be "surfaced to the invigilator/review
 * queue with any flags". That is a per-ATTEMPT view: the live board is a cohort
 * at a glance, and a photograph is something you look at one candidate at a
 * time.
 *
 * Server-rendered first, like the live board, so an invigilator opening this
 * mid-exam is not looking at a spinner. The page authorises through the route
 * group and then through `app.can_view_captures()` in Postgres — a reviewer
 * reaches it and sees everything; only `app.can_invigilate_attempt()` can act.
 */
export default async function AttemptProctoringPage({
  params,
}: {
  params: Promise<{ attemptId: string }>;
}) {
  const profile = await requireGroup('invigilator');
  const { attemptId } = await params;

  if (!Uuid.safeParse(attemptId).success) notFound();

  const supabase = await createClient();

  const captures = await loadAttemptCaptures(supabase, attemptId);
  // RLS hides another org's attempt, so "not found" is also "not yours".
  if ('error' in captures) {
    if (captures.status === 404 || captures.status === 403) notFound();
    return (
      <AppShell
        title="Proctoring record"
        profile={profile}
        breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
      >
        <p className="alert" role="alert">
          This record could not be loaded. Reload the page to try again.
        </p>
      </AppShell>
    );
  }

  /**
   * The candidate's name is read separately and deliberately.
   *
   * `get_attempt_captures()` returns no identity at all — it is written so that
   * holding an attempt id tells you nothing about whose it is, which is what
   * keeps the grading role (Pass 8) out. An invigilator legitimately may know,
   * so the page asks `attempts` directly and RLS answers: it admits the owner
   * and `app.can_watch_attempt()`, and nobody else.
   */
  const { data: attempt } = await supabase
    .from('attempts')
    .select('id, user_id, schedule_id, status, submit_reason, started_at')
    .eq('id', attemptId)
    .maybeSingle();

  /**
   * `profiles` holds the name; the EMAIL lives in `auth.users`, which only
   * `schedule_live_view()` reaches (and which Pass 5 had to cast explicitly).
   * The name is what an invigilator standing in a hall needs, so this page asks
   * for that and nothing more — the minimisation rule applies to staff screens
   * too, and the live board already carries the email for anyone who needs it.
   */
  const { data: candidate } = attempt?.user_id
    ? await supabase
        .from('profiles')
        .select('full_name')
        .eq('id', attempt.user_id)
        .maybeSingle()
    : { data: null };

  const { data: schedule } = attempt?.schedule_id
    ? await supabase
        .from('schedules')
        .select('id, name, timezone')
        .eq('id', attempt.schedule_id)
        .maybeSingle()
    : { data: null };

  // The surrounding timeline, so a still can be read next to what happened.
  const events = await listIntegrityEvents(supabase, attemptId, 200);

  return (
    <AppShell
      title={candidate?.full_name || 'Candidate'}
      subtitle={schedule?.name ? `${schedule.name} · proctoring record` : 'Proctoring record'}
      profile={profile}
      breadcrumb={
        schedule
          ? [
              { label: 'Live overview', href: '/invigilator' },
              { label: schedule.name, href: `/invigilator/schedules/${schedule.id}` },
            ]
          : [{ label: 'Live overview', href: '/invigilator' }]
      }
      pageLabel="Identity & captures"
    >

      <CapturePanel
        attemptId={attemptId}
        candidateName={candidate?.full_name || 'this candidate'}
        attemptStatus={attempt?.status ?? 'PRECREATED'}
        timezone={schedule?.timezone ?? 'UTC'}
        initial={captures.view}
        events={'error' in events ? [] : events.events}
        eventsFailed={'error' in events}
      />
    </AppShell>
  );
}
