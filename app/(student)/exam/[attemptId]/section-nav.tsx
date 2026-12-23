'use client';

import { formatRemaining, timerState } from '@/lib/engine';
import { useDialogFocus } from '@/app/_components/overlay';
import type { ExamModeStateView, SectionView } from '@/lib/engine';

/**
 * Section navigation and the per-section timer (Pass 10, BUILD-SPEC §14).
 *
 * Presentation only, like everything else in the runner: every question it looks
 * like it is answering — may this section be opened, is it locked, how long is
 * left, what does leaving cost — was answered by `lib/engine` from state the
 * SERVER holds, and arrives here as a prop. The component renders and reports
 * the press upward.
 *
 * The per-section countdown is `section.deadlineAt − serverNow`, advanced by the
 * same monotonic sync point as the exam clock (see `useExamSession`), never by
 * the device wall clock.
 */

const STATUS_LABEL: Record<SectionView['status'], string> = {
  not_started: 'Not started',
  active: 'Open',
  // A section whose clock has run out but whose lock has not been recorded yet
  // is closed in every way that matters to the candidate, so it reads the same.
  expired: 'Time ended',
  locked: 'Closed',
};

function lockSentence(section: SectionView): string {
  if (section.status === 'expired' || section.lockReason === 'expired') {
    return `The time for "${section.title}" has ended. Your answers in it have been saved and can no longer be changed.`;
  }
  if (section.lockReason === 'submitted') {
    return `You finished "${section.title}". It cannot be reopened.`;
  }
  return `"${section.title}" is closed and cannot be reopened.`;
}

/**
 * The section tabs, the current section's own timer, and the Finish button.
 *
 * Rendered only when the exam HAS section state — a free, exam-timed paper gets
 * nothing, which is what every exam published before this pass looked like.
 */
export function SectionBar({
  state,
  currentSectionId,
  sectionRemaining,
  busy,
  onOpen,
  onFinish,
}: {
  state: ExamModeStateView;
  /** The section the candidate's cursor is in, which may not be the server's. */
  currentSectionId: string | null;
  /** Milliseconds left on the current section's clock; 0 when it has none. */
  sectionRemaining: number;
  busy: boolean;
  onOpen: (sectionId: string) => void;
  onFinish: (sectionId: string) => void;
}) {
  const sections = state.sections;
  if (sections.length === 0) return null;

  const current = sections.find((section) => section.sectionId === currentSectionId) ?? null;
  const sectional = state.mode.navigation === 'sectional';
  const timed = state.mode.timing === 'section';

  return (
    <nav className="section-bar" aria-label="Sections" data-testid="section-bar">
      <ol className="section-tabs">
        {sections.map((section) => {
          const isCurrent = section.sectionId === currentSectionId;
          const closed = section.status === 'locked' || section.status === 'expired';

          return (
            <li key={section.sectionId}>
              <button
                type="button"
                className={`section-tab${isCurrent ? ' is-current' : ''}${closed ? ' is-locked' : ''}`}
                /**
                 * A closed section's tab is DISABLED, not hidden. Hiding it
                 * would hide how long the paper is and leave a candidate
                 * wondering where their first section went; the lock state is
                 * the information.
                 */
                disabled={busy || closed || (!isCurrent && !section.reachable)}
                aria-current={isCurrent ? 'step' : undefined}
                aria-label={`${section.title}, ${STATUS_LABEL[section.status]}`}
                data-status={section.status}
                data-testid={`section-tab-${section.ord}`}
                onClick={() => onOpen(section.sectionId)}
              >
                <span className="section-tab-title">{section.title}</span>
                <span className="section-tab-meta">
                  {closed ? (
                    <span aria-hidden="true">
                      {section.lockReason === 'submitted' ? '✓ done' : '⏱ ended'}
                    </span>
                  ) : timed && section.deadlineAt !== null ? (
                    <span aria-hidden="true">
                      {/* The open section ticks; the server's figure is as old as
                          the last heartbeat. */}
                      {formatRemaining(isCurrent ? sectionRemaining : section.remainingMs)}
                    </span>
                  ) : (
                    <span aria-hidden="true">
                      {section.positions.length}{' '}
                      {section.positions.length === 1 ? 'question' : 'questions'}
                    </span>
                  )}
                </span>
              </button>
            </li>
          );
        })}
      </ol>

      {current && timed && current.deadlineAt !== null ? (
        <div
          className="section-timer"
          role="timer"
          aria-live="off"
          aria-label={`Time left in ${current.title}: ${formatRemaining(sectionRemaining)}`}
          data-timer-state={timerState(sectionRemaining)}
          data-testid="section-timer"
        >
          <span className="exam-timer-label">{current.title}</span>
          <strong>{formatRemaining(sectionRemaining)}</strong>
        </div>
      ) : null}

      {current && sectional && !state.mode.allowSectionReentry ? (
        <button
          className="btn outline"
          type="button"
          disabled={busy}
          data-testid="finish-section"
          onClick={() => onFinish(current.sectionId)}
        >
          Finish {current.title} &amp; continue →
        </button>
      ) : null}
    </nav>
  );
}

