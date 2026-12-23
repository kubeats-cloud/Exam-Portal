'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AttemptStateView, IntegrityView, ResponseValue } from '@/lib/contracts';
import type {
  ExamModeStateView,
  PaletteState,
  ProctoringStateView,
  SectionRuntime,
} from '@/lib/engine';
import { describeExamMode, nextOpenSection } from '@/lib/engine';
import { ExamBrandBar } from '@/app/_components/brand';
import { useExamSession } from './use-exam-session';
import { useIntegrity } from './use-integrity';
import { useProctoring } from './use-proctoring';
import { IdentityCheck } from './identity-check';
import {
  ExamModeNotice,
  LeaveSectionModal,
  LockedSectionNotice,
  SectionBar,
} from './section-nav';
import {
  ExamTimer,
  Palette,
  QuestionView,
  Receipt,
  SaveChip,
  PreExamSteps,
  SummaryModal,
  ZoomControl,
} from './components';
import {
  IntegrityChip,
  IntegrityWarningOverlay,
  PausedOverlay,
  SuspendedScreen,
  SupersededScreen,
} from './integrity-components';
import { Icon } from '@/app/_components/icons';
import { BrandMark } from '@/app/_components/brand';

/**
 * The student runner (docs/BUILD-SPEC.md §10).
 *
 * Screens: system check + declaration → (identity check) → the exam → summary →
 * receipt. The identity step appears only on a proctored exam, and only until
 * it is satisfied or waived (§15.1).
 *
 * Pass 10 adds the section bar: tabs, the per-section timer, and the
 * confirmation before leaving a section that will lock. Every rule it appears to
 * apply — which tab is reachable, whether the cursor may move back, how long
 * this section has left — is decided by `lib/engine` from state the SERVER
 * holds, and arrives here through `useExamSession`.
 *
 * Everything the candidate relies on is server-authoritative: the paper comes
 * from the server, the clock is `deadline_at − server_now`, and the submission is
 * whatever the server says it is. The one thing that lives on the device is the
 * outbox, and that exists precisely so a network drop cannot cost an answer.
 */
