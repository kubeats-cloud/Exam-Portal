import 'server-only';
import { ButtonLink, Card, InfoNote, LearnMore } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';

/**
 * The three per-sitting exports (parity backlog §E #10).
 *
 * A Server Component with three links in it. There is no client state to hold:
 * each one is a `GET` that re-reads under the caller's own permissions, which
 * is the rule the prototype port established for every export in this portal —
 * a file built in the browser from a page's props drifts from the database the
 * moment anything changes.
 *
 * ## Why the marksheet is still a LINK when nothing is released
 *
 * It is rendered as a disabled-looking secondary with the reason beside it, and
 * the route refuses with the same sentence. Both halves on purpose: hiding the
 * button would leave somebody hunting for a marksheet that exists, and offering
 * it without the sentence would make the refusal look like a fault. The route's
 * refusal is the authority — this is which buttons to explain, not who may
 * press them.
 */
export function ScheduleExports({
  scheduleId,
  released,
}: {
  scheduleId: string;
  /** Released results on this sitting, from the summary the page already read. */
  released: number;
}) {
  const base = `/api/v1/schedules/${scheduleId}/exports`;

  return (
    <div className="spaced">
      <Card title="Export this sitting">
        <p className="muted">Download reports for this exam sitting.</p>

        <div className="row wrap spaced">
          <ButtonLink
            href={`${base}/attendance.csv`}
            variant="secondary"
            icon={(p) => <Icon {...p} name="users" />}
            prefetch={false}
            data-testid="export-attendance"
          >
            Attendance
          </ButtonLink>

          {released > 0 ? (
            <ButtonLink
              href={`${base}/marksheet.csv`}
              variant="secondary"
              icon={(p) => <Icon {...p} name="chart" />}
              prefetch={false}
              data-testid="export-marksheet"
            >
              Marksheet
            </ButtonLink>
          ) : (
            <ButtonLink
              href={`${base}/marksheet.csv`}
              variant="ghost"
              icon={(p) => <Icon {...p} name="lock" />}
              prefetch={false}
              data-testid="export-marksheet"
              title="Results have not been released for this sitting"
            >
              Marksheet — not released
            </ButtonLink>
          )}

          <ButtonLink
            href={`${base}/incidents.csv`}
            variant="secondary"
            icon={(p) => <Icon {...p} name="alert" />}
            prefetch={false}
            data-testid="export-incidents"
          >
            Incidents
          </ButtonLink>
        </div>

        <InfoNote
          icon={(p) => <Icon {...p} name="shield" />}
          tone={released > 0 ? 'neutral' : 'warn'}
        >
          {released > 0
            ? `The marksheet includes ${released} released ${released === 1 ? 'result' : 'results'}. Held results are left out.`
            : 'Release the results first to download the marksheet.'}
          <LearnMore>
            <p>
              Papers still waiting to be marked are not in the marksheet. Attendance lists everyone
              assigned; <code>ASSIGNED_NO_ATTEMPT</code> means they never opened the paper.
            </p>
            <p>
              Candidate names appear only for administrators. Other staff see candidate IDs with the
              name left blank.
            </p>
          </LearnMore>
        </InfoNote>
      </Card>
    </div>
  );
}
