import Link from 'next/link';
import { notFound } from 'next/navigation';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { Uuid } from '@/lib/contracts';
import { loadAttemptResult, loadAttemptReview } from '@/lib/services/results';
import { HeldResult, ReleasedResult } from '@/app/_components/result-view';
import { inZone } from '@/app/_components/result-format';
import { AnswerReview } from './answer-review';

export const metadata = { title: 'Result · Exam Portal' };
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
      <ConsoleShell title="Result" profile={profile}>
        <p className="alert" role="alert">
          {outcome.error}
        </p>
      </ConsoleShell>
    );
  }

  const view = outcome.view;

  if (!view.released) {
    return (
      <ConsoleShell title="Result" profile={profile}>
        <section className="card">
          <h2>Not published yet</h2>
          <HeldResult expectedAt={view.expectedAt} timezone="UTC" message={view.message} />
          <p className="muted">
            Reference <code>{view.reference}</code>
          </p>
        </section>
        <p>
          <Link href="/student/results">← My results</Link>
        </p>
      </ConsoleShell>
    );
  }

  const review = view.canReviewAnswers ? await loadAttemptReview(supabase, attemptId) : null;
  const reviewItems = review && !('error' in review) ? review.items : [];

  return (
    <ConsoleShell title={view.examTitle} profile={profile}>
      <section className="card">
        <p className="muted" style={{ marginTop: 0 }}>
          {view.sessionName ? `${view.sessionName} · ` : ''}
          submitted {inZone(view.submittedAt, view.timezone)} · released{' '}
          {inZone(view.releasedAt, view.timezone)} ({view.timezone})
        </p>

        <ReleasedResult result={view} />

        <p className="muted" style={{ marginBottom: 0 }}>
          Reference <code data-testid="result-reference">{view.reference}</code>
        </p>
      </section>

      {view.canReviewAnswers && reviewItems.length > 0 ? (
        <AnswerReview attemptId={attemptId} items={reviewItems} />
      ) : (
        <section className="card">
          <h2>Answer review</h2>
          <p className="muted" style={{ marginBottom: 0 }}>
            {view.canReviewAnswers
              ? 'The answer review could not be loaded for this paper.'
              : 'This exam does not publish correct answers.'}
          </p>
        </section>
      )}

      <p>
        <Link href="/student/results">← My results</Link>
      </p>
    </ConsoleShell>
  );
}
