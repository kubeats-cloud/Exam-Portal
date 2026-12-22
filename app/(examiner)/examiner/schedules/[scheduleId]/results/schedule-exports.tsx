import 'server-only';
import { Card, InfoNote, LearnMore } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { ExportButtons } from './export-buttons';

/**
 * The three per-sitting exports (parity backlog §E #10).
 *
 * The file is still built by the server route under the caller's own
 * permissions; `ExportButtons` only decides what happens to the ANSWER. A plain
 * link put a refusal on a blank page as raw JSON.
 *
 * The marksheet stays pressable before release, and says why it refuses: hiding
 * it would leave somebody hunting for a marksheet that exists. The route's
 * refusal is the authority; this is only how it is shown.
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

        <ExportButtons
          items={[
            { href: `${base}/attendance.csv`, label: 'Attendance', icon: 'users', testId: 'export-attendance' },
            released > 0
              ? { href: `${base}/marksheet.csv`, label: 'Marksheet', icon: 'chart', testId: 'export-marksheet' }
              : {
                  href: `${base}/marksheet.csv`,
                  label: 'Marksheet — not released',
                  icon: 'lock',
                  testId: 'export-marksheet',
                  quiet: true,
                },
            { href: `${base}/incidents.csv`, label: 'Incidents', icon: 'alert', testId: 'export-incidents' },
          ]}
        />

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
