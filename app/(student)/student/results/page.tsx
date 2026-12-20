import { requireGroup } from '@/lib/auth/guard';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { listMyResults } from '@/lib/services/results';
import { formatMarks, inZone } from '@/app/_components/result-format';
import {
  ActionLink,
  Card,
  CellStack,
  DataTable,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { ChartIcon, ClockIcon, EyeIcon, FileTextIcon } from '@/app/_components/icons';

export const metadata = { title: 'My results' };
export const dynamic = 'force-dynamic';

/**
 * The portal's "My Results" (docs/BUILD-SPEC.md §11, second delivery channel).
 *
 * Only released results appear, and that is not this page's doing:
 * `get_my_results()` filters on `released_at`, and the `results_select_own`
 * policy says the same thing for any direct read. A held result is not rendered
 * as "hidden" — it simply is not in the list, because nothing about it has been
 * published yet.
 *
 * Which is also why the "Results awaiting" figure the reference shows is NOT on
 * this page: the number of results being withheld is itself information about
 * them, and this page can only see the released ones. The three statistics here
 * are all computed from rows that are actually present.
 */
export default async function MyResultsPage() {
  const profile = await requireGroup('student');
  const supabase = await createClient();

  const outcome = await listMyResults(supabase);
  const results = 'error' in outcome ? [] : outcome.results;
  const error = 'error' in outcome ? outcome.error : null;

  const scored = results.filter((result) => result.percent !== null);
  const average = scored.length
    ? Math.round(scored.reduce((sum, result) => sum + (result.percent ?? 0), 0) / scored.length)
    : null;
  const reviewable = results.filter((result) => result.canReviewAnswers).length;

  return (
    <AppShell
      title="My results"
      subtitle="View published marks and examination scorecards."
      profile={profile}
      breadcrumb={[{ label: 'Dashboard', href: '/student' }]}
    >
      {error ? (
        <p className="alert" role="alert">
          {error}
        </p>
      ) : null}

      <StatRow>
        <StatCard
          label="Results published"
          value={String(results.length).padStart(2, '0')}
          caption="Released to you"
          tone="warn"
          icon={FileTextIcon}
        />
        <StatCard
          label="Average score"
          value={average === null ? '—' : `${average}%`}
          caption={scored.length ? `Across ${scored.length} scored papers` : 'No scored papers yet'}
          tone="ok"
          icon={ChartIcon}
        />
        <StatCard
          label="Answer review open"
          value={String(reviewable).padStart(2, '0')}
          caption="Papers you can read back"
          tone="purple"
          icon={EyeIcon}
        />
      </StatRow>

      {results.length === 0 ? (
        <Card title="Nothing published yet">
          <p>
            A result appears here once it has been released. Submitting an exam does not publish a
            score — your examination office decides when marks go out, and most exams hold them
            until the sitting window has closed for everybody.
          </p>
          <p className="btn-row" style={{ marginBottom: 0 }}>
            <ActionLink href="/student" icon={ClockIcon}>
              Back to my dashboard
            </ActionLink>
          </p>
        </Card>
      ) : (
        <DataTable
          title="Published results"
          head={['Examination', 'Score', 'Submitted', 'Status', '']}
        >
          {results.map((result) => (
            <tr key={result.attemptId} data-testid={`result-${result.attemptId}`}>
              <td>
                <CellStack primary={result.examTitle} secondary={result.sessionName || undefined} />
              </td>
              <td>
                {result.total === null ? (
                  <span className="muted">Not scored numerically</span>
                ) : (
                  <span data-testid="result-total" data-total={result.total}>
                    <strong>{formatMarks(result.total)}</strong> / {formatMarks(result.maxTotal)}
                    {result.percent === null ? '' : ` · ${result.percent}%`}
                  </span>
                )}
              </td>
              <td>
                {inZone(result.submittedAt, result.timezone)}
                <br />
                <span className="cell-secondary">{result.timezone}</span>
              </td>
              <td>
                {/*
                  Every row on this page is released — `get_my_results()` cannot
                  return one that is not — so the badge states a fact rather
                  than distinguishing these rows from held ones.
                */}
                <StatusBadge variant="success">Published</StatusBadge>
              </td>
              <td>
                <ActionLink href={`/student/results/${result.attemptId}`} icon={EyeIcon}>
                  Scorecard
                </ActionLink>
              </td>
            </tr>
          ))}
        </DataTable>
      )}
    </AppShell>
  );
}
