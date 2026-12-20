import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { ConsoleShell } from '@/app/_components/console-shell';
import { createClient } from '@/lib/db/server';
import { QUESTION_TYPE_LABELS, type QuestionType } from '@/lib/contracts';
import { listGradingQueue } from '@/lib/services/grading';

export const metadata = { title: 'Marking · KU Exam360' };
export const dynamic = 'force-dynamic';

/**
 * The marking queue (Pass 8 — §12's `GET /grading/queue`).
 *
 * ## Blind by construction
 *
 * Nothing on this page identifies a candidate, and that is not a decision taken
 * here: `grading_tasks` has no `user_id`, and a grader cannot join their way to
 * one because `attempts` admits only its owner and `app.can_watch_attempt()`,
 * whose `app.is_delivery_staff()` excludes the role. A marker sees a question, a
 * schedule and an answer.
 *
 * ## Who gets here
 *
 * The `grader` role lands in the examiner console (`ROUTE_GROUP_ROLES`, set in
 * Pass 0), and `app.can_grade_schedule()` decides which rows they see. An
 * examiner who set the paper sees its backlog too, because somebody has to be
 * able to tell whether a cohort can be released.
 */
export default async function GradingQueuePage() {
  const profile = await requireGroup('examiner');
  const supabase = await createClient();

  const outcome = await listGradingQueue(supabase, {
    limit: 100,
    graderId: profile.id,
  });

  const rows = 'error' in outcome ? [] : outcome.rows;
  const waiting = rows.filter((row) => row.status !== 'graded');
  const disputed = rows.filter((row) => row.status === 'disputed');

  return (
    <ConsoleShell
      title="Marking"
      subtitle="Questions a person must mark. You are not shown whose work it is — marking here is blind unless an exam has switched that off."
      profile={profile}
    >
      {/* Counted from the rows already loaded — no second query for a tile. */}
      <div className="tiles">
        <div className="tile" data-tone="accent">
          <span className="tile-icon" aria-hidden="true">
            ✍
          </span>
          <span className="tile-value">{waiting.length}</span>
          <span className="tile-label">Waiting to be marked</span>
        </div>
        <div className="tile" data-tone={disputed.length > 0 ? 'warn' : undefined}>
          <span className="tile-icon" aria-hidden="true">
            ⚖
          </span>
          <span className="tile-value">{disputed.length}</span>
          <span className="tile-label">Disputed</span>
        </div>
        <div className="tile" data-tone="ok">
          <span className="tile-icon" aria-hidden="true">
            ✓
          </span>
          <span className="tile-value">{rows.length - waiting.length}</span>
          <span className="tile-label">Marked</span>
        </div>
      </div>

      {'error' in outcome ? (
        <p className="alert" role="alert">
          {outcome.error}
        </p>
      ) : null}

      <section className="card">
        <h2>
          Waiting <span className="pill">{waiting.length}</span>
          {disputed.length > 0 ? (
            <>
              {' '}
              <span className="pill" style={{ color: 'var(--danger)' }}>
                {disputed.length} disputed
              </span>
            </>
          ) : null}
        </h2>

        {rows.length === 0 ? (
          <p className="muted" data-testid="grading-empty">
            Nothing is waiting to be marked.
          </p>
        ) : (
          <div className="table-scroll">
            <table data-testid="grading-queue">
              <thead>
                <tr>
                  <th>Session</th>
                  <th>Q</th>
                  <th>Type</th>
                  <th>Marks</th>
                  <th>Status</th>
                  <th>Marks recorded</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.attemptItemId}
                    data-testid={`grading-row-${row.attemptItemId}`}
                    data-status={row.status}
                  >
                    <td>{row.scheduleName}</td>
                    <td className="muted">{row.position}</td>
                    <td>
                      <code>
                        {QUESTION_TYPE_LABELS[row.questionType as QuestionType] ??
                          row.questionType}
                      </code>
                    </td>
                    <td className="muted">{row.maxMarks}</td>
                    <td>
                      <span
                        className="flag-count"
                        data-tone={
                          row.status === 'disputed'
                            ? 'danger'
                            : row.status === 'graded'
                              ? 'clear'
                              : 'warn'
                        }
                      >
                        {row.status === 'in_review' ? 'being marked' : row.status}
                      </span>
                    </td>
                    <td className="muted">
                      {row.marksRecorded} of {row.requiredMarks}
                      {row.markedByMe ? ' · you have marked this' : ''}
                    </td>
                    <td>
                      <Link
                        className="btn btn-small"
                        href={`/examiner/grading/${row.attemptItemId}`}
                      >
                        {row.markedByMe ? 'Review' : 'Mark'}
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <p>
        <Link href="/examiner">← Examiner console</Link>
      </p>
    </ConsoleShell>
  );
}
