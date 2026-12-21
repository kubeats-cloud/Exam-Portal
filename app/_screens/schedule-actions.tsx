'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';

/**
 * Move or cancel one sitting — `PATCH /api/v1/schedules/:id` (Pass 2).
 *
 * ## Why this screen did not exist until the integration pass
 *
 * `updateSchedule()` and its endpoint have been there since Pass 2 and nothing
 * ever called them, so a sitting typed with the wrong date, or one that has to
 * be called off because the hall has flooded, could only be fixed with a
 * hand-written request or a second sitting beside the wrong one. Cancelling is
 * the half that matters most: `listSittings()` on every invigilator screen
 * excludes `cancelled`, the pre-create worker skips it, and candidates stop
 * being shown it — none of which could be reached.
 *
 * ## It changes a window, never a paper
 *
 * `UpdateScheduleInput` accepts the name, the two instants, the zone, the late
 * start and the status, and nothing else: the exam version is not among them,
 * because re-pointing a sitting at a different paper is a new sitting. A window
 * that has already opened can still be moved — an invigilator extending one
 * candidate and an administrator moving the whole sitting are different acts and
 * both are real — and the database's own constraints decide what is a legal
 * window, not this form.
 */

/** A UTC instant as a `datetime-local` value in the BROWSER's zone. */
function toLocalInput(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return (
    `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}` +
    `T${pad(at.getHours())}:${pad(at.getMinutes())}`
  );
}

export function ScheduleRowActions({
  scheduleId,
  label,
  opensAt,
  closesAt,
  timezone,
  lateStartLimitSec,
  status,
}: {
  scheduleId: string;
  label: string;
  opensAt: string;
  closesAt: string;
  timezone: string;
  lateStartLimitSec: number;
  status: string;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [opens, setOpens] = useState(() => toLocalInput(opensAt));
  const [closes, setCloses] = useState(() => toLocalInput(closesAt));
  const [zone, setZone] = useState(timezone);
  const [lateMin, setLateMin] = useState(Math.round(lateStartLimitSec / 60));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function send(action: string, body: Record<string, unknown>) {
    setBusy(action);
    setError(null);
    setMessage(null);
    try {
      const response = await fetch(`/api/v1/schedules/${scheduleId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        setError(
          typeof payload === 'object' && payload !== null && 'error' in payload
            ? String((payload as { error: unknown }).error)
            : 'That sitting could not be changed',
        );
        return;
      }

      setMessage(
        action === 'cancel'
          ? 'Cancelled. It no longer appears to candidates, to the invigilator boards or to the pre-create worker.'
          : 'Saved. Candidates see the new window immediately.',
      );
      setConfirmCancel(false);
      router.refresh();
    } catch {
      setError('Network error. Nothing was changed.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      <button
        className="btn outline btn-small"
        type="button"
        data-testid={`schedule-edit-${scheduleId}`}
        onClick={() => setOpen(true)}
      >
        <Icon name="calendar" size={14} /> Window
      </button>

      <Modal
        title={`Sitting window — ${label}`}
        open={open}
        onClose={() => setOpen(false)}
        footer={
          <>
            <button className="btn outline" type="button" onClick={() => setOpen(false)}>
              Close
            </button>
            <button
              className="btn primary"
              type="button"
              disabled={busy !== null || opens === '' || closes === ''}
              data-testid={`schedule-save-${scheduleId}`}
              onClick={() =>
                void send('save', {
                  // datetime-local has no zone; toISOString normalises to UTC,
                  // which is the only thing the column ever holds.
                  opensAt: new Date(opens).toISOString(),
                  closesAt: new Date(closes).toISOString(),
                  timezone: zone,
                  lateStartLimitSec: Math.max(0, lateMin) * 60,
                })
              }
            >
              {busy === 'save' ? 'Saving…' : 'Save window'}
            </button>
          </>
        }
      >
        {error ? (
          <p className="alert" role="alert" data-testid={`schedule-error-${scheduleId}`}>
            {error}
          </p>
        ) : null}
        {message ? (
          <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
            {message}
          </p>
        ) : null}

        <p className="muted">
          Currently <strong>{status}</strong>. The two instants below are entered in{' '}
          <strong>your own</strong> browser&rsquo;s zone and stored in UTC; the zone field is what
          the window is RENDERED in for everybody else.
        </p>

        <div className="field">
          <label htmlFor={`sched-opens-${scheduleId}`}>Opens</label>
          <input
            id={`sched-opens-${scheduleId}`}
            type="datetime-local"
            value={opens}
            onChange={(event) => setOpens(event.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor={`sched-closes-${scheduleId}`}>Closes</label>
          <input
            id={`sched-closes-${scheduleId}`}
            type="datetime-local"
            value={closes}
            onChange={(event) => setCloses(event.target.value)}
          />
        </div>

        <div className="field">
          <label htmlFor={`sched-zone-${scheduleId}`}>Render in zone</label>
          <input
            id={`sched-zone-${scheduleId}`}
            type="text"
            value={zone}
            onChange={(event) => setZone(event.target.value)}
          />
          <span className="field-hint">
            Checked against the database&rsquo;s own zone table by a trigger, so a typo is refused
            rather than stored.
          </span>
        </div>

        <div className="field">
          <label htmlFor={`sched-late-${scheduleId}`}>Late start allowed (minutes)</label>
          <input
            id={`sched-late-${scheduleId}`}
            type="number"
            min={0}
            max={1440}
            value={lateMin}
            onChange={(event) => setLateMin(Number(event.target.value))}
          />
        </div>

        {status === 'cancelled' ? (
          <p className="small">
            This sitting is cancelled. Reinstating one is deliberately not offered here: candidates
            and invigilators have been told it is off, so bringing it back is a new sitting with a
            new window.
          </p>
        ) : confirmCancel ? (
          <div className="alert" role="alert">
            <p style={{ marginTop: 0 }}>
              <strong>Cancel this sitting?</strong> It disappears from every candidate&rsquo;s list
              and from the invigilator boards, and no further attempts are pre-created. Attempts
              already sat are untouched — their answers, marks and results stay exactly as they are.
            </p>
            <button
              className="btn primary"
              type="button"
              disabled={busy !== null}
              data-testid={`schedule-cancel-confirm-${scheduleId}`}
              onClick={() => void send('cancel', { status: 'cancelled' })}
            >
              {busy === 'cancel' ? 'Cancelling…' : 'Yes, cancel it'}
            </button>{' '}
            <button
              className="btn outline"
              type="button"
              disabled={busy !== null}
              onClick={() => setConfirmCancel(false)}
            >
              Keep it
            </button>
          </div>
        ) : (
          <button
            className="btn outline"
            type="button"
            disabled={busy !== null}
            data-testid={`schedule-cancel-${scheduleId}`}
            onClick={() => setConfirmCancel(true)}
          >
            Cancel this sitting
          </button>
        )}
      </Modal>
    </>
  );
}
