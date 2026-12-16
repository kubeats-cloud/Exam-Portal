'use client';

import Link from 'next/link';
import type { PaletteState } from '@/lib/engine';
import { formatRemaining } from '@/lib/engine';
import type { SaveStatus } from './use-exam-session';
import { ReceiptResult } from './receipt-result';

/**
 * Runner presentation. Every component here renders what it is handed and
 * reports interaction upward — no component decides anything about the exam.
 */

/* ---------------------------------------------------------------------------
 * Timer
 * ------------------------------------------------------------------------- */

export function ExamTimer({
  remaining,
  state,
}: {
  remaining: number;
  state: 'normal' | 'amber' | 'red' | 'expired';
}) {
  const colour =
    state === 'red' || state === 'expired'
      ? 'var(--danger)'
      : state === 'amber'
        ? 'var(--warn)'
        : 'var(--text)';

  return (
    <div
      className="exam-timer"
      style={{ color: colour, borderColor: colour }}
      // Announced politely so a screen reader is not interrupted every second.
      role="timer"
      aria-live="off"
      aria-label={`Time remaining ${formatRemaining(remaining)}`}
      data-timer-state={state}
      data-testid="exam-timer"
    >
      <span className="exam-timer-label">Time left</span>
      <strong>{formatRemaining(remaining)}</strong>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Save status chip
 * ------------------------------------------------------------------------- */

const CHIP: Record<SaveStatus, { text: string; tone: string }> = {
  saved: { text: 'Saved ✓', tone: 'var(--ok)' },
  saving: { text: 'Saving…', tone: 'var(--muted)' },
  offline: { text: 'Offline — stored on this device', tone: 'var(--warn)' },
  retrying: { text: 'Sync failed — retrying', tone: 'var(--danger)' },
};

export function SaveChip({ status, pending }: { status: SaveStatus; pending: number }) {
  const chip = CHIP[status];
  return (
    <span
      className="save-chip"
      style={{ color: chip.tone, borderColor: chip.tone }}
      role="status"
      aria-live="polite"
      data-save-status={status}
      data-pending={pending}
      data-testid="save-chip"
    >
      {chip.text}
      {pending > 0 && status !== 'saved' ? ` (${pending})` : ''}
    </span>
  );
}

/* ---------------------------------------------------------------------------
 * Palette — five states by COLOUR and SHAPE (docs/BUILD-SPEC.md §10)
 * ------------------------------------------------------------------------- */

export const PALETTE_LEGEND: Record<
  PaletteState,
  { label: string; className: string; glyph: string }
> = {
  not_visited: { label: 'Not visited', className: 'pal-not-visited', glyph: '' },
  not_answered: { label: 'Not answered', className: 'pal-not-answered', glyph: '✕' },
  answered: { label: 'Answered', className: 'pal-answered', glyph: '✓' },
  marked: { label: 'Marked for review', className: 'pal-marked', glyph: '?' },
  answered_marked: { label: 'Answered & marked', className: 'pal-answered-marked', glyph: '★' },
};

export function Palette({
  states,
  counts,
  position,
  onJump,
}: {
  states: PaletteState[];
  counts: Record<PaletteState, number>;
  position: number;
  onJump: (position: number) => void;
}) {
  return (
    <aside className="palette" aria-label="Question palette">
      <h2>Questions</h2>

      <ol className="palette-grid">
        {states.map((state, index) => {
          const number = index + 1;
          const legend = PALETTE_LEGEND[state];
          return (
            <li key={number}>
              <button
                type="button"
                className={`palette-cell ${legend.className}${number === position ? ' is-current' : ''}`}
                aria-label={`Question ${number}, ${legend.label}`}
                aria-current={number === position ? 'true' : undefined}
                data-state={state}
                data-testid={`palette-${number}`}
                onClick={() => onJump(number)}
              >
                <span aria-hidden="true">{number}</span>
              </button>
            </li>
          );
        })}
      </ol>

      <dl className="palette-legend">
        {(Object.keys(PALETTE_LEGEND) as PaletteState[]).map((state) => (
          <div key={state}>
            <dt>
              <span
                className={`palette-key ${PALETTE_LEGEND[state].className}`}
                aria-hidden="true"
              />
            </dt>
            <dd>
              {PALETTE_LEGEND[state].label}
              <strong data-testid={`count-${state}`}> {counts[state]}</strong>
            </dd>
          </div>
        ))}
      </dl>
    </aside>
  );
}

/* ---------------------------------------------------------------------------
 * Question
 *
 * The renderer itself lives in app/_components/question-view.tsx, shared with
 * the PDF import's review screen (Pass 6) so that "as the student would see it"
 * is the same component rather than a second one that has to be kept in step.
 * Re-exported here because every other import in the runner reaches for it
 * through this module.
 * ------------------------------------------------------------------------- */

export { QuestionView } from '@/app/_components/question-view';

/* ---------------------------------------------------------------------------
 * Summary modal
 * ------------------------------------------------------------------------- */

export function SummaryModal({
  summary,
  remaining,
  busy,
  onConfirm,
  onCancel,
}: {
  summary: { total: number; answered: number; unanswered: number; marked: number };
  remaining: number;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="modal-backdrop" role="presentation">
      <div
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="summary-title"
        data-testid="summary-modal"
      >
        <h2 id="summary-title">Submit your exam?</h2>

        <table className="summary-table">
          <tbody>
            <tr>
              <th>Total questions</th>
              <td data-testid="summary-total">{summary.total}</td>
            </tr>
            <tr>
              <th>Answered</th>
              <td data-testid="summary-answered">{summary.answered}</td>
            </tr>
            <tr>
              <th>Not answered</th>
              <td data-testid="summary-unanswered">{summary.unanswered}</td>
            </tr>
            <tr>
              <th>Marked for review</th>
              <td data-testid="summary-marked">{summary.marked}</td>
            </tr>
            <tr>
              <th>Time left</th>
              <td>{formatRemaining(remaining)}</td>
            </tr>
          </tbody>
        </table>

        <p className="muted">
          Once submitted, your answers are final and cannot be changed.
        </p>

        <div className="modal-actions">
          <button
            className="btn btn-secondary"
            type="button"
            onClick={onCancel}
            disabled={busy}
          >
            Back to the exam
          </button>
          <button
            className="btn"
            type="button"
            onClick={onConfirm}
            disabled={busy}
            data-testid="confirm-submit"
          >
            {busy ? 'Submitting…' : 'Submit now'}
          </button>
        </div>
      </div>
    </div>
  );
}

/* ---------------------------------------------------------------------------
 * Receipt
 * ------------------------------------------------------------------------- */

export function Receipt({
  attemptId,
  reference,
  submittedAt,
  timezone,
  answered,
  total,
  auto,
  submitReason,
}: {
  attemptId: string;
  reference: string;
  submittedAt: string;
  timezone: string;
  answered: number;
  total: number;
  auto: boolean;
  submitReason?: string | null | undefined;
}) {
  let when = submittedAt;
  try {
    when = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      dateStyle: 'full',
      timeStyle: 'medium',
    }).format(new Date(submittedAt));
  } catch {
    when = new Date(submittedAt).toISOString();
  }

  return (
    <main className="shell" style={{ maxWidth: '34rem' }} data-testid="receipt">
      <div className="topbar">
        <h1>Exam submitted</h1>
      </div>

      <section className="card">
        <p style={{ fontSize: '1.1rem' }} data-testid="receipt-reason">
          {submitReason === 'integrity_suspended'
            ? 'This exam was suspended and submitted automatically because the exam rules were breached more times than this paper allows. Your answers up to that point have been saved.'
            : submitReason === 'invigilator'
              ? 'An invigilator submitted this exam on your behalf.'
              : auto
                ? 'Your time ran out, so the exam was submitted automatically.'
                : 'Your exam has been submitted.'}
        </p>

        <table className="summary-table">
          <tbody>
            <tr>
              <th>Reference</th>
              <td>
                <code data-testid="receipt-reference">{reference}</code>
              </td>
            </tr>
            <tr>
              <th>Submitted at</th>
              <td data-testid="receipt-time">{when}</td>
            </tr>
            <tr>
              <th>Questions answered</th>
              <td>
                {answered} of {total}
              </td>
            </tr>
          </tbody>
        </table>

        <p className="muted" style={{ marginBottom: 0 }}>
          Keep the reference above. Results are released according to this exam&apos;s policy.
        </p>
      </section>

      {/* The score, when it is out. Held until then — see ReceiptResult. */}
      <section className="card">
        <ReceiptResult attemptId={attemptId} timezone={timezone} />
      </section>

      <p>
        <Link href="/student">← My exams</Link> ·{' '}
        <Link href="/student/results">My results</Link>
      </p>
    </main>
  );
}
