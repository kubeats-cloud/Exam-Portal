'use client';

import { useCallback, useEffect, useState } from 'react';
import type { AttemptCapturesView, ProctorCaptureView } from '@/lib/contracts';
import { Modal } from '@/app/_components/overlay';
import { plural } from '@/app/_components/result-format';
import { everyInterval, eventLabel } from '../../board-format';

/**
 * The invigilator's proctoring panel (docs/BUILD-SPEC.md §15.1 — Pass 9).
 *
 * Two halves, matching the two halves of §15.1:
 *
 *   * the **identity captures**, with Verify / Reject / Waive;
 *   * the **snapshot timeline**, with the integrity flags that stand beside each
 *     still.
 *
 * It decides nothing. `verify_attempt_identity()` re-checks
 * `app.can_invigilate_attempt()` and refuses a reviewer; `bypass_identity_check()`
 * requires a reason; every image is fetched through an endpoint that
 * re-authorises per request. A button this component renders for the wrong
 * person changes nothing when pressed.
 *
 * ## Why the images are not pre-loaded
 *
 * Each `<img>` points at `/attempts/:id/captures/:captureId`, which 302s to a
 * five-minute signed URL. A long-open panel therefore re-authorises as the
 * browser re-fetches, and an invigilator who loses the role stops being able to
 * look on their next request rather than at the end of their session. It also
 * means nothing in this page's HTML, or in a screenshot of it, is a way back to
 * the bytes.
 */
