'use client';

import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { formatRemaining } from '@/lib/engine';
import type { LiveAttemptRow, LiveBoardView } from '@/lib/contracts';

/**
 * The invigilator's live board and its five actions (docs/BUILD-SPEC.md §12).
 *
 * Presentation and polling. It decides nothing: each endpoint re-checks
 * `app.can_invigilate_attempt()` in Postgres and writes `invigilator_actions`,
 * `audit_log` and an `integrity_events` row in the same transaction as the
 * change — so a button this component renders for the wrong person still does
 * nothing when pressed.
 *
 * ## Why a poll and not a socket
 *
 * §12 writes `GET /schedules/:id/live (WS)` and the Pass 5 brief allows either.
 * The app is a Next.js route handler on a Node host with no socket server of its
 * own; Supabase Realtime would mean exposing these tables to a channel and
 * re-deriving the authority check somewhere else; and the underlying data moves
 * on a 30-second candidate heartbeat. A five-second poll of one indexed query is
 * less machinery for the same freshness, and it degrades to "a few seconds
 * stale" rather than "silently disconnected" — which on exam day is the better
 * failure.
 */

const POLL_MS = 5_000;

export function LiveBoard({
  scheduleId,
  initial,
}: {
  scheduleId: string;
  initial: LiveBoardView;
}) {
  const [board, setBoard] = useState<LiveBoardView>(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<{ row: LiveAttemptRow; action: Action } | null>(null);
  const [reason, setReason] = useState('');
  const [minutes, setMinutes] = useState(10);
  const [live, setLive] = useState(true);

  const inFlight = useRef(false);

  const refresh = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    try {
      const response = await fetch(`/api/v1/schedules/${scheduleId}/live`, {
        cache: 'no-store',
      });
      if (!response.ok) return;
      setBoard((await response.json()) as LiveBoardView);
    } catch {
      // A missed poll shows slightly older numbers; the next one corrects it.
    } finally {
      inFlight.current = false;
    }
  }, [scheduleId]);

  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [live, refresh]);

  const act = useCallback(
    async (row: LiveAttemptRow, action: Action, body: Record<string, unknown>) => {
      setBusy(`${row.attemptId}:${action}`);
      setError(null);
      setMessage(null);

      try {
        const response = await fetch(`/api/v1/attempts/${row.attemptId}/${action}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const payload: unknown = await response.json().catch(() => ({}));

        if (!response.ok) {
          setError(
            typeof payload === 'object' && payload !== null && 'error' in payload
              ? String((payload as { error: unknown }).error)
              : `Could not ${action} this exam`,
          );
          return;
        }

        setMessage(`${LABEL[action]} — ${row.fullName || row.email}.`);
        setPending(null);
        setReason('');
        await refresh();
      } catch {
        setError(`Network error. Nothing was changed for ${row.fullName || row.email}.`);
      } finally {
        setBusy(null);
      }
    },
    [refresh],
  );

  const counts = board.counts;

  return (
    <>
      {error ? (
        <p className="alert" role="alert" data-testid="live-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p
          className="alert"
          role="status"
          style={{ borderColor: 'var(--ok)' }}
          data-testid="live-message"
        >
          {message}
        </p>
      ) : null}

      <section className="panel">
        <div className="panel-head">
          <h2>{board.examTitle || 'Exam'}</h2>
          <span className="badge gray">{board.scheduleName}</span>
        </div>
        <div className="tiles">
          <Stat label="Candidates" value={counts.total} />
          <Stat label="Sitting" value={counts.inProgress} />
          <Stat label="Not started" value={counts.notStarted} />
          <Stat
            label="Paused"
            value={counts.paused}
            tone={counts.paused > 0 ? 'var(--warn)' : undefined}
          />
          <Stat label="Submitted" value={counts.submitted} tone="var(--ok)" />
          <Stat
            label="Suspended"
            value={counts.suspended}
            tone={counts.suspended > 0 ? 'var(--danger)' : undefined}
          />
          <Stat
            label="Integrity flags"
            value={counts.flaggedForIntegrity}
            tone={counts.flaggedForIntegrity > 0 ? 'var(--warn)' : undefined}
          />
          <Stat
            label="Lost connection"
            value={counts.offline}
            tone={counts.offline > 0 ? 'var(--danger)' : undefined}
          />
          {/*
            Pass 9. Four proctoring numbers, shown only on an exam that proctors —
            and they are four because they are four different jobs: photographs to
            look at, candidates whose camera is not working, a rejection to
            resolve, and who is sitting the non-camera alternative.
          */}
          {board.proctoring.identityCheck ? (
            <>
              <Stat
                label="ID to check"
                value={counts.identityPending}
                tone={counts.identityPending > 0 ? 'var(--warn)' : undefined}
              />
              <Stat
                label="ID outstanding"
                value={counts.identityOutstanding}
                tone={counts.identityOutstanding > 0 ? 'var(--warn)' : undefined}
              />
              <Stat
                label="ID rejected"
                value={counts.identityRejected}
                tone={counts.identityRejected > 0 ? 'var(--danger)' : undefined}
              />
              <Stat label="Declined camera" value={counts.identityDeclined} />
            </>
          ) : null}
        </div>

        <p className="small spaced" style={{ marginBottom: 0 }}>
          {board.integrityTier === 'T1' ? (
            <>
              Integrity tier <strong>T1</strong> · {board.maxWarnings} warning
              {board.maxWarnings === 1 ? '' : 's'} allowed before an exam is suspended ·{' '}
            </>
          ) : (
            <>
              Integrity tier <strong>T0</strong> · signals are recorded but never counted ·{' '}
            </>
          )}
          {board.proctoring.identityCheck ? (
            <>
              Identity check <strong>on</strong>
              {board.proctoring.liveSnapshots
                ? ` · stills every ${Math.round((board.proctoring.snapshotIntervalSec ?? 0) / 60)} min`
                : ' · no stills'}{' '}
              · captures kept {board.proctoring.retentionDays} days ·{' '}
            </>
          ) : null}
          <label style={{ display: 'inline-flex', gap: '0.35rem', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={live}
              onChange={(event) => setLive(event.target.checked)}
              style={{ width: 'auto', minHeight: 'auto' }}
              data-testid="live-toggle"
            />
            updating every {POLL_MS / 1000}s
          </label>{' '}
          ·{' '}
          <button className="btn outline btn-small" type="button" onClick={() => void refresh()}>
            Refresh now
          </button>
        </p>
      </section>

      <section className="panel">
        <div className="panel-head">
          <h2>Candidates</h2>
          <span className="badge gray">{board.rows.length} assigned</span>
        </div>

        {board.rows.length === 0 ? (
          <div className="empty">Nobody is assigned to this session yet.</div>
        ) : (
          <div className="table-wrap">
            <table className="table" data-testid="live-table">
              <thead>
                <tr>
                  <th scope="col">Candidate</th>
                  <th scope="col">Presence</th>
                  <th scope="col">State</th>
                  <th scope="col">Progress</th>
                  <th scope="col">Time left</th>
                  {board.proctoring.identityCheck ? <th scope="col">Identity</th> : null}
                  <th scope="col">Flags</th>
                  <th scope="col">Actions</th>
                </tr>
              </thead>
              <tbody>
                {board.rows.map((row) => (
                  <Row
                    key={row.attemptId}
                    row={row}
                    maxWarnings={board.maxWarnings}
                    showIdentity={board.proctoring.identityCheck}
                    busy={busy}
                    onAct={(action) => {
                      setError(null);
                      setMessage(null);
                      setPending({ row, action });
                      setReason('');
                      setMinutes(10);
                    }}
                  />
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {pending ? (
        <ConfirmAction
          row={pending.row}
          action={pending.action}
          reason={reason}
          minutes={minutes}
          busy={busy !== null}
          onReason={setReason}
          onMinutes={setMinutes}
          onCancel={() => setPending(null)}
          onConfirm={() => {
            const { row, action } = pending;
            const body: Record<string, unknown> = { reason };
            if (action === 'extend') body.extraSec = Math.max(1, Math.round(minutes * 60));
            if (action === 'reopen') body.allowanceSec = Math.max(1, Math.round(minutes * 60));
            void act(row, action, body);
          }}
        />
      ) : null}
    </>
  );
}

type Action = 'pause' | 'resume' | 'extend' | 'reopen' | 'unlock';

const LABEL: Record<Action, string> = {
  pause: 'Paused',
  resume: 'Resumed',
  extend: 'Extended',
  reopen: 'Reopened',
  unlock: 'Sign-in unlocked',
};

const PRESENCE_LABEL: Record<LiveAttemptRow['presence'], string> = {
  online: 'Online',
  slow: 'Slow',
  stale: 'Lost',
  never_seen: 'Not seen',
};

function Row({
  row,
  maxWarnings,
  showIdentity,
  busy,
  onAct,
}: {
  row: LiveAttemptRow;
  maxWarnings: number;
  showIdentity: boolean;
  busy: string | null;
  onAct: (action: Action) => void;
}) {
  const sitting = row.status === 'IN_PROGRESS';
  const finished = row.status === 'SUBMITTED' || row.status === 'AUTO_SUBMITTED';
  const suspended = row.submitReason === 'integrity_suspended';
  const flagTone =
    row.countedEvents === 0 ? 'clear' : row.countedEvents > maxWarnings ? 'danger' : 'warn';

  return (
    <tr data-testid={`live-row-${row.attemptId}`} data-flagged={row.countedEvents > 0}>
      <th scope="row">
        {row.fullName || row.email}
        <br />
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {row.email}
        </span>
      </th>

      <td>
        {sitting ? (
          <span className="presence" data-presence={row.presence}>
            {PRESENCE_LABEL[row.presence]}
          </span>
        ) : (
          <span className="muted">—</span>
        )}
      </td>

      <td data-testid={`state-${row.attemptId}`}>
        {suspended ? (
          <strong style={{ color: 'var(--danger)' }}>Suspended</strong>
        ) : row.paused ? (
          <strong style={{ color: 'var(--warn)' }}>Paused</strong>
        ) : row.status === 'IN_PROGRESS' ? (
          'Sitting'
        ) : row.status === 'PRECREATED' ? (
          <span className="muted">Not started</span>
        ) : row.status === 'AUTO_SUBMITTED' ? (
          `Auto-submitted${row.submitReason ? ` (${row.submitReason})` : ''}`
        ) : (
          'Submitted'
        )}
        {row.reopenedCount > 0 ? (
          <>
            <br />
            <span className="muted" style={{ fontSize: '0.85rem' }}>
              reopened ×{row.reopenedCount}
            </span>
          </>
        ) : null}
      </td>

      <td>
        <span className="progress-mini" aria-hidden="true">
          <span style={{ width: `${row.progressPercent}%` }} />
        </span>
        <span className="muted" style={{ fontSize: '0.85rem' }}>
          {row.answered}/{row.totalItems}
          {row.flagged > 0 ? ` · ${row.flagged} marked` : ''}
        </span>
      </td>

      <td>
        {row.remainingSec === null ? (
          <span className="muted">—</span>
        ) : row.paused ? (
          <span className="muted" title="The clock is stopped while paused">
            {formatRemaining(row.remainingSec * 1000)} (held)
          </span>
        ) : (
          formatRemaining(row.remainingSec * 1000)
        )}
      </td>

      {showIdentity ? (
        <td data-testid={`identity-${row.attemptId}`}>
          <IdentityCell identity={row.identity} />
          <br />
          <Link
            href={`/invigilator/attempts/${row.attemptId}`}
            data-testid={`identity-open-${row.attemptId}`}
          >
            Open
          </Link>
        </td>
      ) : null}

      <td>
        <span
          className="flag-count"
          data-tone={flagTone}
          data-testid={`flags-${row.attemptId}`}
          title={row.lastEventType ? `Last: ${row.lastEventType}` : 'No integrity events'}
        >
          {row.countedEvents}
        </span>
      </td>

      <td>
        <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
          {sitting && !row.paused ? (
            <button
              className="btn outline btn-small"
              type="button"
              disabled={busy !== null}
              onClick={() => onAct('pause')}
              data-testid={`pause-${row.attemptId}`}
            >
              Pause
            </button>
          ) : null}

          {sitting && row.paused ? (
            <button
              className="btn primary btn-small"
              type="button"
              disabled={busy !== null}
              onClick={() => onAct('resume')}
              data-testid={`resume-${row.attemptId}`}
            >
              Resume
            </button>
          ) : null}

          {sitting ? (
            <button
              className="btn outline btn-small"
              type="button"
              disabled={busy !== null}
              onClick={() => onAct('extend')}
              data-testid={`extend-${row.attemptId}`}
            >
              Extend
            </button>
          ) : null}

          {finished ? (
            <button
              className="btn outline btn-small"
              type="button"
              disabled={busy !== null}
              onClick={() => onAct('reopen')}
              data-testid={`reopen-${row.attemptId}`}
            >
              Reopen
            </button>
          ) : null}

          <button
            className="btn outline btn-small"
            type="button"
            disabled={busy !== null}
            onClick={() => onAct('unlock')}
            data-testid={`unlock-${row.attemptId}`}
          >
            Unlock sign-in
          </button>
        </div>
      </td>
    </tr>
  );
}

/**
 * Every action is confirmed, and every action asks for a reason.
 *
 * Not ceremony: these rows end up in `invigilator_actions` and `audit_log`, and
 * an intervention nobody wrote a reason for is the one that cannot be explained
 * to an appeal three months later.
 */
function ConfirmAction({
  row,
  action,
  reason,
  minutes,
  busy,
  onReason,
  onMinutes,
  onCancel,
  onConfirm,
}: {
  row: LiveAttemptRow;
  action: Action;
  reason: string;
  minutes: number;
  busy: boolean;
  onReason: (value: string) => void;
  onMinutes: (value: number) => void;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const who = row.fullName || row.email;

  const blurb: Record<Action, string> = {
    pause: `Stop ${who}'s clock. They cannot answer while paused, and the time they wait is added back when you resume.`,
    resume: `Restart ${who}'s clock and give back the paused time. Their deadline moves out by however long they waited.`,
    extend: `Add time to ${who}'s deadline. Their timer updates within half a minute, without a reload.`,
    reopen: `Put ${who}'s submitted exam back in progress with a fresh deadline. Any held marks for it are discarded and it will be marked again when they resubmit. This is refused if their result has already been released.`,
    unlock: `Clear ${who}'s failed sign-in lockout so they can try again immediately.`,
  };

  const needsMinutes = action === 'extend' || action === 'reopen';

  return (
    <div className="modal-back" role="presentation">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="action-title"
        data-testid="confirm-action"
      >
        <div className="panel-head">
          <h2 id="action-title" style={{ textTransform: 'capitalize' }}>
            {action} — {who}
          </h2>
        </div>

        <p>{blurb[action]}</p>

        {needsMinutes ? (
          <label className="field" htmlFor="action-minutes">
            <span>{action === 'extend' ? 'Extra minutes' : 'Minutes allowed'}</span>
            <input
              id="action-minutes"
              type="number"
              min={1}
              max={action === 'extend' ? 240 : 1440}
              value={minutes}
              onChange={(event) => onMinutes(Number(event.target.value))}
              data-testid="action-minutes"
            />
          </label>
        ) : null}

        <label className="field" htmlFor="action-reason">
          <span>Reason (recorded in the audit trail)</span>
          <input
            id="action-reason"
            type="text"
            maxLength={1000}
            value={reason}
            onChange={(event) => onReason(event.target.value)}
            placeholder="e.g. fire alarm, machine restarted, suspended in error"
            data-testid="action-reason"
          />
        </label>

        <div className="modal-footer">
          <button className="btn outline" type="button" onClick={onCancel} disabled={busy}>
            Cancel
          </button>
          <button
            className="btn primary"
            type="button"
            onClick={onConfirm}
            disabled={busy}
            data-testid="confirm-action-button"
          >
            {busy ? 'Working…' : `Confirm ${action}`}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Where one candidate stands in the identity check, in two words.
 *
 * A WAIVER is reported before a verdict, matching `identityGate()`: an
 * invigilator who waived the check has better evidence than a photograph, and a
 * stale "rejected" shown over the top of their own decision would be the board
 * contradicting the thing it just did.
 */
function IdentityCell({ identity }: { identity: LiveAttemptRow['identity'] }) {
  if (identity === null) return <span className="muted">—</span>;

  if (identity.bypassed) {
    return <span style={{ color: 'var(--warn)' }}>Waived</span>;
  }
  if (identity.consent === 'declined') {
    return <span style={{ color: 'var(--warn)' }}>Declined camera</span>;
  }
  if (identity.verdict === 'rejected') {
    return <strong style={{ color: 'var(--danger)' }}>Rejected</strong>;
  }
  if (identity.verdict === 'verified') {
    return <span style={{ color: 'var(--ok)' }}>Confirmed</span>;
  }
  if (identity.captured) {
    return <span style={{ color: 'var(--warn)' }}>Awaiting check</span>;
  }
  if (identity.consent === 'consented') {
    return <span className="muted">Consented, no photo</span>;
  }
  return <span className="muted">Not asked yet</span>;
}

function Stat({
  label,
  value,
  tone,
}: {
  label: string;
  value: number;
  tone?: string | undefined;
}) {
  /*
    The reference's `metric()`, minus its icon: this board shows up to twelve of
    them at once and an icon per tile would be noise rather than a signal. The
    caller's `tone` stays an inline colour override — every caller passes a
    semantic CSS variable (`var(--ok)`, `var(--danger)`), so the tones moved with
    the palette without any caller changing.
  */
  return (
    <div className="panel metric">
      <span className="muted">{label}</span>
      <div className="num" style={tone ? { color: tone } : undefined}>
        {value}
      </div>
    </div>
  );
}