export function ExamRunner({
  attemptId,
  initial,
  candidateName,
}: {
  attemptId: string;
  initial: AttemptStateView;
  candidateName: string;
}) {
  const session = useExamSession(attemptId, initial);
  const [showSummary, setShowSummary] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [receipt, setReceipt] = useState<{ reference: string; submittedAt: string; answered: number } | null>(null);
  /**
   * Pass 9. Has the candidate moved past the declaration?
   *
   * Held HERE rather than inside `ReadyScreen`, because on a proctored exam the
   * declaration is no longer the last screen before the clock — the identity
   * check is — and the runner is what decides which one to render.
   */
  const [declared, setDeclared] = useState(false);
  const [startingExam, setStartingExam] = useState(false);
  /**
   * Pass 10. The section the candidate has asked to leave, under sectional
   * navigation.
   *
   * Held here rather than inside the section bar because leaving is confirmed by
   * a modal that covers the paper, and because the confirmation needs the
   * unanswered count — which comes from the engine's palette maths on the
   * session, not from the bar.
   */
  const [leavingSection, setLeavingSection] = useState<string | null>(null);

  /**
   * T1 integrity (Pass 5).
   *
   * The hook watches and reports; the SERVER counts and decides. Both callbacks
   * below do the same thing — ask the server what the truth now is — because
   * neither a suspension nor a supersession is something this component is
   * entitled to conclude on its own.
   */
  const { setIntegrity, reload } = session;
  const onIntegrityUpdate = useCallback(
    (view: IntegrityView) => setIntegrity(view),
    [setIntegrity],
  );
  const onServerTookOver = useCallback(() => {
    void reload();
  }, [reload]);

  const integrity = useIntegrity({
    attemptId,
    sessionId: session.sessionId,
    state: session.integrity,
    active: session.isLive && !session.paused,
    onUpdate: onIntegrityUpdate,
    onSuspended: onServerTookOver,
    onSuperseded: onServerTookOver,
  });

  /**
   * Pass 9. Periodic stills, on a proctored exam only.
   *
   * `active` is everything that must be true for a candidate to be photographed:
   * the paper is live, the clock is running, and this tab is the one sitting the
   * exam. A paused candidate has stepped away with permission — photographing
   * them while an invigilator deals with a fire alarm is not proctoring, and
   * `record_proctor_snapshot()` refuses it in SQL as well.
   */
  const snapshots = useProctoring({
    attemptId,
    proctoring: session.state.proctoring,
    active: session.isLive && !session.paused && session.sessionValid !== false,
    durationSec: Math.ceil(session.state.durationSec * session.state.timeMultiplier),
  });

  /**
   * DERIVED from the server's status, not held in state.
   *
   * The server is the authority on whether this attempt is finished, so the
   * screen follows it. An auto-submit that lands while the tab is open moves the
   * candidate to the receipt on the next render, with no effect to synchronise
   * and no window where the two disagree.
   */
  const proctoring = session.state.proctoring;

  /**
   * The identity check sits BETWEEN the declaration and the clock.
   *
   * Not before it: the declaration and the system check are what a candidate
   * reads first in every exam, proctored or not, and the instructions are where
   * they learn what this paper involves. Not after it either — §15.1 is explicit
   * that the timer starts only once the check is done. So: ready → identity →
   * exam, and the step is absent entirely from an unproctored exam.
   *
   * ## Why this is not `!gate.allowed`
   *
   * The first version keyed the step on the gate, which bounced the candidate
   * back to the ready screen the instant their second photograph landed — the
   * gate became satisfied, the step vanished, and the button that actually
   * starts the exam went with it. The step is a property of the EXAM (does it
   * ask?), not of how far through it this candidate is; the screen inside it is
   * what tracks that, and the gate is what the Continue button is enabled by.
   *
   * A WAIVER removes the step, because there is then nothing to ask for and
   * nothing to show — a candidate whose check an invigilator waived should press
   * "I am ready" and start, not be walked through a screen that no longer
   * applies to them.
   */
  const identityStep =
    session.state.status === 'PRECREATED' &&
    proctoring !== null &&
    proctoring.identityCheck &&
    proctoring.bypassedAt === null;

  const screen: 'ready' | 'identity' | 'exam' | 'receipt' = session.isFinal
    ? 'receipt'
    : session.state.status !== 'PRECREATED'
      ? 'exam'
      : declared && identityStep
        ? 'identity'
        : 'ready';

  const questions = session.state.questions;
  const questionByPosition = useMemo(() => {
    const map = new Map<number, (typeof questions)[number]>();
    for (const question of questions) map.set(question.position, question);
    return map;
  }, [questions]);

  /**
   * A superseded session is checked FIRST.
   *
   * The tab that was taken over must stop showing a usable paper immediately —
   * it cannot save anything, so leaving the questions on screen would invite a
   * candidate to answer into a void. It is not a receipt either: the exam is
   * very much still running, just not here.
   */
  if (integrity.superseded || session.sessionValid === false) {
    return <SupersededScreen />;
  }

  if (session.state.submitReason === 'integrity_suspended') {
    return (
      <SuspendedScreen
        reference={reference(attemptId)}
        answered={receipt?.answered ?? session.summary.answered}
        total={session.state.totalItems}
      />
    );
  }

  if (screen === 'receipt') {
    const answered = receipt?.answered ?? session.summary.answered;
    return (
      <Receipt
        attemptId={attemptId}
        reference={receipt?.reference ?? reference(attemptId)}
        submittedAt={receipt?.submittedAt ?? session.state.submittedAt ?? new Date().toISOString()}
        timezone={session.state.schedule?.timezone ?? 'UTC'}
        answered={answered}
        total={session.state.totalItems}
        auto={session.state.status === 'AUTO_SUBMITTED'}
        submitReason={session.state.submitReason}
      />
    );
  }

  if (screen === 'ready') {
    return (
      <ReadyScreen
        state={session.state}
        candidateName={candidateName}
        fatal={session.fatal}
        integrity={session.integrity}
        proctoring={proctoring}
        identityStep={identityStep}
        /*
          Pass 10. The navigation and timing rules are stated BEFORE the
          declaration is signed, for the Pass 5 reason: agreeing to a rule you
          have not been shown is not agreeing to anything, and "you cannot go
          back" is a poor thing to discover on question four. The sentences are
          the ENGINE's.
        */
        modeLines={describeExamMode(session.mode, session.sections?.sections.length ?? 0)}
        onStart={async () => {
          /**
           * On a proctored exam this button does NOT start the clock — it moves
           * to the identity check, which is the screen that starts it. The
           * fullscreen request therefore moves with it: browsers grant
           * fullscreen only from a user gesture, so it has to be asked for on
           * whichever press is the last one before the paper appears.
           */
          if (identityStep) {
            setDeclared(true);
            return;
          }

          /**
           * Fullscreen is requested HERE, inside the click handler, because
           * browsers grant it only from a user gesture. Asking after the start
           * round trip would be asking from a promise callback, which Chrome
           * and Firefox both refuse — the request would silently do nothing and
           * the candidate would then be warned for leaving a mode they were
           * never put into.
           */
          if (session.integrity?.fullscreenRequired) await integrity.enterFullscreen();
          // No screen to set: `screen` follows the status the server returns.
          await session.start();
        }}
      />
    );
  }

  if (screen === 'identity' && proctoring) {
    return (
      <IdentityCheck
        proctoring={proctoring}
        scheduleName={session.state.schedule?.name ?? ''}
        candidateName={candidateName}
        fatal={session.fatal}
        starting={startingExam}
        onConsent={async (decision) => {
          await session.recordConsent(decision);
        }}
        onCapture={(kind, file) => session.uploadIdentityCapture(kind, file)}
        onStart={async () => {
          setStartingExam(true);
          /**
           * The last gesture before the paper, so this is where fullscreen is
           * asked for on a proctored exam (see the ReadyScreen handler).
           */
          if (session.integrity?.fullscreenRequired) await integrity.enterFullscreen();
          await session.start();
          setStartingExam(false);
        }}
      />
    );
  }

  const openSummary = () => {
    session.clearSubmitError();
    setShowSummary(true);
  };

  const current = session.currentItem
    ? questionByPosition.get(session.position) ?? null
    : null;

  return (
    <div className="exam-shell">
      {/*
        The exam chrome — the reference's `.exam-top` and `.exam-strip`.

        Brand, then the paper and who is sitting it, then TIME REMAINING and the
        way out. The strip under it carries the things that change while the
        paper is open: what the outbox is doing, the integrity count, the text
        size, and the camera chip on a proctored sitting.
      */}
      <header className="exam-top">
        <BrandMark />

        <div>
          <b>{session.state.schedule?.name || 'Examination'}</b>
          <div>
            <small>
              {candidateName}
              {session.currentSection ? ` · ${session.currentSection.title}` : ''}
            </small>
          </div>
        </div>

        <div className="row">
          <div>
            <small>TIME REMAINING</small>
            <ExamTimer remaining={session.remaining} state={session.timer} />
          </div>
          <button
            className="btn outline"
            type="button"
            onClick={openSummary}
            data-testid="open-submit"
          >
            Submit exam
          </button>
        </div>
      </header>

      <div className="exam-strip">
        <div className="row">
          <SaveChip status={session.saveStatus} pending={session.pending} />
          {session.online ? (
            <span className="badge green">Online</span>
          ) : (
            <span className="badge amber">Offline — stored on this device</span>
          )}
        </div>

        <div className="row">
          {/*
            Pass 9. A candidate on a proctored exam can see that the camera is
            doing what the consent screen said it would, and how many stills
            have been taken. Not decoration: "you are being photographed
            periodically" is a promise, and a promise with no visible evidence
            is one a candidate has to take on trust for three hours.
          */}
          {proctoring?.liveSnapshots && proctoring.consent === 'consented' ? (
            <span
              className="flag-count"
              data-tone={snapshots.unavailable ? 'warn' : 'clear'}
              data-testid="snapshot-chip"
              title={
                snapshots.unavailable ??
                `A still is taken about every ${Math.round(
                  (proctoring.snapshotIntervalSec ?? 0) / 60,
                )} min. Only the invigilators can see them.`
              }
            >
              <Icon name="camera" size={15} /> {snapshots.taken}
            </span>
          ) : null}
          {session.integrity ? <IntegrityChip state={session.integrity} /> : null}
          {/* §10: A− / A / A+. Presentation only — it rescales the page and
              touches nothing the server knows about. */}
          <ZoomControl />
        </div>
      </div>

      {snapshots.unavailable ? (
        <p className="alert" role="status" data-testid="snapshot-unavailable">
          {snapshots.unavailable} Your answers are unaffected and you will not be penalised — keep
          working.
        </p>
      ) : null}

      {!session.online ? (
        <p className="alert offline-banner" role="status" data-testid="offline-banner">You are offline. Keep working: your answers are saved on this device and will be sent when you reconnect.</p>
      ) : null}

      {session.signedOut ? (
        <p className="alert" role="alert" data-testid="signed-out-banner">
          You have been signed out, so answers are waiting on this device.{' '}
          <a href="/login" target="_blank" rel="noreferrer">
            Sign in again in a new tab
          </a>{' '}
          and keep this page open. They are sent as soon as you do.
        </p>
      ) : null}

      {session.fatal ? (
        <p className="alert" role="alert">
          {session.fatal}
        </p>
      ) : null}

      {/*
        Pass 10. The section bar appears only on a paper that HAS sections as a
        unit — sectional navigation or a clock per section. A free, exam-timed
        paper (every exam published before this pass) renders exactly what it did
        in Pass 3.
      */}
      {session.sectionedExam && session.sections ? (
        <SectionBar
          state={session.sections}
          currentSectionId={session.currentSection?.sectionId ?? null}
          sectionRemaining={session.sectionRemaining}
          busy={session.sectionBusy}
          onOpen={(sectionId) => {
            /*
              Opening a DIFFERENT section under sectional navigation means
              leaving this one, which locks it — so it is confirmed first. Any
              other case (free navigation, or re-entry the author allowed) is
              just a move.
            */
            const leaving =
              session.sections?.mode.navigation === 'sectional' &&
              !session.sections.mode.allowSectionReentry &&
              session.currentSection !== null &&
              session.currentSection.sectionId !== sectionId &&
              session.currentSection.status === 'active';

            if (leaving && session.currentSection) {
              session.clearNavRefusal();
              setLeavingSection(session.currentSection.sectionId);
              return;
            }
            void session.enterSection(sectionId);
          }}
          onFinish={(sectionId) => {
            session.clearNavRefusal();
            setLeavingSection(sectionId);
          }}
        />
      ) : null}

      {session.navRefusal && !leavingSection ? (
        <p className="alert" role="alert" data-testid="nav-refusal">
          {session.navRefusal}
        </p>
      ) : null}

      <div className="exam-body">
        <main className="exam-main">
          {session.currentSectionClosed && session.currentSection ? (
            <LockedSectionNotice
              section={session.currentSection}
              nextTitle={nextSectionTitle(session.sections, session.sectionRuntimes)}
              busy={session.sectionBusy}
              onContinue={
                nextSectionId(session.sectionRuntimes) === null
                  ? null
                  : () => {
                      const next = nextSectionId(session.sectionRuntimes);
                      if (next) void session.enterSection(next);
                    }
              }
            />
          ) : current ? (
            <section className="panel">
              <QuestionView
                // A fresh control per question: a QR code, a chosen capture tab or
                // a set of test results must not carry over to the next one.
                key={current.attemptItemId}
                question={current}
                answer={session.answers[current.attemptItemId]}
                disabled={!session.isLive || session.paused}
                onAnswer={(value: ResponseValue) =>
                  void session.answer(current.attemptItemId, value)
                }
                onBlockedCopy={(kind) => integrity.observe(kind)}
                /**
                 * Pass 7. Every figure is fetched through the attempt, so the
                 * server re-authorises each request against this candidate's own
                 * paper and the browser never holds a storage key, a bank id or
                 * anything else about where the picture came from.
                 */
                mediaSrc={(assetId) => `/api/v1/attempts/${attemptId}/media/${assetId}`}
                /**
                 * Pass 8. A file or photo answer uploads to the server while the
                 * candidate is answering, so the control is handed the attempt
                 * it belongs to, the files already attached, and a way to
                 * re-read them. The list is always the SERVER's.
                 */
                artifacts={{
                  attemptId,
                  items: session.artifacts[current.attemptItemId] ?? [],
                  refresh: () => session.refreshArtifacts(current.attemptItemId),
                }}
                /**
                 * Pass 12. A coding item runs its example tests through the
                 * SERVER — the browser never holds the execution service's
                 * address, and Judge0 has no published port to reach even if it
                 * did. The callback saves the code first, so a candidate who
                 * runs and then loses the network does not lose the program.
                 */
                code={{
                  run: (language, source) =>
                    session.runCode(current.attemptItemId, language, source),
                }}
              />

              <div className="line" />

              <nav className="row between wrap exam-actions" aria-label="Question navigation">
                {/*
                  Pass 10. Previous is disabled when the MODE refuses the move,
                  not merely at position 1. Under linear navigation that is any
                  answered question left behind; under sectional it is anything
                  outside the open section. The engine decides; this renders.
                */}
                <button
                  className="btn outline"
                  type="button"
                  disabled={
                    session.position <= 1 ||
                    !session.navigateDecision(session.position - 1).allowed
                  }
                  onClick={() => session.setPosition(session.position - 1)}
                  data-testid="prev"
                >
                  ← Previous
                </button>

                <button
                  className="btn outline"
                  type="button"
                  onClick={() => void session.toggleFlag(current.attemptItemId)}
                  data-testid="mark-review"
                >
                  {session.answers[current.attemptItemId]?.flagged
                    ? 'Unmark review'
                    : 'Mark for review'}
                </button>

                {/* Files have their own Remove button, beside each file. */}
                {session.uploadItems.has(current.attemptItemId) ? null : (
                  <button
                    className="btn outline"
                    type="button"
                    disabled={!session.isLive || session.paused}
                    onClick={() => void session.answer(current.attemptItemId, null)}
                    data-testid="clear"
                  >
                    Clear
                  </button>
                )}

                <button
                  className="btn primary"
                  type="button"
                  disabled={
                    session.position >= session.items.length ||
                    !session.navigateDecision(session.position + 1).allowed
                  }
                  onClick={() => session.setPosition(session.position + 1)}
                  data-testid="next"
                >
                  Save &amp; Next →
                </button>
              </nav>

            </section>
          ) : (
            <p className="muted">Loading your paper…</p>
          )}
        </main>

        <div className="stack" style={{ alignContent: 'start' }}>
          <Palette
            states={session.paletteByPosition}
            counts={session.counts}
            position={session.position}
          /*
            Pass 10. A question in a locked section, or closed by linear
            navigation, is rendered as unreachable rather than as a destination.
            Still SHOWN: hiding it would hide how long the paper is.
          */
          reachable={session.reachableByPosition}
            onJump={(next) => session.setPosition(next)}
            onReview={openSummary}
          />

          {/*
            Session monitoring — the reference's second aside panel.

            Four facts, every one of them the SERVER's: whether this browser is
            reaching it, how many warnings it has counted, how many stills it
            has stored, and which section's clock is running. The reference's
            version is a camera placeholder and a demo badge; this one is the
            evidence behind the promises the consent screen made, which is what
            a candidate actually needs it for.
          */}
          <section className="panel" data-testid="session-monitoring">
            <div className="panel-head">
              <h3>Session monitoring</h3>
              {session.integrity?.enforced ? (
                <span className="badge amber">Monitored</span>
              ) : (
                <span className="badge gray">Not monitored</span>
              )}
            </div>

            <div className="check-row">
              <span className="row">
                <Icon name="wifi" size={17} /> Connection
              </span>
              {session.online ? (
                <span className="badge green">Online</span>
              ) : (
                <span className="badge amber">Offline</span>
              )}
            </div>

            {session.integrity?.enforced ? (
              <div className="check-row">
                <span>Warnings</span>
                <b data-testid="warning-count">
                  {session.integrity.countedEvents} / {session.integrity.maxWarnings}
                </b>
              </div>
            ) : null}

            {proctoring?.liveSnapshots && proctoring.consent === 'consented' ? (
              <div className="check-row">
                <span>Photographs taken</span>
                <b>{snapshots.taken}</b>
              </div>
            ) : null}

            {session.currentSection ? (
              <div className="check-row">
                <span>Section</span>
                <b>{session.currentSection.title}</b>
              </div>
            ) : null}

            <p className="small spaced">
              {proctoring?.liveSnapshots && proctoring.consent === 'consented'
                ? 'Still photographs only: no video, sound or face matching. Only exam staff can see them.'
                : 'No photograph, video or sound is recorded during this examination.'}
            </p>
          </section>
        </div>
      </div>

      {session.paused ? <PausedOverlay /> : null}

      {integrity.warning ? (
        <IntegrityWarningOverlay
          warning={integrity.warning}
          onAcknowledge={integrity.acknowledge}
          fullscreenRequired={session.integrity?.fullscreenRequired ?? false}
          willSuspend={session.integrity?.onExceed === 'suspend_and_submit'}
        />
      ) : null}

      {leavingSection && session.sections ? (
        (() => {
          const section =
            session.sections.sections.find((s) => s.sectionId === leavingSection) ?? null;
          if (!section) return null;
          return (
            <LeaveSectionModal
              section={section}
              /*
                The unanswered count is for THIS section, from the same palette
                maths the summary modal uses — a candidate deciding whether to
                lock a section needs to know what they are locking away.
              */
              unanswered={unansweredIn(section.positions, session.paletteByPosition)}
              nextTitle={nextSectionTitle(session.sections, session.sectionRuntimes, section.ord)}
              busy={session.sectionBusy}
              error={session.navRefusal}
              onCancel={() => {
                session.clearNavRefusal();
                setLeavingSection(null);
              }}
              onConfirm={async () => {
                const done = await session.finishSection(section.sectionId);
                if (done) setLeavingSection(null);
              }}
            />
          );
        })()
      ) : null}

      {showSummary ? (
        <SummaryModal
          summary={session.summary}
          remaining={session.remaining}
          busy={submitting}
          error={session.submitError}
          onCancel={() => setShowSummary(false)}
          onConfirm={async () => {
            setSubmitting(true);
            const result = await session.submit();
            setSubmitting(false);
            if (result) {
              setReceipt({
                reference: result.reference,
                submittedAt: result.submittedAt,
                answered: result.answered,
              });
              setShowSummary(false);
            }
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * System check, instructions and declaration. The timer does not start until the
 * candidate confirms — §10 is explicit that "I am ready" is the trigger.
 */
function ReadyScreen({
  state,
  candidateName,
  fatal,
  integrity,
  proctoring,
  identityStep,
  modeLines,
  onStart,
}: {
  state: AttemptStateView;
  candidateName: string;
  fatal: string | null;
  integrity: IntegrityView | null;
  proctoring: ProctoringStateView | null;
  /** True when the next screen is the identity check rather than the paper. */
  identityStep: boolean;
  /** Pass 10: the mode's rules, as sentences the engine wrote. */
  modeLines: string[];
  onStart: () => Promise<void>;
}) {
  const [declared, setDeclared] = useState(false);
  const [starting, setStarting] = useState(false);
  const [checks, setChecks] = useState<{ storage: boolean; online: boolean } | null>(null);

  useEffect(() => {
    // A real system check: can this browser persist answers, and is it online?
    void (async () => {
      const { outboxAvailable } = await import('./outbox');
      setChecks({
        storage: await outboxAvailable(),
        online: typeof navigator === 'undefined' ? true : navigator.onLine,
      });
    })();
  }, []);

  const minutes = Math.round((state.durationSec * state.timeMultiplier) / 60);

  return (
    <main className="exam-shell" data-testid="ready-screen">
      <ExamBrandBar />

      <div className="content" style={{ maxWidth: '64rem' }}>
        <div className="page-head">
          <div>
            <h1>Examination readiness</h1>
            <p>
              {state.schedule?.name || 'Examination'} · {candidateName} · complete every
              check before beginning
            </p>
          </div>
        </div>

        <div className="step-layout">
          <PreExamSteps
            current="ready"
            identityStep={identityStep}
            checksPassed={checks === null ? null : checks.storage && checks.online}
            declared={declared}
          />

          <div className="stack">

      <section className="panel">
        <h2>System check</h2>
        {checks === null ? (
          <p className="muted">Checking…</p>
        ) : (
          <ul className="check-list">
            <li data-ok={checks.storage} data-testid="check-storage">
              {checks.storage ? '✓' : '✕'} Local answer storage{' '}
              {checks.storage ? 'available' : 'unavailable — answers may be lost on a network drop'}
            </li>
            <li data-ok={checks.online} data-testid="check-online">
              {checks.online ? '✓' : '✕'} Network {checks.online ? 'connected' : 'offline'}
            </li>
            <li data-ok>✓ Server-synced timer</li>
          </ul>
        )}
      </section>

      <section className="panel">
        <h2>Instructions</h2>
        <ul>
          <li>
            This paper has <strong>{state.totalItems}</strong> {state.totalItems === 1 ? 'question' : 'questions'}{' '}
            worth <strong>{state.totalMarks}</strong> {state.totalMarks === 1 ? 'mark' : 'marks'}.
          </li>
          <li>
            You have <strong>
              {minutes} {minutes === 1 ? 'minute' : 'minutes'}
            </strong> once you begin
            {state.timeMultiplier > 1 ? ' (including your approved extra time)' : ''}.
          </li>
          <li>Your answers save automatically as you work.</li>
          <li>If your connection drops, keep answering. Your answers are sent when it returns.</li>
          <li>The exam submits itself when time runs out. You can also submit earlier.</li>
          <li>Use the palette on the right to move between questions and mark any for review.</li>
        </ul>
      </section>

      <ExamModeNotice lines={modeLines} />

      {/*
        The integrity rules are stated BEFORE the declaration is signed.
        A candidate agreeing to a rule they have not been shown is not a
        declaration, and "Warning 1 of 3" halfway through a paper is a poor time
        to learn that switching tabs was ever counted.
      */}
      {integrity?.enforced ? (
        <section className="panel" data-testid="integrity-rules">
          <h2>Exam conditions</h2>
          <ul>
            {integrity.fullscreenRequired ? (
              <li>
                This exam runs in <strong>full screen</strong>. It opens when you press the
                button below.
              </li>
            ) : null}
            <li>
              Leaving the exam — switching tabs or windows, or leaving full screen — is{' '}
              <strong>recorded and counted</strong>.
            </li>
            <li>
              You are allowed <strong>{integrity.maxWarnings}</strong> warning
              {integrity.maxWarnings === 1 ? '' : 's'}.{' '}
              {integrity.onExceed === 'suspend_and_submit'
                ? 'After that your exam is submitted automatically and you cannot continue.'
                : 'Each further occurrence is recorded for the invigilator.'}
            </li>
            <li>Reloading the page or changing device does not reset it.</li>
            <li>Use only one window. Opening the exam elsewhere stops this one from saving.</li>
            {integrity.countedEvents > 0 ? (
              <li data-testid="integrity-prior-count">
                <strong>
                  {integrity.countedEvents} warning
                  {integrity.countedEvents === 1 ? ' has' : 's have'} already been recorded
                </strong>{' '}
                against this attempt.
              </li>
            ) : null}
          </ul>
          <p className="muted" style={{ marginBottom: 0 }}>If full screen does not open, carry on and tell the invigilator. You will not be penalised.</p>
        </section>
      ) : null}

      {/*
        Pass 9. The proctoring conditions are stated on the READY screen as well
        as on the consent screen, and that is not a duplication: this is the
        screen a candidate reads before signing the declaration, and "I confirm I
        am sitting this exam myself" is a different thing to sign when you know a
        photograph of you is about to be taken. The consent screen then asks
        properly, with the detail and the alternative.
      */}
      {proctoring?.identityCheck ? (
        <section className="panel" data-testid="proctoring-notice">
          <h2>Identity check</h2>
          <ul>
            <li>
              Before the timer starts you will be asked to confirm your identity
              {proctoring.requireIdCard && proctoring.requireFace
                ? ' with a photograph of your ID card and a photograph of you'
                : proctoring.requireIdCard
                  ? ' with a photograph of your ID card'
                  : ' with a photograph of you'}
              .
            </li>
            {proctoring.liveSnapshots ? (
              <li>
                Still photographs are then taken about every{' '}
                {Math.round((proctoring.snapshotIntervalSec ?? 0) / 60)} min during the exam.{' '}
                <strong>No video and no sound</strong> are recorded.
              </li>
            ) : null}
            <li>
              They are kept for {proctoring.retentionDays} day
              {proctoring.retentionDays === 1 ? '' : 's'}, seen only by the invigilators and
              reviewers for this session, and then deleted.
            </li>
            <li><strong>You can decline.</strong> The next screen explains the other way to sit the exam.</li>
          </ul>
        </section>
      ) : null}

      <section className="panel">
        <h2>Declaration</h2>
        {fatal ? (
          <p className="alert" role="alert">
            {fatal}
          </p>
        ) : null}

        <label className="field" htmlFor="declaration">
          <input
            id="declaration"
            type="checkbox"
            style={{ width: 'auto', minHeight: 'auto', marginRight: '0.5rem' }}
            checked={declared}
            onChange={(event) => setDeclared(event.target.checked)}
            data-testid="declaration"
          />
          I have read the instructions and confirm I am sitting this exam myself.
        </label>

        <button
          className="btn primary"
          type="button"
          disabled={!declared || starting}
          data-testid="i-am-ready"
          onClick={async () => {
            setStarting(true);
            await onStart();
            setStarting(false);
          }}
        >
          {starting
            ? 'Starting…'
            : identityStep
              ? 'I am ready — continue to the identity check'
              : 'I am ready — start the exam'}
        </button>
        <p className="muted" style={{ marginTop: '0.75rem', marginBottom: 0 }}>
          {identityStep
            ? 'Your timer does not start yet — the identity check comes first.'
            : 'Your timer starts when you press this button.'}
        </p>
            </section>
          </div>
        </div>
      </div>
    </main>
  );
}

/**
 * The next section the candidate can be sent to, from the server's state.
 *
 * `nextOpenSection()` is the engine's; these two wrappers exist only because the
 * runner needs the TITLE in one place and the ID in another, and a component
 * should not be indexing arrays to find either.
 */
function nextSectionId(runtimes: SectionRuntime[], afterOrd?: number): string | null {
  const candidates =
    afterOrd === undefined ? runtimes : runtimes.filter((section) => section.ord > afterOrd);
  // Grace and "now" do not matter here: a locked or expired section is excluded
  // by the state the server sent, which is the only state this list holds.
  const next = nextOpenSection(candidates, 0, Date.now());
  return next?.sectionId ?? null;
}

function nextSectionTitle(
  state: ExamModeStateView | null,
  runtimes: SectionRuntime[],
  afterOrd?: number,
): string | null {
  const id = nextSectionId(runtimes, afterOrd);
  if (!id || !state) return null;
  return state.sections.find((section) => section.sectionId === id)?.title ?? null;
}

/** How many of this section's questions are still unanswered. */
function unansweredIn(positions: number[], palette: PaletteState[]): number {
  return positions.filter((position) => {
    const state = palette[position - 1];
    return state !== 'answered' && state !== 'answered_marked';
  }).length;
}

/** Mirrors attemptReference() on the server, for the optimistic receipt. */
function reference(attemptId: string): string {
  return attemptId.replace(/-/g, '').slice(0, 12).toUpperCase();
}