export function CapturePanel({
  attemptId,
  candidateName,
  attemptStatus,
  timezone,
  initial,
  events,
  eventsFailed,
}: {
  attemptId: string;
  candidateName: string;
  attemptStatus: string;
  timezone: string;
  initial: AttemptCapturesView;
  events: Array<{ id: number; type: string; counted: boolean; serverTs: string }>;
  /** The timeline could not be read, which is not the same as nothing in it. */
  eventsFailed: boolean;
}) {
  const [view, setView] = useState<AttemptCapturesView>(initial);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [pending, setPending] = useState<'verify' | 'reject' | 'bypass' | null>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch(`/api/v1/attempts/${attemptId}/captures`, {
        cache: 'no-store',
      });
      if (!response.ok) return;
      setView((await response.json()) as AttemptCapturesView);
    } catch {
      // A missed refresh leaves the previous view on screen, which is honest:
      // it is what the server last said rather than a claim that it is empty.
    }
  }, [attemptId]);

  /**
   * Poll only while the sitting is live and there is something to wait for.
   *
   * A finished attempt's captures do not change, and a cohort of invigilators
   * each polling a closed paper is load for nothing. Pass 5's live board uses 5s
   * because a timer moves; a photograph arrives once, so 20s is plenty.
   */
  const live = attemptStatus === 'PRECREATED' || attemptStatus === 'IN_PROGRESS';
  useEffect(() => {
    if (!live) return undefined;
    const timer = setInterval(() => void refresh(), 20_000);
    return () => clearInterval(timer);
  }, [live, refresh]);

  const act = useCallback(
    async (action: 'verify' | 'reject' | 'bypass') => {
      setBusy(action);
      setError(null);
      setMessage(null);

      const path =
        action === 'bypass'
          ? `/api/v1/attempts/${attemptId}/identity/bypass`
          : `/api/v1/attempts/${attemptId}/identity/verify`;

      const body =
        action === 'bypass'
          ? { reason: note }
          : { verdict: action === 'verify' ? 'verified' : 'rejected', note };

      try {
        const response = await fetch(path, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
        const payload: unknown = await response.json().catch(() => ({}));

        if (!response.ok) {
          setError(
            typeof payload === 'object' && payload !== null && 'error' in payload
              ? String((payload as { error: unknown }).error)
              : 'That could not be recorded',
          );
          return;
        }

        setMessage(
          action === 'verify'
            ? `Identity confirmed for ${candidateName}.`
            : action === 'reject'
              ? `Identity rejected for ${candidateName}. They cannot start until you check in person.`
              : `Identity check waived for ${candidateName}. They can start now.`,
        );
        // Not busy any more, so that the dialog can hand focus back to its button.
        setBusy(null);
        setPending(null);
        setNote('');
        await refresh();
      } catch {
        setError(`Network error. Nothing was changed for ${candidateName}.`);
      } finally {
        setBusy(null);
      }
    },
    [attemptId, candidateName, note, refresh],
  );

  const closeDialog = () => {
    if (busy !== null) return;
    setPending(null);
    setError(null);
  };

  const identity = view.identity;
  const fmt = (iso: string | null) =>
    iso
      ? new Intl.DateTimeFormat('en-GB', {
          dateStyle: 'medium',
          timeStyle: 'medium',
          timeZone: timezone,
        }).format(new Date(iso))
      : '—';

  return (
    <>
      {error && !pending ? (
        <p className="alert" role="alert" data-testid="capture-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p
          className="alert"
          role="status"
          style={{ borderColor: 'var(--ok)' }}
          data-testid="capture-message"
        >
          {message}
        </p>
      ) : null}

      {!view.proctoring.identityCheck && !view.proctoring.liveSnapshots ? (
        <section className="panel" data-testid="proctoring-off">
          <h2>Proctoring is off for this exam</h2>
          <p className="muted" style={{ marginBottom: 0 }}>
            This exam has no identity check or photographs for {candidateName}.
          </p>
        </section>
      ) : null}

      {view.proctoring.identityCheck ? (
        <section className="panel" data-testid="identity-panel">
          <h2>Identity check</h2>

          {identity === null ? (
            <p className="muted" data-testid="identity-not-reached">
              {candidateName} has not reached the consent screen yet. Nothing has been captured.
            </p>
          ) : identity.purgedAt ? (
            <p className="muted" data-testid="identity-purged">
              These photographs were deleted on {fmt(identity.purgedAt)}, as scheduled. The record
              of the check is kept.
            </p>
          ) : identity.consent === 'declined' ? (
            <p data-testid="identity-declined">
              <strong>{candidateName} declined the camera check.</strong> Nothing was captured.
              Waive the check below if they are sitting with you.
            </p>
          ) : identity.consent === null ? (
            <p className="muted">Consent has not been answered yet.</p>
          ) : (
            <>
              <p className="muted">
                Consented {fmt(identity.consentAt)} · captured {fmt(identity.capturedAt)}
              </p>

              <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
                {identity.idCard ? (
                  <CaptureImage
                    attemptId={attemptId}
                    capture={identity.idCard}
                    label="ID card"
                    testId="capture-id-card"
                  />
                ) : (
                  <p className="muted">No ID-card photograph.</p>
                )}
                {identity.face ? (
                  <CaptureImage
                    attemptId={attemptId}
                    capture={identity.face}
                    label="Candidate"
                    testId="capture-face"
                  />
                ) : (
                  <p className="muted">No face photograph.</p>
                )}
              </div>
            </>
          )}

          <p style={{ marginTop: '1rem' }} data-testid="identity-verdict">
            <strong>Status:</strong>{' '}
            {identity?.bypassedAt ? (
              <span style={{ color: 'var(--warn)' }}>
                Waived {fmt(identity.bypassedAt)} — {identity.bypassReason}
              </span>
            ) : identity?.verdict === 'verified' ? (
              <span style={{ color: 'var(--ok)' }}>Confirmed {fmt(identity.verifiedAt)}</span>
            ) : identity?.verdict === 'rejected' ? (
              <span style={{ color: 'var(--danger)' }}>
                Rejected {fmt(identity.verifiedAt)} — {identity.verifyNote}
              </span>
            ) : (
              <span className="muted">Awaiting your check</span>
            )}
          </p>

          <div style={{ display: 'flex', gap: '0.35rem', flexWrap: 'wrap' }}>
            <button
              className="btn primary"
              type="button"
              disabled={busy !== null || !identity?.capturedAt || Boolean(identity?.purgedAt)}
              data-testid="identity-verify"
              onClick={() => {
                setPending('verify');
                setError(null);
                setNote('');
              }}
            >
              Confirm identity
            </button>
            <button
              className="btn danger"
              type="button"
              disabled={busy !== null || !identity?.capturedAt || Boolean(identity?.purgedAt)}
              data-testid="identity-reject"
              onClick={() => {
                setPending('reject');
                setError(null);
                setNote('');
              }}
            >
              Reject
            </button>
            <button
              className="btn outline"
              type="button"
              disabled={busy !== null}
              data-testid="identity-bypass"
              onClick={() => {
                setPending('bypass');
                setError(null);
                setNote('');
              }}
            >
              Waive the check
            </button>
          </div>

          <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
            Candidates do not wait for your check. Reject stops them; Waive lets them start without
            photographs.
          </p>
        </section>
      ) : null}

      {view.proctoring.liveSnapshots ? (
        <section className="panel" data-testid="snapshot-timeline">
          <h2>
            Snapshots{' '}
            <span className="muted" style={{ fontWeight: 400, fontSize: '0.9rem' }}>
              ({view.snapshotCount} · about {everyInterval(view.proctoring.snapshotIntervalSec ?? 0)} ·
              kept {plural(view.proctoring.retentionDays, 'day')})
            </span>
          </h2>

          {view.snapshots.length === 0 ? (
            <p className="muted" data-testid="no-snapshots">
              No photographs yet. They start once the paper is open, so check on a candidate with
              none.
            </p>
          ) : (
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fill, minmax(11rem, 1fr))',
                gap: '0.75rem',
              }}
            >
              {view.snapshots.map((snapshot, index) => (
                <figure key={snapshot.id} style={{ margin: 0 }} data-testid="snapshot-cell">
                  <CaptureImage
                    attemptId={attemptId}
                    capture={snapshot}
                    label={`#${index + 1}`}
                    testId={`snapshot-${index + 1}`}
                  />
                  <figcaption className="muted" style={{ fontSize: '0.8rem' }}>
                    {fmt(snapshot.capturedAt)}
                    {snapshot.flags.length > 0 ? (
                      <>
                        <br />
                        <span
                          className="flag-count"
                          data-tone="warn"
                          data-testid={`snapshot-flags-${index + 1}`}
                        >
                          {snapshot.flags.map(eventLabel).join(', ')}
                        </span>
                      </>
                    ) : null}
                  </figcaption>
                </figure>
              ))}
            </div>
          )}
        </section>
      ) : null}

      <section className="panel">
        <h2>Timeline</h2>
        {eventsFailed ? (
          <p className="alert" role="alert">
            The timeline could not be loaded. Reload the page to try again.
          </p>
        ) : events.length === 0 ? (
          <p className="muted">Nothing recorded for this attempt.</p>
        ) : (
          <div className="table-wrap">
            <table className="table" data-testid="attempt-timeline">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Event</th>
                  <th scope="col">Counted</th>
                </tr>
              </thead>
              <tbody>
                {events.map((event) => (
                  <tr key={event.id}>
                    <td>{fmt(event.serverTs)}</td>
                    <td>{eventLabel(event.type)}</td>
                    <td>{event.counted ? 'yes' : '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {pending ? (
        <Modal
          title={
            pending === 'verify'
              ? 'Confirm identity'
              : pending === 'reject'
                ? 'Reject identity'
                : 'Waive the identity check'
          }
          open
          onClose={closeDialog}
          footer={
            <>
              <button
                className="btn outline"
                type="button"
                onClick={closeDialog}
                disabled={busy !== null}
              >
                Cancel
              </button>
              <button
                className="btn primary"
                type="button"
                /**
                 * A rejection and a waiver both require a reason, and the button
                 * is the gate — Pass 7's rule that a required field is a gate in
                 * the UI, not a validation error after the fact. Zod and a CHECK
                 * constraint refuse an empty one as well.
                 */
                disabled={busy !== null || (pending !== 'verify' && note.trim().length === 0)}
                onClick={() => void act(pending)}
                data-testid="capture-confirm-button"
              >
                {busy !== null ? 'Working…' : 'Confirm'}
              </button>
            </>
          }
        >
          <div className="stack" data-testid="capture-confirm">
            {error ? (
              <p className="alert" role="alert" data-testid="capture-error">
                {error}
              </p>
            ) : null}

            <p>
              {pending === 'verify'
                ? `Record that the photographs match ${candidateName}.`
                : pending === 'reject'
                  ? `${candidateName} will not be able to start until you check them in person or waive the check.`
                  : `Let ${candidateName} start without the camera check.`}
            </p>

            <label className="field" htmlFor="capture-note">
              <span>
                {pending === 'verify'
                  ? 'Note (optional, recorded in the audit trail)'
                  : 'Reason (required, recorded in the audit trail)'}
              </span>
              <input
                id="capture-note"
                type="text"
                maxLength={1000}
                value={note}
                onChange={(event) => setNote(event.target.value)}
                placeholder={
                  pending === 'reject'
                    ? 'e.g. photograph unreadable, card does not match'
                    : 'e.g. no webcam on machine 14, checked ID in person'
                }
                data-testid="capture-note"
              />
            </label>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

/**
 * One capture, fetched through the attempt.
 *
 * The `alt` text is the server's fixed sentence per kind — it describes what the
 * photograph IS, never what is in it, because describing the content would mean
 * looking at the face, which this system does not do automatically.
 */
function CaptureImage({
  attemptId,
  capture,
  label,
  testId,
}: {
  attemptId: string;
  capture: ProctorCaptureView;
  label: string;
  testId: string;
}) {
  return (
    <figure style={{ margin: 0 }}>
      {/* eslint-disable-next-line @next/next/no-img-element -- a 302 to a signed
          URL on a private bucket; the Next image optimiser would need to fetch
          and cache it server-side, which is the one thing a five-minute signed
          URL for a candidate's photograph exists to prevent. */}
      <img
        src={`/api/v1/attempts/${attemptId}/captures/${capture.id}`}
        alt={
          capture.kind === 'id_card'
            ? 'Photograph of an identity document submitted by the candidate'
            : capture.kind === 'face'
              ? 'Photograph of the candidate captured before the exam'
              : 'Webcam still captured during the exam'
        }
        data-testid={testId}
        style={{
          width: '100%',
          maxWidth: '16rem',
          borderRadius: '0.25rem',
          border: '1px solid var(--border, #ccc)',
          display: 'block',
        }}
      />
      <figcaption className="muted" style={{ fontSize: '0.8rem' }}>
        {label}
      </figcaption>
    </figure>
  );
}
