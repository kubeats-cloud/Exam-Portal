import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { loadAttemptResult, loadAttemptReview } from '@/lib/services/results';
import { HeldResult, ReleasedResult } from '@/app/_components/result-view';
import { inZone } from '@/app/_components/result-format';
import { AnswerReview } from './answer-review';
import { ActionLink, Card } from '@/app/_components/kit';
import { ChevronRightIcon } from '@/app/_components/icons';

/** The trail every state of this page shares. */
const CRUMB = [
  { label: 'Dashboard', href: '/student' },
  { label: 'My results', href: '/student/results' },
];

export const metadata = { title: 'Result' };
export const dynamic = 'force-dynamic';

/**
 * One result in full: score, section breakdown, and — only when the exam allows
 * it and no sitting is still open — the answer review.
 *
 * The review is fetched here rather than behind a button because the decision is
 * already made server-side: `canReviewAnswers` comes from the same SQL that
 * would refuse the data. If the flag is false there is nothing to ask for, and
 * if it is true the data is already permitted. A client toggle would add a third
 * place for the rule to live.
 */
export default async function ResultPage({
  params,
}: {
  params: Promise<{ attemptId: string }>;
}) {
  const profile = await requireGroup('student');
  const { attemptId } = await params;

  if (!Uuid.safeParse(attemptId).success) notFound();

  const supabase = await createClient();
  const outcome = await loadAttemptResult(supabase, attemptId);

  // RLS hides another candidate's attempt, so "not found" is also "not yours".
  if ('error' in outcome) {
    if (outcome.status === 404 || outcome.status === 403) notFound();
    return (
      <AppShell title="Result" profile={profile} breadcrumb={CRUMB}>
        <p className="alert" role="alert">
          {outcome.error}
        </p>
      </AppShell>
    );
  }

  const view = outcome.view;

  if (!view.released) {
    return (
      <AppShell
        title="Result"
        subtitle="This scorecard has not been released yet."
        profile={profile}
        breadcrumb={CRUMB}
      >
        <Card title="Not published yet">
          <HeldResult expectedAt={view.expectedAt} timezone="UTC" message={view.message} />
          <p className="muted">
            Reference <code>{view.reference}</code>
          </p>
          <ActionLink href="/student/results" icon={ChevronRightIcon}>
            Back to my results
          </ActionLink>
        </Card>
      </AppShell>
    );
  }

  const review = view.canReviewAnswers ? await loadAttemptReview(supabase, attemptId) : null;
  const reviewItems = review && !('error' in review) ? review.items : [];

  return (
    <AppShell
      title={view.examTitle}
      subtitle={`${view.sessionName ? `${view.sessionName} · ` : ''}submitted ${inZone(view.submittedAt, view.timezone)} · released ${inZone(view.releasedAt, view.timezone)} (${view.timezone})`}
      profile={profile}
      breadcrumb={CRUMB}
    >
      <Card title="Scorecard">
        <ReleasedResult result={view} />

        <p className="muted" style={{ marginBottom: 0 }}>
          Reference <code data-testid="result-reference">{view.reference}</code>
        </p>
      </Card>

      {view.canReviewAnswers && reviewItems.length > 0 ? (
        <AnswerReview attemptId={attemptId} items={reviewItems} />
      ) : (
        <Card title="Answer review">
          <p className="muted" style={{ marginBottom: 0 }}>
            {view.canReviewAnswers
              ? 'The answer review could not be loaded for this paper.'
              : 'This exam does not publish correct answers.'}
          </p>
        </Card>
      )}

      <ActionLink href="/student/results" icon={ChevronRightIcon}>
        Back to my results
      </ActionLink>
    </AppShell>
  );
}
