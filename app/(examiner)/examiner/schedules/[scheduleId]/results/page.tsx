import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { inZone } from '@/app/_components/result-format';
import { AppShell } from '@/app/_components/app-shell';
import { canAuthor, canOffer } from '@/app/_components/console-nav';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { scheduleResultsSummary } from '@/lib/services/results';
import { readScheduleAnalytics } from '@/lib/services/analytics';
import { loadGradingProgress } from '@/lib/services/grading';
import { ResultsConsole } from './results-console';
import { ScheduleExports } from './schedule-exports';

export const metadata = { title: 'Results' };
export const dynamic = 'force-dynamic';

/**
 * The staff results console for one schedule: how grading went, who is still
 * held, the release button, and the analytics.
 *
 * Analytics are READ from the cache here, never computed. If the cache is cold
 * this page's read marks it pending and the worker picks it up — so refreshing
 * the page cannot start a 120,000-row aggregation on a request thread
 * (docs/BUILD-SPEC.md §11: "generated async, cached, paginated").
 */
const RELEASE_WORDS: Record<string, string> = {
  immediate: 'as soon as a paper is marked',
  after_close: 'when the exam closes',
  manual: 'by staff',
};

export default async function ScheduleResultsPage({
  params,
  searchParams,
}: {
  params: Promise<{ scheduleId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('examiner');
  const { scheduleId } = await params;
  const query = await searchParams;

  if (!Uuid.safeParse(scheduleId).success) notFound();

  const supabase = await createClient();

  const { data: schedule } = await supabase
    .from('schedules')
    .select(
      `id, name, opens_at, closes_at, timezone, status,
       exam_versions!schedules_exam_version_id_fkey (
         exams!exam_versions_exam_id_fkey ( title )
       )`,
    )
    .eq('id', scheduleId)
    .maybeSingle();

  if (!schedule) notFound();

  const summaryOutcome = await scheduleResultsSummary(supabase, scheduleId);
  if ('error' in summaryOutcome) {
    return (
      <AppShell title="Results" profile={profile}>
        <p className="alert" role="alert">
          {summaryOutcome.error}
        </p>
      </AppShell>
    );
  }

  /*
    How much marking is outstanding.

    `GET /api/v1/grading/schedules/:id` has said in its own doc comment since
    Pass 8 that it is "read by the results console before it offers a release,
    so '12 papers are still being marked' is a sentence a staff member sees
    rather than a silently smaller number of released results" — and the console
    never read it. Released marks cannot be retracted, so the one screen with
    the release button is the one place that sentence has to appear.
  */
  const progressOutcome = await loadGradingProgress(supabase, scheduleId);

  const offset = Number(typeof query.offset === 'string' ? query.offset : '0') || 0;
  const analyticsOutcome = await readScheduleAnalytics(supabase, scheduleId, {
    kind: 'all',
    limit: '25',
    offset: String(Math.max(0, offset)),
  });

  const releaseWords = RELEASE_WORDS[summaryOutcome.summary.releasePolicy];

  const version = schedule.exam_versions as unknown as {
    exams: { title: string } | null;
  } | null;

  return (
    <AppShell
      title={version?.exams?.title ?? 'Exam'}
      subtitle={[schedule.name, 'marks, release and analytics'].filter(Boolean).join(' · ')}
      profile={profile}
      breadcrumb={[
        { label: 'Faculty overview', href: '/examiner' },
        { label: 'Schedules & batches', href: '/examiner/schedules' },
      ]}
      pageLabel="Results"
    >
      <p className="muted">
        Exam closes {inZone(schedule.closes_at, schedule.timezone)} ({schedule.timezone})
        {releaseWords ? ` · results are released ${releaseWords}` : ''}
      </p>

      <ResultsConsole
        scheduleId={scheduleId}
        summary={summaryOutcome.summary}
        canRelease={canAuthor(profile)}
        canMark={canOffer(profile, '/examiner/grading')}
        progress={'error' in progressOutcome ? null : progressOutcome.progress}
        analytics={'error' in analyticsOutcome ? null : analyticsOutcome.response}
        analyticsError={'error' in analyticsOutcome ? analyticsOutcome.error : null}
      />

      {/*
        Per-sitting exports (§E #10). Rendered from the SERVER using the summary
        this page already read, so whether the marksheet is offered is decided
        from the same figure the release button is decided from — a second fetch
        could let the two disagree.
      */}
      <ScheduleExports scheduleId={scheduleId} released={summaryOutcome.summary.released} />

    </AppShell>
  );
}
