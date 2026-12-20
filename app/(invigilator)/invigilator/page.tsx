import Link from 'next/link';
import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { ConsoleShell } from '@/app/_components/console-shell';

export const metadata = { title: 'Invigilator · KU Exam360' };
export const dynamic = 'force-dynamic';

/**
 * The invigilator's console: which sittings are happening, and a way into each.
 *
 * A Server Component that reads through RLS as the signed-in invigilator —
 * `schedules_select_staff` limits it to their own org — and decides nothing of
 * its own. The live board itself is the client component one level down.
 */
export default async function InvigilatorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('invigilator');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;

  const supabase = await createClient();

  // One clock reading for the whole render, taken outside it: this page is
  // force-dynamic, so reading a clock is legitimate, but doing it twice would
  // let the "open now" column disagree with the rows the query returned.
  const { nowIso, recentFloorIso } = windowBounds();

  const { data: schedules } = await supabase
    .from('schedules')
    .select('id, name, opens_at, closes_at, timezone, status, exam_version_id')
    .neq('status', 'cancelled')
    // A window that closed within the last day is still worth reaching: results
    // get queried, and a reopen is most often needed just after a sitting ends.
    .gte('closes_at', recentFloorIso)
    .order('opens_at')
    .limit(50);

  const rows = schedules ?? [];

  const openNow = rows.filter(
    (schedule) => schedule.opens_at <= nowIso && schedule.closes_at > nowIso,
  ).length;
  const upcoming = rows.filter((schedule) => schedule.opens_at > nowIso).length;

  return (
    <ConsoleShell
      title="Invigilator console"
      subtitle="Sittings open now, and those that opened or closed recently."
      profile={profile}
      denied={denied}
    >
      {/* Counted from the rows already fetched, against the one clock reading
          taken for this render — so the tiles cannot disagree with the table. */}
      <div className="tiles">
        <div className="tile" data-tone="accent">
          <span className="tile-icon" aria-hidden="true">
            ●
          </span>
          <span className="tile-value">{openNow}</span>
          <span className="tile-label">Open now</span>
        </div>
        <div className="tile" data-tone="info">
          <span className="tile-icon" aria-hidden="true">
            📅
          </span>
          <span className="tile-value">{upcoming}</span>
          <span className="tile-label">Scheduled</span>
        </div>
        <div className="tile">
          <span className="tile-icon" aria-hidden="true">
            🗂
          </span>
          <span className="tile-value">{rows.length}</span>
          <span className="tile-label">Sessions in view</span>
        </div>
      </div>

      <section className="card">
        <h2>Exam sessions</h2>

        {rows.length === 0 ? (
          <p className="muted">
            No sessions are open or recently closed. Scheduled sittings appear here from the
            moment they are created.
          </p>
        ) : (
          <div className="table-scroll">
            <table className="live-board">
              <thead>
                <tr>
                  <th scope="col">Session</th>
                  <th scope="col">Opens</th>
                  <th scope="col">Closes</th>
                  <th scope="col">State</th>
                  <th scope="col" />
                </tr>
              </thead>
              <tbody>
                {rows.map((schedule) => {
                  const open = schedule.opens_at <= nowIso && schedule.closes_at > nowIso;
                  return (
                    <tr key={schedule.id}>
                      <th scope="row">{schedule.name || 'Untitled session'}</th>
                      <td>{formatIn(schedule.opens_at, schedule.timezone)}</td>
                      <td>{formatIn(schedule.closes_at, schedule.timezone)}</td>
                      <td>
                        {open ? (
                          <strong style={{ color: 'var(--ok)' }}>Open now</strong>
                        ) : schedule.closes_at <= nowIso ? (
                          <span className="muted">Closed</span>
                        ) : (
                          <span className="muted">Scheduled</span>
                        )}
                      </td>
                      <td>
                        <Link
                          className="btn btn-small"
                          href={`/invigilator/schedules/${schedule.id}`}
                          data-testid={`watch-${schedule.id}`}
                        >
                          Watch
                        </Link>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </ConsoleShell>
  );
}

const RECENTLY_CLOSED_MS = 24 * 3600_000;

function windowBounds(): { nowIso: string; recentFloorIso: string } {
  const now = new Date();
  return {
    nowIso: now.toISOString(),
    recentFloorIso: new Date(now.getTime() - RECENTLY_CLOSED_MS).toISOString(),
  };
}

/** Rendered in the schedule's own timezone — the lab's clock, not the server's. */
function formatIn(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      dateStyle: 'medium',
      timeStyle: 'short',
    }).format(new Date(iso));
  } catch {
    return new Date(iso).toISOString();
  }
}
