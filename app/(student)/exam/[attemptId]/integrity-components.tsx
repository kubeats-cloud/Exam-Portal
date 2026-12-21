'use client';

import Link from 'next/link';
import type { IntegrityView } from '@/lib/contracts';
import type { IntegrityWarning } from './use-integrity';
import { ExamBrandBar } from '@/app/_components/brand';

/**
 * The candidate-facing side of T1 integrity.
 *
 * Presentation only, like everything else in the runner: each component renders
 * what the SERVER decided. None of them counts anything, and none of them can
 * end or continue an exam — the overlay below is a blocking message about
 * something that has already been recorded, not the enforcement itself.
 */

const WHY: Record<string, string> = {
  visibility_hidden: 'you moved away from the exam tab',
  window_blur: 'the exam window lost focus',
  fullscreen_exit: 'you left full-screen mode',
};

/**
 * The blocking warning (§14: "a blocking warning overlay with the count").
 *
 * Blocking is the point: a toast in the corner of a screen the candidate is not
 * looking at warns nobody. It states the count the server holds, what will
 * happen next, and nothing a candidate could mistake for a negotiation.
 */
export function IntegrityWarningOverlay({
  warning,
  onAcknowledge,
  fullscreenRequired,
  willSuspend,
}: {
  warning: IntegrityWarning;
  onAcknowledge: () => void;
  fullscreenRequired: boolean;
  willSuspend: boolean;
}) {
  const left = Math.max(0, warning.max - warning.number);

  return (
    <div className="modal-back" role="presentation">
      <div
        className="modal integrity-modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="integrity-warning-title"
        data-testid="integrity-warning"
        data-warning-number={warning.number}
        data-warning-max={warning.max}
      >
        <h2 id="integrity-warning-title" style={{ color: 'var(--danger)' }}>
          Warning {warning.number} of {warning.max}
        </h2>

        <p style={{ fontSize: '1.05rem' }}>
          This exam recorded that {WHY[warning.type] ?? 'you left the exam'}.
        </p>

        <p>
          {left > 0 ? (
            <>
              You have <strong data-testid="warnings-left">{left}</strong> warning
              {left === 1 ? '' : 's'} left.{' '}
              {willSuspend
                ? 'If this happens again after that, your exam will be submitted automatically and you will not be able to continue.'
                : 'Each one is recorded for the invigilator.'}
            </>
          ) : willSuspend ? (
            <strong>
              This was your last warning. If it happens again, your exam will be submitted
              automatically.
            </strong>
          ) : (
            'Every further occurrence is recorded for the invigilator.'
          )}
        </p>

        <p className="muted">
          Stay on this tab until you submit. These warnings are counted on the server, so
          reloading the page or closing the browser does not reset them.
        </p>

        <div className="modal-footer">
          <button
            className="btn primary"
            type="button"
            onClick={onAcknowledge}
            data-testid="integrity-acknowledge"
            autoFocus
          >
            {fullscreenRequired ? 'Return to full screen and continue' : 'Continue the exam'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * The suspended screen.
 *
 * Shown after the server has already finalised the attempt, so there is nothing
 * to confirm and no way back. It says plainly that the answers given so far were
 * kept — a candidate's first fear — and points at the invigilator, who can
 * reopen the paper if this was a mistake.
 */
export function SuspendedScreen({
  reference,
  answered,
  total,
}: {
  reference: string;
  answered: number;
  total: number;
}) {
  return (
    <main className="shell" style={{ maxWidth: '36rem' }} data-testid="suspended-screen">
      <ExamBrandBar />
      <div className="topbar">
        <h1 style={{ color: 'var(--danger)' }}>Exam suspended</h1>
      </div>

      <section className="panel" style={{ borderColor: 'var(--danger)' }}>
        <p style={{ fontSize: '1.1rem' }}>
          Your exam was suspended and submitted automatically because the exam rules were
          breached more times than this paper allows.
        </p>

        <table className="summary-table">
          <tbody>
            <tr>
              <th>Reference</th>
              <td>
                <code data-testid="suspended-reference">{reference}</code>
              </td>
            </tr>
            <tr>
              <th>Answers saved</th>
              <td>
                {answered} of {total}
              </td>
            </tr>
          </tbody>
        </table>

        <p>
          <strong>Your answers up to this point have been saved</strong> and will be marked
          normally.
        </p>

        <p className="muted" style={{ marginBottom: 0 }}>
          Raise your hand and speak to the invigilator. If this was a mistake, they can reopen
          your exam.
        </p>
      </section>

      <p>
        <Link href="/student">← My exams</Link>
      </p>
    </main>
  );
}

/**
 * The superseded screen — one candidate, one live session (§13).
 *
 * The important word is "somewhere else". It is deliberately not an accusation:
 * the ordinary cause is a candidate reopening the exam in a second tab, and the
 * instruction they need is "go back to the other window", not a warning.
 */
export function SupersededScreen() {
  return (
    <main className="shell" style={{ maxWidth: '34rem' }} data-testid="superseded-screen">
      <ExamBrandBar />
      <div className="topbar">
        <h1>This exam is open somewhere else</h1>
      </div>

      <section className="panel" style={{ borderColor: 'var(--warn)' }}>
        <p style={{ fontSize: '1.05rem' }}>
          Your exam has been opened in another window, another browser or on another device, so
          this one is no longer active. Answers cannot be saved from here.
        </p>
        <p>
          Go back to the window where you were working. If you cannot find it, reload this page
          to take the exam back over — and tell your invigilator if you did not open it
          yourself.
        </p>
        <button className="btn primary" type="button" onClick={() => window.location.reload()}>
          Reload and take over
        </button>
      </section>
    </main>
  );
}

/**
 * Paused by an invigilator.
 *
 * Blocking, because answering is genuinely impossible while paused — the
 * database refuses the writes — and a candidate typing into a dead form is
 * worse than one being told to wait. The clock is stopped: the paused seconds
 * are added back to the deadline on resume.
 */
export function PausedOverlay() {
  return (
    <div className="modal-back" role="presentation">
      <div
        className="modal"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="paused-title"
        data-testid="paused-overlay"
      >
        <h2 id="paused-title">Your exam is paused</h2>
        <p style={{ fontSize: '1.05rem' }}>
          An invigilator has paused this exam. <strong>Your clock is stopped</strong> and the
          time you spend waiting will be added back.
        </p>
        {/*
          The invigilator's reason is NOT shown. It is recorded in
          `invigilator_actions`, which a candidate cannot read, and it is written
          for the audit trail — "suspected collusion, pending a decision" is a
          sentence to put in front of an appeal panel, not in front of the
          candidate mid-exam. The person who paused them is standing in the room.
        */}
        <p className="muted" style={{ marginBottom: 0 }}>
          Please wait. The exam will continue by itself as soon as it is resumed — do not reload
          or close this page.
        </p>
      </div>
    </div>
  );
}

/** A quiet, permanent indicator of where the candidate stands. Not a warning. */
export function IntegrityChip({ state }: { state: IntegrityView }) {
  if (!state.enforced) return null;

  const used = state.countedEvents;
  const tone =
    used === 0 ? 'var(--ok)' : state.warningsLeft === 0 ? 'var(--danger)' : 'var(--warn)';

  return (
    <span
      className="save-chip"
      style={{ color: tone, borderColor: tone }}
      role="status"
      aria-live="polite"
      data-testid="integrity-chip"
      data-counted={used}
      data-max={state.maxWarnings}
      title="Recorded by the server. Reloading does not reset it."
    >
      {used === 0
        ? 'Monitored'
        : `Warnings ${Math.min(used, state.maxWarnings)}/${state.maxWarnings}`}
    </span>
  );
}
