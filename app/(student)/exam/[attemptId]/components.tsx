'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ExamBrandBar } from '@/app/_components/brand';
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
 * Pre-exam stepper
 * ------------------------------------------------------------------------- */

/**
 * Where the candidate is in the run-up to the paper (reference sheet, panel C).
 *
 * The steps are the REAL screens, not a decorative progress bar: checks and
 * instructions, then the identity check when the exam asks for one, then the
 * paper. A step that does not exist for this exam is not rendered, so an
 * unproctored candidate is never shown an identity stage they will not reach.
 *
 * `aria-current="step"` carries the position; the filled counter, the colour
 * and the ✓ on a completed step carry it visually.
 */
export function PreExamSteps({
  current,
  identityStep,
}: {
  current: 'ready' | 'identity';
  identityStep: boolean;
}) {
  const steps: Array<{ key: string; label: string }> = [
    { key: 'ready', label: 'Checks & instructions' },
    ...(identityStep ? [{ key: 'identity', label: 'Identity check' }] : []),
    { key: 'exam', label: 'Your exam' },
  ];
  const currentIndex = steps.findIndex((step) => step.key === current);

  return (
    <ol className="stepper" aria-label="Before your exam">
      {steps.map((step, index) => (
        <li
          key={step.key}
          aria-current={index === currentIndex ? 'step' : undefined}
          data-done={index < currentIndex ? 'true' : undefined}
        >
          {step.label}
        </li>
      ))}
    </ol>
  );
}

/* ---------------------------------------------------------------------------
 * Type size — A− / A / A+ (docs/BUILD-SPEC.md §10)
 * ------------------------------------------------------------------------- */

/**
 * The three sizes, as the root font size the whole paper is measured in.
 *
 * Everything in the runner is expressed in rem, so moving `--font-base` on
 * <html> rescales the question, the options, the palette and the timer together
 * — there is no second type scale to keep in step, and nothing can be left
 * behind at 18px.
 */
const ZOOM_STEPS = [
  { key: 'sm', label: 'A', title: 'Smaller text', px: '16px', className: 'zoom-sm' },
  { key: 'md', label: 'A', title: 'Default text size', px: '18px', className: 'zoom-md' },
  { key: 'lg', label: 'A', title: 'Larger text', px: '21px', className: 'zoom-lg' },
] as const;

type ZoomKey = (typeof ZOOM_STEPS)[number]['key'];

/** The paper's own base size, independent of the console's. */
const DEFAULT_ZOOM_PX = ZOOM_STEPS[1].px;

/**
 * A candidate's chosen text size.
 *
 * Held in component state and written to <html> — NOT persisted. A preference
 * stored on the device would be one more thing to reason about when a candidate
 * sits a second paper on a shared lab machine, and the control is one press
 * away at the top of every screen.
 *
 * This changes nothing the server knows about and nothing that is saved; it is
 * presentation, which is why it belongs in this pass.
 */
