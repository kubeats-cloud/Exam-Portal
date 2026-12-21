import 'server-only';
import { ButtonLink, Card, InfoNote } from '@/app/_components/kit';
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
        <p className="muted">
          Three reports scoped to this sitting alone. Each is re-read from the database under your
          own permissions when you click it, so a file cannot contain a row this console could not
          show you — and no cache keeps a copy.
        </p>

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

        <InfoNote icon={(p) => <Icon {...p} name="shield" />} tone={released > 0 ? 'neutral' : 'warn'}>
          <p style={{ marginTop: 0 }}>
            <strong>The marksheet contains released marks only.</strong>{' '}
            {released > 0
              ? `${released} ${released === 1 ? 'result is' : 'results are'} released on this sitting and ` +
                'will appear. A result still held is absent from the file, not shown as a zero.'
              : 'Nothing is released on this sitting yet, so the export is refused rather than ' +
                'handing you a file of marks no candidate has been told. Release the results ' +
                'above, then export.'}{' '}
            Staff may read a held result on screen — somebody has to look at the marks before
            deciding to publish them — but a CSV is a copy that leaves the building, and an
            attempt still awaiting marking has no result row at all.
          </p>
          <p style={{ marginBottom: 0 }}>
            <strong>Candidate names appear only if your roles can read the directory.</strong>{' '}
            <code>profiles_select_org_admin</code> is the only policy that returns somebody
            else&rsquo;s profile, so an examiner&rsquo;s file carries candidate IDs with the name
            column empty. It is left empty rather than filled with the ID, which would be a
            heading telling you something untrue. <strong>Attendance</strong> lists every assigned
            candidate — somebody who never opened the paper appears as{' '}
            <code>ASSIGNED_NO_ATTEMPT</code>, not as absent, because whether they were in the hall
            is an invigilator&rsquo;s observation and this file cannot know it.
          </p>
        </InfoNote>
      </Card>
    </div>
  );
}