/**
 * The confirmation a candidate sees before leaving a section that will lock.
 *
 * It names the section and says what is lost, because "Are you sure?" with no
 * object is not a question. The counts come from the runner, which gets them
 * from the engine's palette maths.
 */
export function LeaveSectionModal({
  section,
  unanswered,
  nextTitle,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  section: SectionView;
  unanswered: number;
  nextTitle: string | null;
  busy: boolean;
  /** Why the last try did not finish it. Shown here, not behind the dialog. */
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
        aria-labelledby="leave-section-title"
        data-testid="leave-section-modal"
      >
        <h2 id="leave-section-title">Finish &ldquo;{section.title}&rdquo;?</h2>

        <p>
          This section will be <strong>locked</strong>. You will not be able to return to it or
          change any answer in it.
        </p>

        {unanswered > 0 ? (
          <p className="alert" role="alert" data-testid="leave-section-unanswered">
            <strong>
              {unanswered} question{unanswered === 1 ? '' : 's'} in this section{' '}
              {unanswered === 1 ? 'is' : 'are'} unanswered.
            </strong>{' '}
            {unanswered === 1 ? 'It' : 'They'} will be marked as not attempted.
          </p>
        ) : null}

        <p className="muted">
          {nextTitle
            ? `You will move on to "${nextTitle}".`
            : 'This is the last section, so you will then be able to submit your exam.'}
        </p>

        {error ? (
          <p className="alert" role="alert" data-testid="leave-section-error">
            {error}
          </p>
        ) : null}

        <div className="modal-footer">
          <button
            className="btn outline"
            type="button"
            disabled={busy}
            onClick={onCancel}
            data-testid="leave-section-cancel"
          >
            Stay in this section
          </button>
          <button
            className="btn danger"
            type="button"
            disabled={busy}
            onClick={onConfirm}
            data-testid="leave-section-confirm"
          >
            {busy ? 'Finishing…' : 'Finish and continue'}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Shown in place of the question when the cursor sits in a section the server
 * has closed.
 *
 * A candidate whose section expired while they were offline comes back to this
 * rather than to a question that silently refuses to save — the Pass 3 rule that
 * the runner never shows a usable paper it cannot write to.
 */
export function LockedSectionNotice({
  section,
  nextTitle,
  busy,
  onContinue,
}: {
  section: SectionView;
  nextTitle: string | null;
  busy: boolean;
  onContinue: (() => void) | null;
}) {
  return (
    <section className="panel" role="status" data-testid="locked-section-notice">
      <h2>{section.title} is closed</h2>
      <p>{lockSentence(section)}</p>
      {onContinue && nextTitle ? (
        <button
          className="btn primary"
          type="button"
          disabled={busy}
          data-testid="locked-section-continue"
          onClick={onContinue}
        >
          Continue to {nextTitle} →
        </button>
      ) : (
        <p className="muted" style={{ marginBottom: 0 }}>
          There are no further sections open. You can submit your exam from the Submit button.
        </p>
      )}
    </section>
  );
}

/** The mode's rules, stated on the ready screen before the declaration. */
export function ExamModeNotice({ lines }: { lines: string[] }) {
  if (lines.length === 0) return null;
  return (
    <section className="panel" data-testid="exam-mode-rules">
      <h2>How this paper is answered</h2>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </section>
  );
}