export function ZoomControl() {
  const [zoom, setZoom] = useState<ZoomKey>('md');

  const apply = useCallback((next: ZoomKey) => {
    setZoom(next);
    const step = ZOOM_STEPS.find((candidate) => candidate.key === next);
    if (step && typeof document !== 'undefined') {
      document.documentElement.style.setProperty('--font-base', step.px);
    }
  }, []);

  /*
    The runner sets its own base on mount and gives it back on unmount.

    The consoles are measured at 16px to match the reference design; a question
    paper is not, because §10's reading comfort is about the thing a candidate
    stares at for two hours. So the default here is applied rather than merely
    assumed — without this, lowering the application's :root base would silently
    shrink every exam paper, which is the one place that must not happen.
  */
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const root = document.documentElement;
    root.style.setProperty('--font-base', DEFAULT_ZOOM_PX);
    // Leaving the runner must not leave the rest of the portal rescaled.
    return () => {
      root.style.removeProperty('--font-base');
    };
  }, []);

  return (
    <div className="zoom-control" role="group" aria-label="Text size">
      {ZOOM_STEPS.map((step) => (
        <button
          key={step.key}
          type="button"
          className={step.className}
          aria-pressed={zoom === step.key}
          title={step.title}
          onClick={() => apply(step.key)}
          data-testid={`zoom-${step.key}`}
        >
          <span aria-hidden="true">{step.label}</span>
          <span className="sr-only">{step.title}</span>
        </button>
      ))}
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

/**
 * The five palette states (docs/BUILD-SPEC.md §10).
 *
 * Each carries THREE independent signals — a colour, a silhouette (set by the
 * class, in globals.css) and a glyph — so none of them is load-bearing on its
 * own. The number is always shown as well, which is what a candidate actually
 * navigates by.
 *
 * `answered_marked` is a ✓, not a flag: the question that matters to a
 * candidate looking at it is "does this still count?", and it does — a marked
 * answer is evaluated exactly like any other. The purple says it is flagged;
 * the green badge in the corner says it is answered.
 */
export const PALETTE_LEGEND: Record<
  PaletteState,
  { label: string; className: string; glyph: string }
> = {
  not_visited: { label: 'Not visited', className: 'pal-not-visited', glyph: '' },
  not_answered: { label: 'Not answered', className: 'pal-not-answered', glyph: '✕' },
  answered: { label: 'Answered', className: 'pal-answered', glyph: '✓' },
  marked: { label: 'Marked for review', className: 'pal-marked', glyph: '⚑' },
  answered_marked: {
    label: 'Answered & marked',
    className: 'pal-answered-marked',
    // The flag, like `marked`. The green ✓ badge is drawn by CSS on top of it.
    glyph: '⚑',
  },
};

export function Palette({
  states,
  counts,
  position,
  reachable,
  onJump,
}: {
  states: PaletteState[];
  counts: Record<PaletteState, number>;
  position: number;
  /**
   * Pass 10. Which positions the candidate may still open, decided by
   * `lib/engine`'s `canNavigateTo()` from the server's section state.
   *
   * Optional, and absent means "all of them": a free, exam-timed paper renders
   * exactly the palette Pass 3 shipped.
   */
  reachable?: boolean[];
  onJump: (position: number) => void;
}) {
  /**
   * Pass 14. Whether the MOBILE bottom sheet is expanded.
   *
   * Inert above 48rem — the CSS simply does not read `data-sheet-open` there —
   * so this can never hide the palette on a desktop. Collapsed by default on a
   * phone so the question, not the navigation, owns the screen.
   */
  const [sheetOpen, setSheetOpen] = useState(false);

  const answered = counts.answered + counts.answered_marked;

  return (
    <aside
      className="palette-sheet"
      data-sheet-open={sheetOpen ? 'true' : 'false'}
      aria-label="Question palette"
    >
      <button
        type="button"
        className="palette-sheet-toggle"
        aria-expanded={sheetOpen}
        aria-controls="palette-body"
        onClick={() => setSheetOpen((shown) => !shown)}
        data-testid="palette-sheet-toggle"
      >
        <span>
          Question {position} of {states.length}
        </span>
        <span className="muted">
          {answered} answered · {counts.marked + counts.answered_marked} marked
        </span>
      </button>

      <div className="palette" id="palette-body">
        <h2>Questions</h2>

        <ol className="palette-grid">
          {states.map((state, index) => {
            const number = index + 1;
            const legend = PALETTE_LEGEND[state];
            /*
              A closed question is DISABLED, not hidden. Removing it would hide
              how long the paper is and leave a candidate counting questions that
              are not there; "you cannot go back to this one" is the information.
            */
            const open = reachable === undefined || reachable[index] !== false;
            return (
              <li key={number}>
                <button
                  type="button"
                  className={`palette-cell ${legend.className}${number === position ? ' is-current' : ''}${open ? '' : ' is-closed'}`}
                  aria-label={`Question ${number}, ${legend.label}${open ? '' : ', closed'}`}
                  aria-current={number === position ? 'true' : undefined}
                  disabled={!open && number !== position}
                  data-state={state}
                  data-reachable={open ? 'true' : 'false'}
                  data-testid={`palette-${number}`}
                  onClick={() => onJump(number)}
                >
                  <span aria-hidden="true">{number}</span>
                  {/*
                    The glyph is the state's third channel, beside colour and
                    silhouette. aria-hidden because the button's aria-label
                    already names the state in words.
                  */}
                  {legend.glyph ? (
                    <span className="palette-cell-glyph" aria-hidden="true">
                      {legend.glyph}
                    </span>
                  ) : null}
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
                >
                  {PALETTE_LEGEND[state].glyph}
                </span>
              </dt>
              <dd>
                {PALETTE_LEGEND[state].label}
                <strong data-testid={`count-${state}`}> {counts[state]}</strong>
              </dd>
            </div>
          ))}
        </dl>
      </div>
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
    <main className="shell" style={{ maxWidth: '36rem' }} data-testid="receipt">
      <ExamBrandBar />

      <div className="topbar">
        <h1>Exam submitted</h1>
      </div>

      {/* The one unambiguous thing on the screen: it is done, and it is safe. */}
      <p className="receipt-seal" role="status">
        <span className="receipt-seal-mark" aria-hidden="true">
          ✓
        </span>
        Your answers have been submitted successfully.
      </p>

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
