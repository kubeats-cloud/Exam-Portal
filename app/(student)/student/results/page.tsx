import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { listMyResults } from '@/lib/services/results';
import { formatMarks, inZone } from '@/app/_components/result-format';

export const metadata = { title: 'My results · Exam Portal' };
export const dynamic = 'force-dynamic';

/**
 * The portal's "My Results" (docs/BUILD-SPEC.md §11, second delivery channel).
 *
 * Only released results appear, and that is not this page's doing:
 * `get_my_results()` filters on `released_at`, and the `results_select_own`
 * policy says the same thing for any direct read. A held result is not rendered
 * as "hidden" — it simply is not in the list, because nothing about it has been
 * published yet.
 */
export default async function MyResultsPage() {
  const profile = await requireGroup('student');
  const supabase = await createClient();

  const outcome = await listMyResults(supabase);
  const results = 'error' in outcome ? [] : outcome.results;
  const error = 'error' in outcome ? outcome.error : null;

  return (
    <ConsoleShell title="My results" profile={profile}>
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      {results.length === 0 ? (
        <section className="card">
          <h2>Nothing published yet</h2>
          <p className="muted">
            A result appears here once it has been released. Submitting an exam does not publish a
            score — your examination office decides when marks go out, and most exams hold them
            until the sitting window has closed for everybody.
          </p>
          <p>
            <Link href="/student">← My exams</Link>
          </p>
        </section>
      ) : (
        <>
          <p className="muted">
            {results.length} released {results.length === 1 ? 'result' : 'results'}.
          </p>

          {results.map((result) => (
            <section className="card" key={result.attemptId} data-testid={`result-${result.attemptId}`}>
              <h2 style={{ marginBottom: '0.25rem' }}>{result.examTitle}</h2>
              <p className="muted" style={{ marginTop: 0 }}>
                {result.sessionName ? `${result.sessionName} · ` : ''}
                submitted {inZone(result.submittedAt, result.timezone)} ({result.timezone})
              </p>

              {result.total === null ? (
                <p className="muted">This exam does not publish a numeric score.</p>
              ) : (
                <p
                  style={{ fontSize: '1.6rem', fontWeight: 700, margin: '0.5rem 0' }}
                  data-testid="result-total"
                  data-total={result.total}
                >
                  {formatMarks(result.total)}
                  <span style={{ fontSize: '1rem', fontWeight: 400, color: 'var(--muted)' }}>
                    {' '}
                    / {formatMarks(result.maxTotal)}
                    {result.percent === null ? '' : ` · ${result.percent}%`}
                  </span>
                </p>
              )}

              <p>
                <Link href={`/student/results/${result.attemptId}`}>
                  Full breakdown{result.canReviewAnswers ? ' and answer review' : ''} →
                </Link>
              </p>
            </section>
          ))}

          <p>
            <Link href="/student">← My exams</Link>
          </p>
        </>
      )}
    </ConsoleShell>
  );
}
