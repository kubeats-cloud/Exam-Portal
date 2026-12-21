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
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { EDITOR_BASE, consoleCrumb, type ConsoleKind } from './console';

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

  const outcome = await listGradingQueue(supabase, {
    limit: 100,
    graderId: profile.id,
  });

  const rows = 'error' in outcome ? [] : outcome.rows;
  const waiting = rows.filter((row) => row.status !== 'graded');
  const disputed = rows.filter((row) => row.status === 'disputed');
  const mine = rows.filter((row) => row.markedByMe);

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

      {/* Counted from the rows already loaded — no second query for a tile. */}
      <StatRow>
        <StatCard
          label="Waiting to be marked"
          value={String(waiting.length).padStart(2, '0')}
          caption="In your queue"
          tone="warn"
          icon={(p) => <Icon {...p} name="edit" />}
        />
        <StatCard
          label="Disputed"
          value={String(disputed.length).padStart(2, '0')}
          caption="Two markers disagree"
          tone={disputed.length > 0 ? 'danger' : 'neutral'}
          icon={(p) => <Icon {...p} name="alert" />}
        />
        <StatCard
          label="Marked"
          value={String(rows.length - waiting.length).padStart(2, '0')}
          caption="Complete"
          tone="ok"
          icon={(p) => <Icon {...p} name="check" />}
        />
        <StatCard
          label="Marked by you"
          value={String(mine.length).padStart(2, '0')}
          caption="Your own marks"
          tone="purple"
          icon={(p) => <Icon {...p} name="user" />}
        />
      </StatRow>

      <div className="spaced">
        <DataTable
          title="Marking queue"
          head={['Sitting', 'Q', 'Type', 'Marks', 'Status', 'Marks recorded', '']}
          empty="Nothing is waiting to be marked."
          data-testid="grading-queue-panel"
        >
          {rows.map((row) => (
            <tr
              key={row.attemptItemId}
              data-testid={`grading-row-${row.attemptItemId}`}
              data-status={row.status}
            >
              <td>{row.scheduleName}</td>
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
      </div>

      <div className="spaced">
        <InfoNote icon={(p) => <Icon {...p} name="lock" />}>
          Marking is blind unless an examination has switched that off: you are shown a question
          and an answer, not whose it is. That is a property of the schema rather than of this
          screen — the marking queue holds no candidate column, and the role cannot read one.
          Where an examination asks for double marking, two DISTINCT markers are required and a
          disagreement beyond the tolerance is resolved by the rule the paper set.
        </InfoNote>
      </div>
    </AppShell>
  );
}
