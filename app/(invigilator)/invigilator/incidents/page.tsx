import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { AppShell } from '@/app/_components/app-shell';
import { ActionLink, Card, CellStack, DataTable, InfoNote, StatusBadge } from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { SittingPicker } from '../sitting-picker';
import { boardFor, listSittings, resolveSitting, timeIn } from '../_data';

export const metadata = { title: 'Incident review' };
export const dynamic = 'force-dynamic';

/** The event vocabulary, in words an invigilator would use in a report. */
const EVENT_LABEL: Record<string, string> = {
  visibility_hidden: 'Left the examination window',
  window_blur: 'Window focus lost',
  fullscreen_exit: 'Exited full screen',
  fullscreen_enter: 'Entered full screen',
  copy_attempt: 'Copy attempted',
  paste_attempt: 'Paste attempted',
  context_menu: 'Context menu opened',
  devtools_suspected: 'Developer tools suspected',
  session_conflict: 'Signed in from a second device',
  heartbeat_gap: 'Connection lost',
  suspended: 'Attempt suspended',
  reopened: 'Attempt reopened',
  paused: 'Attempt paused',
  resumed: 'Attempt resumed',
  extended: 'Time extended',
};

function eventLabel(type: string): string {
  return EVENT_LABEL[type] ?? type.replace(/_/gu, ' ');
}

/**
 * Incident review — the prototype's `incidents()`.
 *
 * One panel, five columns: Time · Candidate · Event · Status · (inspect). The
 * reference's own table.
 *
 * ## Counted and uncounted both appear
 *
 * The server decides which events count towards the warning limit (Pass 5: the
 * count is `count(*)` taken in the inserting transaction, and the browser has
 * no field for it). An invigilator reviewing an incident needs to see BOTH —
 * the uncounted ones are how you tell a flaky connection from a pattern — so
 * the table shows everything and says, per row, whether it counted and which
 * warning number it was.
 *
 * It decides nothing: the actions are on the live board, each of which
 * re-checks `app.can_invigilate_attempt()` in Postgres.
 */
export default async function IncidentsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('invigilator');
  const params = await searchParams;
  const requested = typeof params.schedule === 'string' ? params.schedule : undefined;

  // eslint-disable-next-line react-hooks/purity
  const nowMs = Date.now();
  const supabase = await createClient();

  const sittings = await listSittings(supabase, nowMs);
  const sitting = resolveSitting(sittings, requested);
  const board = sitting ? await boardFor(supabase, sitting.id) : null;

  const rows = board?.rows ?? [];
  const byAttempt = new Map(rows.map((row) => [row.attemptId, row]));

  /*
    The sitting's whole timeline in one query. RLS still applies — a staff
    member who may not watch these attempts gets nothing back — and the `.in()`
    is over ids the board already returned, so nothing is named here that the
    previous query did not already admit.
  */
  const { data: events } = rows.length
    ? await supabase
        .from('integrity_events')
        .select('id, attempt_id, type, counted, warning_number, server_ts')
        .in(
          'attempt_id',
          rows.map((row) => row.attemptId),
        )
        .order('id', { ascending: false })
        .limit(300)
    : { data: [] };

  const timezone = sitting?.timezone ?? 'UTC';

  return (
    <AppShell
      title="Incident review"
      subtitle="Review browser-integrity events with human oversight."
      profile={profile}
      breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
    >
      {sitting ? (
        <DataTable
          title={`Incident timeline · ${sitting.examTitle}`}
          aside={<SittingPicker sittings={sittings} current={sitting.id} />}
          head={['Time', 'Candidate', 'Event', 'Counted', '']}
          empty="No integrity event has been recorded for this sitting."
        >
          {(events ?? []).map((event) => {
            const row = byAttempt.get(event.attempt_id);
            return (
              <tr key={event.id}>
                <td>{timeIn(event.server_ts, timezone)}</td>
                <td>
                  <CellStack
                    primary={row?.fullName || row?.email || 'Candidate'}
                    secondary={row?.status.replace(/_/gu, ' ').toLowerCase()}
                  />
                </td>
                <td>{eventLabel(event.type)}</td>
                <td>
                  {event.counted ? (
                    <StatusBadge variant="warning">
                      Warning {event.warning_number ?? '—'}
                    </StatusBadge>
                  ) : (
                    <StatusBadge>Not counted</StatusBadge>
                  )}
                </td>
                <td>
                  <ActionLink
                    href={`/invigilator/attempts/${event.attempt_id}`}
                    icon={(p) => <Icon {...p} name="eye" />}
                  >
                    Inspect
                  </ActionLink>
                </td>
              </tr>
            );
          })}
        </DataTable>
      ) : (
        <Card title="Nothing to review">
          <p>No sitting is open or recently closed.</p>
        </Card>
      )}

      <div className="spaced">
        <InfoNote icon={(p) => <Icon {...p} name="shield" />}>
          A warning count is the server&rsquo;s, taken in the transaction that recorded the event —
          nothing a browser sends can change it. Related signals inside the policy&rsquo;s window
          are coalesced into one warning, so one alt-tab is one warning even though it fires two
          browser events. Network interruptions and accessibility tools are not misconduct: pause
          or extend the attempt from the live board rather than letting the limit decide.
        </InfoNote>
      </div>
    </AppShell>
  );
}
