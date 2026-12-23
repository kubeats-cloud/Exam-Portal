import { requireGroup } from '@/lib/auth/guard';
import { createClient } from '@/lib/db/server';
import { AppShell } from '@/app/_components/app-shell';
import {
  ActionLink,
  ButtonLink,
  Card,
  CellStack,
  DataTable,
  EventItem,
  StatCard,
  StatRow,
  StatusBadge,
} from '@/app/_components/kit';
import { Icon } from '@/app/_components/icons';
import { SittingPicker } from './sitting-picker';
import { eventLabel, submittedCount } from './board-format';
import {
  boardFor,
  listSittings,
  presenceLabel,
  resolveSitting,
  sessionStateOf,
  timeIn,
} from './_data';

export const metadata = { title: 'Live overview' };
export const dynamic = 'force-dynamic';

/**
 * Live overview — the prototype's `proctor()`.
 *
 * Four tiles (Active · Flagged · Suspended · Submitted), then a split: the
 * candidate cards with the sitting picker in the panel head, and the recent
 * integrity events beside them. The reference's own layout.
 *
 * Every figure comes from `schedule_live_view()`, which is the same function the
 * live board polls — so this page and the board it links to cannot disagree
 * about how many candidates are flagged.
 *
 * It decides nothing. The actions are on the board one level down, each of
 * which re-checks `app.can_invigilate_attempt()` in Postgres.
 */
