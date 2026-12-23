import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { AppShell } from '@/app/_components/app-shell';
import {
  ActionLink,
  Card,
  CellStack,
  DataTable,
  ProgressBar,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { SittingPicker } from '../sitting-picker';
import { timeLeft } from '../board-format';
import { boardFor, listSittings, presenceLabel, resolveSitting, sessionStateOf } from '../_data';

export const metadata = { title: 'Candidate sessions' };
export const dynamic = 'force-dynamic';

/**
 * Candidate sessions — the prototype's `sessions()`.
 *
 * One panel: a search box over a table of every candidate in the sitting, with
 * their state, their warning count and a way in. The reference's own screen,
 * with two columns it could not have had — progress and time remaining — because
 * those are the two questions an invigilator is actually asked in a hall.
 *
 * Time remaining is the SERVER's `remainingSec`, not a browser countdown: the
 * server owns exam time (§1), and a board that computed it locally would drift
 * from the clock that actually ends the paper.
 *
 * It decides nothing. The five actions live on the live board, which re-checks
 * `app.can_invigilate_attempt()` in Postgres for each one.
 */
export default async function SessionsPage({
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

  const { sittings, error: sittingsError } = await listSittings(supabase, nowMs);
  const sitting = resolveSitting(sittings, requested);
  const { board, error: boardError } = sitting
    ? await boardFor(supabase, sitting.id)
    : { board: null, error: null };
  const loadError = sittingsError ?? boardError;
  const rows = board?.rows ?? [];

  return (
    <AppShell
      title="Candidate sessions"
      subtitle="Inspect active, flagged and completed examination attempts."
      profile={profile}
      breadcrumb={[{ label: 'Live overview', href: '/invigilator' }]}
    >
      {loadError ? (
        <>
          <p className="alert" role="alert">
            {loadError}
          </p>
          <SittingPicker sittings={sittings} current={sitting?.id ?? null} />
        </>
      ) : sitting ? (
        <DataTable
          title={`Session directory · ${sitting.examTitle}`}
          aside={<SittingPicker sittings={sittings} current={sitting.id} />}
          search="Search candidate name or email"
          head={['Candidate', 'State', 'Presence', 'Progress', 'Time left', 'Warnings', '']}
          empty="Nobody has been assigned to this sitting yet."
        >
          {rows.map((row) => {
            const state = sessionStateOf(row);
            const presence = presenceLabel(row.presence);
            return (
              <tr key={row.attemptId} data-testid={`session-row-${row.attemptId}`}>
                <td>
                  <CellStack primary={row.fullName || row.email} secondary={row.email} />
                </td>
                <td>
                  <StatusBadge variant={state.variant}>{state.label}</StatusBadge>
                </td>
                <td>
                  <span className="presence" style={{ color: `var(--${presenceToken(presence.variant)})` }}>
                    {presence.label}
                  </span>
                </td>
                <td style={{ minWidth: 140 }}>
                  <ProgressBar
                    value={row.answered}
                    max={row.totalItems || 1}
                    label={`${row.answered} of ${row.totalItems} answered`}
                  />
                  <small>
                    {row.answered} / {row.totalItems}
                  </small>
                </td>
                <td>
                  {row.remainingSec === null ? (
                    <span className="muted">—</span>
                  ) : (
                    timeLeft(row.remainingSec)
                  )}
                </td>
                <td>
                  {row.countedEvents} / {board?.maxWarnings ?? 0}
                </td>
                <td>
                  <ActionLink
                    href={`/invigilator/attempts/${row.attemptId}`}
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
        <Card title="Nothing to inspect">
          <p>No sitting is open or recently closed.</p>
        </Card>
      )}
    </AppShell>
  );
}

/** Presence colour, by the semantic token rather than a literal. */
function presenceToken(variant: 'success' | 'warning' | 'danger' | 'neutral'): string {
  return variant === 'success'
    ? 'green'
    : variant === 'warning'
      ? 'amber'
      : variant === 'danger'
        ? 'red'
        : 'muted';
}
