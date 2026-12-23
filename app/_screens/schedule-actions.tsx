'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Icon } from '@/app/_components/icons';
import { Modal } from '@/app/_components/overlay';
import { readFailure } from './exam-save';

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
  const [lateMin, setLateMin] = useState(() => String(Math.round(lateStartLimitSec / 60)));
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  /** The dialog opens on the sitting as it is now, not on the last visit's edits. */
  function openDialog() {
    setOpens(toLocalInput(opensAt));
    setCloses(toLocalInput(closesAt));
    setZone(timezone);
    setLateMin(String(Math.round(lateStartLimitSec / 60)));
    setConfirmCancel(false);
    setError(null);
    setMessage(null);
    setOpen(true);
  }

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
        setError(readFailure(payload, response.status));
        return;
      }

      setMessage(
        action === 'cancel'
          ? 'Cancelled. Candidates and invigilators no longer see it.'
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
        onClick={openDialog}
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
              disabled={busy !== null || opens === '' || closes === '' || lateMin === ''}
              data-testid={`schedule-save-${scheduleId}`}
              onClick={() =>
                void send('save', {
                  // datetime-local has no zone; toISOString normalises to UTC,
                  // which is the only thing the column ever holds.
                  opensAt: new Date(opens).toISOString(),
                  closesAt: new Date(closes).toISOString(),
                  timezone: zone,
                  lateStartLimitSec: Math.max(0, Number(lateMin)) * 60,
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
          Currently <strong>{status}</strong>. Enter times in <strong>your own</strong> time zone.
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
          <span className="field-hint">The zone candidates see, for example Asia/Kolkata.</span>
        </div>

        <div className="field">
          <label htmlFor={`sched-late-${scheduleId}`}>Late start allowed (minutes)</label>
          <input
            id={`sched-late-${scheduleId}`}
            type="number"
            min={0}
            max={1440}
            value={lateMin}
            onChange={(event) => setLateMin(event.target.value)}
          />
        </div>

        {status === 'cancelled' ? (
          <p className="small">This sitting is cancelled. To run it again, create a new one.</p>
        ) : confirmCancel ? (
          <div className="alert" role="alert">
            <p style={{ marginTop: 0 }}>
              <strong>Cancel this sitting?</strong> Candidates will no longer see it. Exams already
              taken are kept. This cannot be undone.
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