export default async function InvigilatorPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const profile = await requireGroup('invigilator');
  const params = await searchParams;
  const denied = typeof params.denied === 'string' ? params.denied : undefined;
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
  const counts = board?.counts;

  /*
    The events rail. The board carries each candidate's LAST counted event,
    which is what an invigilator scanning a hall needs — "who most recently did
    something" — without a second query per candidate.
  */
  const recent = rows
    .filter((row) => row.lastEventAt)
    .sort((a, b) => (a.lastEventAt! < b.lastEventAt! ? 1 : -1))
    .slice(0, 6);

  return (
    <AppShell
      title="Live proctoring centre"
      subtitle="Monitor candidate session states and prioritise integrity incidents."
      profile={profile}
      denied={denied}
      pageLabel="Live overview"
      actions={
        <>
          {sitting ? (
            <ButtonLink
              href={`/invigilator/schedules/${sitting.id}`}
              variant="primary"
              icon={(p) => <Icon {...p} name="monitor" />}
            >
              Open live board
            </ButtonLink>
          ) : null}
          <ButtonLink
            href={`/invigilator/incidents${sitting ? `?schedule=${sitting.id}` : ''}`}
            variant="secondary"
            icon={(p) => <Icon {...p} name="alert" />}
          >
            Incident review
          </ButtonLink>
        </>
      }
    >
      {loadError ? (
        <>
          <p className="alert" role="alert">
            {loadError}
          </p>
          <SittingPicker sittings={sittings} current={sitting?.id ?? null} />
        </>
      ) : sittings.length === 0 ? (
        <Card title="Nothing to watch">
          <p>No exam is open or recently closed. Scheduled exams appear here.</p>
        </Card>
      ) : (
        <>
          <StatRow>
            <StatCard
              label="Active sessions"
              value={String(counts?.inProgress ?? 0).padStart(2, '0')}
              caption="Candidates writing now"
              tone="ok"
              icon={(p) => <Icon {...p} name="monitor" />}
            />
            <StatCard
              label="Flagged"
              value={String(counts?.flaggedForIntegrity ?? 0).padStart(2, '0')}
              caption="Carrying counted warnings"
              tone="warn"
              icon={(p) => <Icon {...p} name="alert" />}
            />
            <StatCard
              label="Suspended"
              value={String(counts?.suspended ?? 0).padStart(2, '0')}
              caption="Pending review"
              tone="danger"
              icon={(p) => <Icon {...p} name="shield" />}
            />
            <StatCard
              label="Submitted"
              value={String(submittedCount(rows)).padStart(2, '0')}
              caption="Finalised attempts"
              tone="ok"
              icon={(p) => <Icon {...p} name="check" />}
            />
          </StatRow>

          <div className="grid split spaced">
            <Card
              title="Candidate sessions"
              aside={<SittingPicker sittings={sittings} current={sitting?.id ?? null} />}
            >
              {rows.length === 0 ? (
                <div className="empty">Nobody has been assigned to this sitting yet.</div>
              ) : (
                <div className="grid g3">
                  {rows.map((row) => {
                    const state = sessionStateOf(row);
                    const presence = presenceLabel(row.presence);
                    return (
                      <a
                        className="panel"
                        style={{ padding: 11, textAlign: 'left' }}
                        href={`/invigilator/attempts/${row.attemptId}`}
                        key={row.attemptId}
                        data-testid={`session-${row.attemptId}`}
                      >
                        <div className="sample-profile">
                          <Icon name="user" size={40} />
                          <small>{presence.label}</small>
                        </div>
                        <div className="row between spaced" style={{ marginTop: 10 }}>
                          <b>{row.fullName || row.email}</b>
                        </div>
                        <small>
                          {row.answered} / {row.totalItems} answered
                        </small>
                        <div className="row between" style={{ marginTop: 7 }}>
                          <StatusBadge variant={state.variant}>{state.label}</StatusBadge>
                          <small>
                            {row.countedEvents} / {board?.maxWarnings ?? 0} warnings
                          </small>
                        </div>
                      </a>
                    );
                  })}
                </div>
              )}
            </Card>

            <Card
              title="Recent integrity events"
              aside={
                <ActionLink
                  href={`/invigilator/incidents${sitting ? `?schedule=${sitting.id}` : ''}`}
                >
                  All incidents
                </ActionLink>
              }
            >
              {recent.length === 0 ? (
                <div className="empty">No integrity event has been recorded.</div>
              ) : (
                recent.map((row) => {
                  const state = sessionStateOf(row);
                  return (
                    <EventItem
                      key={row.attemptId}
                      tone={state.variant === 'danger' ? 'danger' : 'warn'}
                      title={row.fullName || row.email}
                      detail={row.lastEventType ? eventLabel(row.lastEventType) : 'Integrity event'}
                      time={
                        row.lastEventAt && sitting
                          ? timeIn(row.lastEventAt, sitting.timezone)
                          : undefined
                      }
                    >
                      <StatusBadge variant={state.variant}>{state.label}</StatusBadge>
                    </EventItem>
                  );
                })
              )}
            </Card>
          </div>

          <div className="spaced">
            <DataTable
              title="Sittings"
              head={['Sitting', 'Examination', 'Opens', 'Closes', 'State', '']}
              empty="Nothing scheduled."
            >
              {sittings.map((row) => (
                <tr key={row.id}>
                  <td>
                    <CellStack primary={row.name} secondary={row.timezone} />
                  </td>
                  <td>{row.examTitle}</td>
                  <td>{row.opensLabel}</td>
                  <td>{row.closesLabel}</td>
                  <td>
                    {row.state === 'open' ? (
                      <StatusBadge variant="danger" dot>
                        Open now
                      </StatusBadge>
                    ) : row.state === 'closed' ? (
                      <StatusBadge>Closed</StatusBadge>
                    ) : (
                      <StatusBadge variant="success">Scheduled</StatusBadge>
                    )}
                  </td>
                  <td>
                    <ActionLink
                      href={`/invigilator/schedules/${row.id}`}
                      icon={(p) => <Icon {...p} name="monitor" />}
                      data-testid={`watch-${row.id}`}
                    >
                      Watch
                    </ActionLink>
                  </td>
                </tr>
              ))}
            </DataTable>
          </div>
        </>
      )}
    </AppShell>
  );
}
