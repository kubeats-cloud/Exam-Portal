'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { ExamBrandBar } from '@/app/_components/brand';
import type { PaletteState } from '@/lib/engine';
import { formatRemaining } from '@/lib/engine';
import type { SaveStatus } from './use-exam-session';
import { ReceiptResult } from './receipt-result';
import { CheckIcon, Icon } from '@/app/_components/icons';
import { useDialogFocus } from '@/app/_components/overlay';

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
      {formatRemaining(remaining)}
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
  checksPassed,
  declared,
  idCaptured,
  faceCaptured,
}: {
  current: 'ready' | 'identity';
  identityStep: boolean;
  /** The real system check's verdict — null while it is still running. */
  checksPassed?: boolean | null;
  declared?: boolean;
  idCaptured?: boolean;
  faceCaptured?: boolean;
}) {
  /*
    The reference's six readiness steps: Instructions, System check, ID
    verification, Live photograph, Declaration, Ready to begin. Two of them
    belong to the identity check, so a paper that does not ask for one shows
    four — it would be worse to show a step nobody can reach than to show a
    shorter list.
  */
  const steps: { label: string; state: 'complete' | 'active' | '' }[] = [
    { label: 'Instructions', state: 'complete' },
    {
      label: 'System check',
      state: checksPassed === null || checksPassed === undefined ? 'active' : 'complete',
    },
    ...(identityStep
      ? ([
          {
            label: 'ID verification',
            state: idCaptured ? 'complete' : current === 'identity' ? 'active' : '',
          },
          {
            label: 'Live photograph',
            state: faceCaptured ? 'complete' : current === 'identity' && idCaptured ? 'active' : '',
          },
        ] as { label: string; state: 'complete' | 'active' | '' }[])
      : []),
    { label: 'Declaration', state: declared ? 'complete' : current === 'ready' ? 'active' : '' },
    {
      label: 'Ready to begin',
      state: declared && (!identityStep || faceCaptured) ? 'active' : '',
    },
  ];

  /*
    An INFORMATIONAL rail, not a wizard: it labels the panels that are already
    on the page rather than hiding five of them behind a Continue button. Pass
    14 established the distinction, and it matters more here than anywhere —
    every one of these panels is something a candidate is entitled to read
    before the timer starts, and a step that has to be clicked through is a step
    somebody skips.
  */
  return (
    <div className="panel" aria-label="Before your exam">
      <h3>Preparation checklist</h3>
      <ol className="steps stepper spaced">
        {steps.map((step, index) => (
          <li
            className={`step ${step.state}`.trim()}
            key={step.label}
            aria-current={step.state === 'active' ? 'step' : undefined}
            data-done={step.state === 'complete' ? 'true' : undefined}
          >
            <span className="circle" aria-hidden="true">
              {step.state === 'complete' ? <CheckIcon size={15} /> : index + 1}
            </span>
            {step.label}
          </li>
        ))}
      </ol>
    </div>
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
          className={`icon-btn ${step.className}`}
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
  { label: string; className: string; cellClass: string; glyph: string }
> = {
  not_visited: { label: 'Not visited', className: 'pal-not-visited', cellClass: '', glyph: '' },
  not_answered: {
    label: 'Not answered',
    className: 'pal-not-answered',
    cellClass: 'visited',
    glyph: '✕',
  },
  answered: {
    label: 'Answered',
    className: 'pal-answered',
    cellClass: 'answered',
    glyph: '✓',
  },
  marked: {
    label: 'Marked for review',
    className: 'pal-marked',
    cellClass: 'review',
    glyph: '⚑',
  },
  answered_marked: {
    label: 'Answered & marked',
    className: 'pal-answered-marked',
    // The reference's "review" ground; the green tick badge is drawn by CSS.
    cellClass: 'review pal-answered-marked',
    glyph: '⚑',
  },
};

export function Palette({
  states,
  counts,
  position,
  reachable,
  onJump,
  onReview,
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
  /** Opens the submission summary — the reference's "Review submission". */
  onReview?: () => void;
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

      <section className="panel palette" id="palette-body">
        <div className="panel-head">
          <h3>Question palette</h3>
          <span className="small" data-testid="palette-count">
            {answered} / {states.length}
          </span>
        </div>

        <div
          className="bar"
          role="meter"
          aria-valuenow={answered}
          aria-valuemin={0}
          aria-valuemax={states.length}
          aria-label="Questions answered"
        >
          <div style={{ width: `${states.length ? (answered / states.length) * 100 : 0}%` }} />
        </div>

        <ol className="palette-grid q-grid spaced">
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
                  className={`qnum ${legend.cellClass}${number === position ? ' current is-current' : ''}${open ? '' : ' is-closed'}`}
                  aria-label={`Question ${number}, ${legend.label}${open ? '' : ', closed'}`}
                  aria-current={number === position ? 'true' : undefined}
                  disabled={!open && number !== position}
                  data-state={state}
                  data-reachable={open ? 'true' : 'false'}
                  data-testid={`palette-${number}`}
                  onClick={() => {
                    // On a phone the sheet covers the question just chosen.
                    setSheetOpen(false);
                    onJump(number);
                  }}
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

        <dl className="palette-legend legend">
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

        {onReview ? (
          <button
            className="btn outline"
            type="button"
            style={{ width: '100%' }}
            onClick={onReview}
            data-testid="palette-review"
          >
            Review submission
          </button>
        ) : null}
      </section>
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
  error,
  onConfirm,
  onCancel,
}: {
  summary: { total: number; answered: number; unanswered: number; marked: number };
  remaining: number;
  busy: boolean;
  /** Why the last try did not submit. Shown here, not behind the dialog. */
  error: string | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panel = useDialogFocus(true, busy ? undefined : onCancel);

  return (
    <div className="modal-back" role="presentation">
      <div
        ref={panel}
        tabIndex={-1}
        className="modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="summary-title"
        data-testid="summary-modal"
      >
        <div className="panel-head">
          <h2 id="summary-title">Review your submission</h2>
        </div>

        {/* The reference's three tiles, over this attempt's real counts. */}
        <div className="grid g3">
          <div className="panel metric">
            <div className="row between">
              <span className="muted">Answered</span>
              <span className="metric-icon green" aria-hidden="true">
                <CheckIcon />
              </span>
            </div>
            <div className="num" data-testid="summary-answered">
              {summary.answered}
            </div>
            <small>Recorded responses</small>
          </div>

          <div className="panel metric">
            <div className="row between">
              <span className="muted">Unanswered</span>
              <span className="metric-icon amber" aria-hidden="true">
                <Icon name="file" />
              </span>
            </div>
            <div className="num" data-testid="summary-unanswered">
              {summary.unanswered}
            </div>
            <small>
              of <span data-testid="summary-total">{summary.total}</span> questions
            </small>
          </div>

          <div className="panel metric">
            <div className="row between">
              <span className="muted">Marked</span>
              <span className="metric-icon purple" aria-hidden="true">
                <Icon name="flag" />
              </span>
            </div>
            <div className="num" data-testid="summary-marked">
              {summary.marked}
            </div>
            <small>For review</small>
          </div>
        </div>

        <div className="notice spaced">
          <Icon name="clock" />
          <div>
            Time remaining: <b>{formatRemaining(remaining)}</b>. Once submitted, your answers are
            final and cannot be changed.
          </div>
        </div>

        {error ? (
          <p className="alert" role="alert" data-testid="submit-error">
            {error}
          </p>
        ) : null}

        <div className="modal-footer">
          <button
            className="btn outline"
            type="button"
            onClick={onCancel}
            disabled={busy}
          >
            Back to the exam
          </button>
          <button
            className="btn primary"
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

  const suspended = submitReason === 'integrity_suspended';

  const headline = suspended
    ? 'Submitted for review'
    : submitReason === 'invigilator'
      ? 'Submitted by an invigilator'
      : auto
        ? 'Time expired — submitted'
        : 'Submitted';

  return (
    <main className="exam-shell" data-testid="receipt">
      <ExamBrandBar />

      <div className="content" style={{ maxWidth: '52rem' }}>
        <div className="page-head">
          <div>
            <h1>Submission receipt</h1>
            <p>Your attempt is finalised.</p>
          </div>
        </div>

        {/* The one unambiguous thing on the screen: it is done, and it is safe. */}
        <section className="panel" style={{ textAlign: 'center' }}>
          <div
            className={suspended ? 'receipt-seal receipt-seal-mark' : 'receipt-seal'}
            role="status"
          >
            <Icon name={suspended ? 'alert' : 'check'} size={42} />
          </div>

          <h2>{headline}</h2>

          <p className="spaced" data-testid="receipt-reason">
            {suspended
              ? 'This exam was suspended and submitted because the exam rules were broken too many times. Your answers are saved and an invigilator will review it.'
              : submitReason === 'invigilator'
                ? 'An invigilator submitted this exam on your behalf.'
                : auto
                  ? 'Your time ran out, so the exam was submitted automatically. Everything you answered was saved.'
                  : 'Your answers have been submitted successfully.'}
          </p>

          <div className="grid g3 spaced">
            <div className="panel metric">
              <div className="row between">
                <span className="muted">Answered</span>
                <span className="metric-icon green" aria-hidden="true">
                  <CheckIcon />
                </span>
              </div>
              <div className="num">{answered}</div>
              <small>Of {total} questions</small>
            </div>

            <div className="panel metric">
              <div className="row between">
                <span className="muted">Submitted</span>
                <span className="metric-icon" aria-hidden="true">
                  <Icon name="clock" />
                </span>
              </div>
              <div className="num" style={{ fontSize: '1.05rem' }} data-testid="receipt-time">
                {when}
              </div>
              <small>{timezone}</small>
            </div>

            <div className="panel metric">
              <div className="row between">
                <span className="muted">Status</span>
                <span
                  className={suspended ? 'metric-icon red' : 'metric-icon green'}
                  aria-hidden="true"
                >
                  <Icon name="shield" />
                </span>
              </div>
              <div className="num" style={{ fontSize: '1.3rem' }}>
                {suspended ? 'Under review' : 'Finalised'}
              </div>
              <small>This attempt is closed</small>
            </div>
          </div>

          <div className="line" />

          <div className="check-row">
            <span>Submission reference</span>
            <b>
              <code data-testid="receipt-reference">{reference}</code>
            </b>
          </div>
          <div className="check-row">
            <span>Submission status</span>
            <span className={suspended ? 'badge amber' : 'badge green'}>
              {suspended ? 'Held for review' : 'Finalised'}
            </span>
          </div>

          <p className="small spaced">
            Keep the reference above. Your result will appear once it is released.
          </p>
        </section>

        {/* The score, when it is out. Held until then — see ReceiptResult. */}
        <section className="panel spaced">
          <ReceiptResult attemptId={attemptId} timezone={timezone} />
        </section>

        <div className="row spaced">
          <Link className="btn primary" href="/student">
            Return to my dashboard
          </Link>
          <Link className="btn outline" href="/student/results">
            My results
          </Link>
        </div>
      </div>
    </main>
  );
}
