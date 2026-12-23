import 'server-only';
import type { SessionProfile } from '@/lib/contracts';
import { QUESTION_TYPE_LABELS, type QuestionType } from '@/lib/contracts';
import { AppShell } from '@/app/_components/app-shell';
import { createClient } from '@/lib/db/server';
import { listGradingQueue } from '@/lib/services/grading';
import {
  ActionLink,
  DataTable,
  InfoNote,
  StatCard,
  StatRow,
  StatusBadge,
  LearnMore,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { figure } from '@/app/_components/load-error';
import { EDITOR_BASE, consoleCrumb, type ConsoleKind } from './console';

/** Rows in the table. The tiles count everything. */
const QUEUE_ROWS = 100;

/**
 * Evaluation — the prototype's `evaluation()`, queue side.
 *
 * `head()`, four tiles, then the queue table. The reference puts one
 * candidate's script and the marking workspace side by side on this screen; in
 * this portal that IS the next screen — `{EDITOR_BASE}/grading/:id` — because a
 * marking workspace needs the answer, the rubric and a claim on the task, and
 * showing it beside a list would mean loading an artifact for a row nobody has
 * opened.
 *
 * ## Blind by construction
 *
 * Nothing on this page identifies a candidate, and that is not a decision taken
 * here: `grading_tasks` has no `user_id`, and a grader cannot join their way to
 * one because `attempts` admits only its owner and `app.can_watch_attempt()`,
 * whose `app.is_delivery_staff()` excludes the role. A marker sees a question, a
 * sitting and an answer.
 *
 * ## Who gets here
 *
 * The `grader` role lands in the examiner console (`ROUTE_GROUP_ROLES`, set in
 * Pass 0), and `app.can_grade_schedule()` decides which rows they see. An
 * examiner who set the paper sees its backlog too, because somebody has to be
 * able to tell whether a cohort can be released.
 */
export async function GradingScreen({
  profile,
  kind,
}: {
  profile: SessionProfile;
  kind: ConsoleKind;
}) {
  const supabase = await createClient();

  const tasks = () =>
    supabase.from('grading_tasks').select('attempt_item_id', { count: 'exact', head: true });

  const [outcome, waiting, disputed, marked, mine] = await Promise.all([
    listGradingQueue(supabase, { limit: QUEUE_ROWS, graderId: profile.id }),
    tasks().neq('status', 'graded'),
    tasks().eq('status', 'disputed'),
    tasks().eq('status', 'graded'),
    supabase
      .from('grader_marks')
      .select('id', { count: 'exact', head: true })
      .eq('grader_id', profile.id),
  ]);

  const rows = 'error' in outcome ? [] : outcome.rows;

  return (
    <AppShell
      title={kind === 'admin' ? 'Evaluation' : 'Answer evaluation'}
      subtitle="Questions a person must mark, alongside the marking rubric."
      profile={profile}
      breadcrumb={[consoleCrumb(kind)]}
    >
      {'error' in outcome ? (
        <p className="alert" role="alert">
          {outcome.error}
        </p>
      ) : null}

      <StatRow>
        <StatCard
          label="Waiting to be marked"
          value={figure(waiting)}
          caption="In your queue"
          tone="warn"
          icon={(p) => <Icon {...p} name="edit" />}
        />
        <StatCard
          label="Disputed"
          value={figure(disputed)}
          caption="Two markers disagree"
          tone={(disputed.count ?? 0) > 0 ? 'danger' : 'neutral'}
          icon={(p) => <Icon {...p} name="alert" />}
        />
        <StatCard
          label="Marked"
          value={figure(marked)}
          caption="Complete"
          tone="ok"
          icon={(p) => <Icon {...p} name="check" />}
        />
        <StatCard
          label="Marked by you"
          value={figure(mine)}
          caption="Your own marks"
          tone="purple"
          icon={(p) => <Icon {...p} name="user" />}
        />
      </StatRow>

      <div className="spaced">
        <DataTable
          title="Marking queue"
          head={['Sitting', 'Q', 'Type', 'Marks', 'Status', 'Marks recorded', '']}
          empty={'error' in outcome ? 'Could not be loaded.' : 'Nothing is waiting to be marked.'}
          data-testid="grading-queue-panel"
        >
          {rows.map((row) => (
            <tr
              key={row.attemptItemId}
              data-testid={`grading-row-${row.attemptItemId}`}
              data-status={row.status}
            >
              <td>{row.scheduleName || row.examTitle || 'Unnamed sitting'}</td>
              <td className="muted">{row.position}</td>
              <td>
                {QUESTION_TYPE_LABELS[row.questionType as QuestionType] ?? row.questionType}
              </td>
              <td className="muted">{row.maxMarks}</td>
              <td>
                <StatusBadge
                  variant={
                    row.status === 'disputed'
                      ? 'danger'
                      : row.status === 'graded'
                        ? 'success'
                        : 'warning'
                  }
                >
                  {row.status === 'in_review' ? 'being marked' : row.status}
                </StatusBadge>
              </td>
              <td className="muted">
                {row.marksRecorded} of {row.requiredMarks}
                {row.markedByMe ? ' · you have marked this' : ''}
              </td>
              <td>
                <ActionLink
                  href={`${EDITOR_BASE}/grading/${row.attemptItemId}`}
                  icon={(p) => <Icon {...p} name="edit" />}
                >
                  {row.markedByMe ? 'Review' : 'Mark'}
                </ActionLink>
              </td>
            </tr>
          ))}
        </DataTable>
        {rows.length === QUEUE_ROWS ? (
          <p className="muted small">
            Only the first {QUEUE_ROWS} are listed, unmarked answers first.
          </p>
        ) : null}
      </div>

      <div className="spaced">
        <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
          Marking is anonymous unless the exam says otherwise.
          <LearnMore>
            <p>
              If an exam uses double marking, two different people mark each answer. If their marks
              differ too much, the exam&rsquo;s own rule decides what happens.
            </p>
          </LearnMore>
        </InfoNote>
      </div>
    </AppShell>
  );
}
