'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_EXAM_MODE,
  canNavigateTo,
  isAnsweredValue,
  needsSectionState,
  paletteCounts,
  remainingFromSync,
  sectionOfPosition,
  sectionRemainingMs,
  submissionSummary,
  timerState,
  type ExamModeStateView,
  type ItemProgress,
  type NavigationDecision,
  type PaletteState,
  type SectionRuntime,
  type SectionView,
} from '@/lib/engine';
import type {
  ArtifactView,
  AttemptStateView,
  CodeRunView,
  IntegrityView,
  ResponseValue,
} from '@/lib/contracts';
import { examSessionId } from './session-id';
import {
  clearAttempt,
  enqueue,
  markTried,
  newIdempotencyKey,
  pendingForAttempt,
  remove,
  type OutboxItem,
} from './outbox';

type SendOutcome = 'done' | 'retry' | 'hold';

/** How many times a write the server calls invalid is tried before it is given up. */
const MAX_REFUSED_TRIES = 5;

/**
 * The runner's state: answers, flags, the outbox, the clock.
 *
 * Deliberately a hook rather than logic spread through components — the rule is
 * that components render and do not decide. Every *rule* it applies
 * (which palette state an item is in, how much time is left, whether the timer is
 * amber) comes from lib/engine; this only sequences the I/O.
 *
 * ## The clock
 *
 * The countdown is `deadlineAt − serverNow`, advanced by a MONOTONIC measurement
 * (`performance.now()`), never by the device's wall clock. A candidate who
 * changes their system time mid-exam, or whose laptop clock is simply wrong, sees
 * the correct remaining time. Each heartbeat re-anchors the sync point.
 */

export type SaveStatus = 'saved' | 'saving' | 'offline' | 'retrying';

export interface AnswerState {
  value: ResponseValue;
  seq: number;
  flagged: boolean;
  visited: boolean;
}

const HEARTBEAT_MS = 30_000;
const FLUSH_MS = 4_000;
const TICK_MS = 250;

export function useExamSession(attemptId: string, initial: AttemptStateView) {
  const [state, setState] = useState<AttemptStateView>(initial);
  /**
   * This tab's exam session (Pass 5). Computed once, lazily, because
   * `sessionStorage` is not readable while rendering on the server.
   */
  const [sessionId] = useState(() => examSessionId(attemptId));
  const [integrity, setIntegrity] = useState<IntegrityView | null>(initial.integrity);
  const [paused, setPaused] = useState(false);
  const [sessionValid, setSessionValid] = useState(true);
  const [answers, setAnswers] = useState<Record<string, AnswerState>>(() =>
    Object.fromEntries(
      initial.responses.map((response) => [
        response.attemptItemId,
        {
          value: (response.value ?? null) as ResponseValue,
          seq: response.seq,
          flagged: response.flagged,
          visited: response.visited,
        },
      ]),
    ),
  );

  const [position, setPositionState] = useState(1);
  const [pending, setPending] = useState(0);
  /**
   * Pass 10. The exam's MODE and the server's section state.
   *
   * Seeded from the first paint and replaced by every heartbeat, enter and
   * finish — never patched locally. A section's lock is the server's fact, and a
   * client that decided for itself when one had expired would be the device
   * clock deciding exam time, which is the thing this runner exists not to do.
   */
  const [sections, setSections] = useState<ExamModeStateView | null>(initial.sections);
  const [sectionBusy, setSectionBusy] = useState(false);
  /** A navigation the mode refused, for the candidate to read. */
  const [navRefusal, setNavRefusal] = useState<string | null>(null);
  const [saveStatus, setSaveStatus] = useState<SaveStatus>('saved');
  const [online, setOnline] = useState(true);
  const [fatal, setFatal] = useState<string | null>(null);
  /** Why the submission did not happen, shown inside the summary dialog. */
  const [submitError, setSubmitError] = useState<string | null>(null);
  /** The server answered 401: answers stay queued until they sign in again. */
  const [signedOut, setSignedOut] = useState(false);

  /** Sync point: server time, and the monotonic reading taken alongside it. */
  const syncRef = useRef({ serverNowMs: Date.parse(initial.serverNow), monotonic: monotonicNow() });
  /** The drain in progress, so `submit()` can wait for it rather than skip it. */
  const flushing = useRef<Promise<void> | null>(null);
  const flushAgain = useRef(false);
  const pausedRef = useRef(false);
  // `reload` is defined below the outbox that needs it, so it is published
  // through a ref — set in an effect, never during render.
  const reloadRef = useRef<((refusedKey?: string) => Promise<AttemptStateView | null>) | null>(
    null,
  );

  /**
   * Pass 8. The files attached to artifact-answer items, keyed by attempt item.
   *
   * Held here rather than in the control because the SERVER owns the answer:
   * `attach_answer_artifact()` rewrites the response from the
   * `answer_artifacts` table, so the only correct list is the one read back from
   * it. A locally patched list would be a second, wrong idea of what the
   * candidate has answered.
   */
  const [artifacts, setArtifacts] = useState<Record<string, ArtifactView[]>>(
    () => initial.artifacts ?? {},
  );

  const deadlineMs = state.deadlineAt ? Date.parse(state.deadlineAt) : null;
  const isLive = state.status === 'IN_PROGRESS';
  /**
   * Pass 8: NEEDS_MANUAL is final for the candidate.
   *
   * Their paper is submitted and their answers are frozen; the marking that
   * follows is not theirs to wait for on this screen. The receipt says so.
   */
  const isFinal =
    state.status === 'SUBMITTED' ||
    state.status === 'AUTO_SUBMITTED' ||
    state.status === 'NEEDS_MANUAL';

  /* --- clock ------------------------------------------------------------- */

  /**
   * The countdown is STATE, recomputed on a tick, not derived during render.
   *
   * Reading `performance.now()` and the sync ref while rendering would be an
   * impure render — it produces a different value every time React happens to
   * re-render, which is the kind of thing the React Compiler is entitled to
   * break. The clock is an external system, so it belongs in an effect.
   */
  // Seeded from the props rather than the ref: reading a ref during render is
  // exactly what the guard above is about. The first effect tick corrects it.
  const [remaining, setRemaining] = useState(() =>
    initial.deadlineAt
      ? remainingFromSync(Date.parse(initial.deadlineAt), Date.parse(initial.serverNow), 0)
      : 0,
  );

  const resync = useCallback((serverNow: string) => {
    syncRef.current = { serverNowMs: Date.parse(serverNow), monotonic: monotonicNow() };
  }, []);

  useEffect(() => {
    const update = () =>
      setRemaining(
        deadlineMs === null ? 0 : computeRemaining(state.deadlineAt, syncRef.current),
      );

    if (deadlineMs === null) {
      // Still scheduled, not synchronous: an attempt with no deadline yet (the
      // ready screen) must not cascade a render on mount either.
      const clear = setTimeout(update, 0);
      return () => clearTimeout(clear);
    }

    // Scheduled, never called synchronously in the effect body: a synchronous
    // setState there cascades a second render on every mount.
    const first = setTimeout(update, 0);
    if (!isLive) return () => clearTimeout(first);

    // A paused attempt's clock does not run: the deadline is pushed out by the
    // paused seconds when an invigilator resumes, so ticking in the meantime
    // would show a countdown that then jumps backwards.
    if (paused) return () => clearTimeout(first);

    const tick = setInterval(update, TICK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(tick);
    };
  }, [deadlineMs, isLive, paused, state.deadlineAt]);

  /* --- items and progress ------------------------------------------------ */

  const items = state.items;

  /** The items answered by uploading, whose answer is the server's file list. */
  const uploadItems = useMemo(
    () =>
      new Set(
        state.questions
          .filter((q) => q.type === 'file_upload' || q.type === 'photo_upload')
          .map((q) => q.attemptItemId),
      ),
    [state.questions],
  );

  const progress: ItemProgress[] = useMemo(
    () =>
      items.map((item) => {
        const answer = answers[item.id];
        return {
          visited: answer?.visited ?? false,
          answered: uploadItems.has(item.id)
            ? (artifacts[item.id]?.length ?? 0) > 0
            : hasAnswer(answer?.value ?? null),
          flagged: answer?.flagged ?? false,
        };
      }),
    [items, answers, artifacts, uploadItems],
  );

  const counts = useMemo(() => paletteCounts(progress), [progress]);
  const summary = useMemo(() => submissionSummary(progress), [progress]);

  const paletteByPosition: PaletteState[] = useMemo(
    () =>
      progress.map((item) =>
        item.flagged
          ? item.answered
            ? 'answered_marked'
            : 'marked'
          : item.answered
            ? 'answered'
            : item.visited
              ? 'not_answered'
              : 'not_visited',
      ),
    [progress],
  );

  const currentItem = items[position - 1] ?? null;

  /** For messages that name a question from outside a render. */
  const itemsRef = useRef(items);
  useEffect(() => {
    itemsRef.current = items;
  }, [items]);

  /* --- sections and navigation (Pass 10) --------------------------------- */

  /**
   * The server's section rows in the engine's shape.
   *
   * ISO to epoch milliseconds happens HERE, as it does for the exam deadline a
   * few lines up: `lib/engine` takes instants as numbers and never parses a
   * date, so that every timing decision in it is testable without a calendar.
   */
  const sectionRuntimes: SectionRuntime[] = useMemo(
    () =>
      (sections?.sections ?? []).map((section) => ({
        sectionId: section.sectionId,
        ord: section.ord,
        title: section.title,
        durationSec: section.durationSec,
        startedAtMs: section.startedAt === null ? null : Date.parse(section.startedAt),
        deadlineAtMs: section.deadlineAt === null ? null : Date.parse(section.deadlineAt),
        lockedAtMs: section.lockedAt === null ? null : Date.parse(section.lockedAt),
        lockReason: section.lockReason,
        positions: section.positions,
      })),
    [sections],
  );

  const mode = sections?.mode ?? DEFAULT_EXAM_MODE;
  const graceSec = state.graceSec;

  /** The section the CURSOR is in, which may not be the one the server opened. */
  const currentSection: SectionView | null = useMemo(() => {
    const runtime = sectionOfPosition(sectionRuntimes, position);
    if (!runtime) return null;
    return (
      sections?.sections.find((section) => section.sectionId === runtime.sectionId) ?? null
    );
  }, [position, sectionRuntimes, sections]);

  /**
   * The server's clock, as STATE.
   *
   * Every Pass 10 decision — is this section still open, may the cursor move
   * there — is expressed against a server timestamp, and the two places that
   * need one (the section countdown and the palette's reachability) are both
   * read during render. Reading the sync REF during render is exactly what the
   * exam countdown avoids: it produces a different value on every incidental
   * re-render, which is the kind of impurity the React Compiler is entitled to
   * break. So the clock is advanced in an effect and everything else derives
   * from the value.
   *
   * It is still `serverNow + monotonic elapsed`, never the device wall clock.
   */
  const [serverNowMs, setServerNowMs] = useState(() => Date.parse(initial.serverNow));

  useEffect(() => {
    const update = () => setServerNowMs(serverNowFromSync(syncRef.current));

    // Scheduled, never called synchronously in the effect body: a synchronous
    // setState there cascades a second render on every mount.
    const first = setTimeout(update, 0);
    // A paused candidate's section clocks do not run — their deadlines are
    // pushed out by the paused seconds on resume — so there is nothing to tick.
    if (!isLive || paused) return () => clearTimeout(first);

    const tick = setInterval(update, TICK_MS);
    return () => {
      clearTimeout(first);
      clearInterval(tick);
    };
  }, [isLive, paused, state.deadlineAt]);

  /** Milliseconds left on the section the cursor is in; 0 when it has no clock. */
  const sectionRemaining = useMemo(() => {
    const runtime = sectionOfPosition(sectionRuntimes, position);
    return runtime === null ? 0 : sectionRemainingMs(runtime, serverNowMs);
  }, [position, sectionRuntimes, serverNowMs]);

  /**
   * Which positions the candidate may reach, and why not.
   *
   * The ENGINE decides; this only feeds it the progress the runner holds and the
   * sections the server sent. The palette renders the answer — it does not work
   * out that question 4 is in a locked section.
   */
  const navigateDecision = useCallback(
    (to: number): NavigationDecision =>
      canNavigateTo({
        mode,
        from: position,
        to,
        totalItems: items.length,
        progress: items.map((item, index) => ({
          position: index + 1,
          answered: isAnsweredValue(answers[item.id]?.value ?? null),
          visited: answers[item.id]?.visited ?? false,
        })),
        sections: sectionRuntimes,
        graceSec,
        nowMs: serverNowMs,
      }),
    [answers, graceSec, items, mode, position, sectionRuntimes, serverNowMs],
  );

  const reachableByPosition: boolean[] = useMemo(
    () => items.map((_, index) => navigateDecision(index + 1).allowed),
    [items, navigateDecision],
  );

  /**
   * Moving the cursor, with the mode's answer respected.
   *
   * Every caller in the runner goes through this rather than `setPosition`, so
   * there is one place a refused navigation is turned into a message. The SERVER
   * refuses the write that would follow it anyway — this is the courtesy, not the
   * control.
   */
  const setPosition = useCallback(
    (to: number) => {
      const decision = navigateDecision(to);
      if (!decision.allowed) {
        setNavRefusal(decision.message);
        return false;
      }
      setNavRefusal(null);
      setPositionState(to);
      return true;
    },
    [navigateDecision],
  );

  /* --- outbox ------------------------------------------------------------ */

  const refreshPending = useCallback(async () => {
    const queued = await pendingForAttempt(attemptId);
    setPending(queued.length);
    return queued;
  }, [attemptId]);

  /**
   * Sends one queued write.
   *
   * `done`: it can leave the queue, which includes the server reporting it as a
   * duplicate or stale, because its copy is then at least as new as ours.
   * `retry`: keep it and try again. `hold`: keep it, and stop until the exam is
   * resumed.
   */
  const send = useCallback(
    async (item: OutboxItem): Promise<SendOutcome> => {
      const response = await fetch(
        `/api/v1/attempts/${item.attemptId}/responses/${item.attemptItemId}`,
        {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            value: item.value,
            seq: item.seq,
            idempotencyKey: item.idempotencyKey,
            clientTs: item.clientTs,
            flagged: item.flagged,
            visited: item.visited,
            sessionId,
          }),
        },
      );

      if (response.ok) {
        setSignedOut(false);
        return 'done';
      }

      // A newer answer is already stored, or the question is not on this paper.
      if (response.status === 409 || response.status === 404) return 'done';

      if (response.status === 423) {
        /**
         * 423 means finalised, paused, superseded, or a closed section, and only
         * a PAUSE is temporary. Asking the server rather than guessing keeps the
         * screen honest, and an answer given just before a pause is kept and
         * sent when the exam resumes.
         */
        const fresh = await reloadRef.current?.(item.idempotencyKey);
        if (!fresh) return 'retry';
        return fresh.status === 'IN_PROGRESS' && fresh.integrity?.paused ? 'hold' : 'done';
      }

      // The login expired mid-exam. The answer is fine; the session is not.
      if (response.status === 401) {
        setSignedOut(true);
        return 'hold';
      }

      if (
        (response.status === 400 || response.status === 413 || response.status === 422) &&
        item.tries >= MAX_REFUSED_TRIES
      ) {
        // A malformed write will never succeed. Give it up rather than wedge the
        // queue, and say so: the candidate believes this answer is saved.
        console.error('[outbox] giving up on a refused write', await response.text());
        const index = itemsRef.current.findIndex((entry) => entry.id === item.attemptItemId);
        setFatal(
          `Your latest answer to question ${index + 1} could not be saved. Go back to it and answer it again.`,
        );
        return 'done';
      }

      return 'retry';
    },
    [sessionId],
  );

  const drain = useCallback(async () => {
    if (pausedRef.current) return;

    const queued = await refreshPending();
    if (queued.length === 0) {
      setSaveStatus((current) => (current === 'saved' ? current : 'saved'));
      return;
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setSaveStatus('offline');
      return;
    }

    setSaveStatus('saving');
    let failed = false;

    for (const item of queued) {
      try {
        const outcome = await send(item);
        if (outcome === 'done') {
          await remove(item.idempotencyKey);
        } else {
          await markTried(item.idempotencyKey);
          failed = true;
          if (outcome === 'hold') break;
        }
      } catch {
        await markTried(item.idempotencyKey);
        failed = true;
      }
    }

    const left = await refreshPending();
    setSaveStatus(left.length === 0 ? 'saved' : failed ? 'retrying' : 'saving');
  }, [refreshPending, send]);

  /**
   * Drains the queue. A call made while a drain is running joins it, and makes it
   * go round once more, so awaiting `flush()` always covers what was queued
   * before the call.
   */
  const flush = useCallback((): Promise<void> => {
    flushAgain.current = true;
    if (flushing.current) return flushing.current;

    const run = (async () => {
      try {
        while (flushAgain.current) {
          flushAgain.current = false;
          await drain();
        }
      } finally {
        flushing.current = null;
      }
    })();
    flushing.current = run;
    return run;
  }, [drain]);

  /* --- answering --------------------------------------------------------- */

  /**
   * Records an answer: IndexedDB first, network second.
   *
   * The local write is what makes the answer durable. The send is an
   * optimisation on top of it, which is why a network drop costs nothing.
   */
  const answer = useCallback(
    async (attemptItemId: string, value: ResponseValue, options?: { flagged?: boolean }) => {
      // A paused or superseded session would have every write refused with 423,
      // so the answer is not accepted locally either: showing a candidate an
      // option as selected and then losing it is the NTA trap this runner exists
      // to avoid.
      if (!isLive || paused || !sessionValid) return;

      const previous = answers[attemptItemId];
      const seq = (previous?.seq ?? 0) + 1;
      const flagged = options?.flagged ?? previous?.flagged ?? false;

      const next: AnswerState = { value, seq, flagged, visited: true };
      setAnswers((current) => ({ ...current, [attemptItemId]: next }));

      const item: OutboxItem = {
        idempotencyKey: newIdempotencyKey(attemptItemId, seq),
        attemptId,
        attemptItemId,
        value,
        seq,
        flagged,
        visited: true,
        clientTs: new Date().toISOString(),
        tries: 0,
        queuedAt: Date.now(),
      };

      try {
        await enqueue(item);
        setPending((n) => n + 1);
        setSaveStatus('saving');
      } catch {
        // No IndexedDB (private window, locked-down browser): tell the candidate
        // rather than pretending the answer is safe.
        setPending((n) => n + 1);
        setSaveStatus('saving');
        setFatal(
          'This browser will not store answers on this device. They are still sent to the server, but do not close or reload this page while you are offline.',
        );
      }

      void flush();
    },
    [answers, attemptId, flush, isLive, paused, sessionValid],
  );

  const toggleFlag = useCallback(
    async (attemptItemId: string) => {
      const previous = answers[attemptItemId];
      if (uploadItems.has(attemptItemId)) {
        // Kept on this screen only. Saving a flag means saving a VALUE, and the
        // value of an upload question is the file list, which only the server
        // may write: sending one would clear the files from the answer.
        setAnswers((current) => ({
          ...current,
          [attemptItemId]: {
            value: current[attemptItemId]?.value ?? null,
            seq: current[attemptItemId]?.seq ?? 0,
            visited: true,
            flagged: !(current[attemptItemId]?.flagged ?? false),
          },
        }));
        return;
      }
      await answer(attemptItemId, (previous?.value ?? null) as ResponseValue, {
        flagged: !(previous?.flagged ?? false),
      });
    },
    [answers, answer, uploadItems],
  );

  /** Marks an item seen, so the palette distinguishes "skipped" from "untouched". */
  const visit = useCallback(
    (attemptItemId: string) => {
      setAnswers((current) => {
        const existing = current[attemptItemId];
        if (existing?.visited) return current;
        return {
          ...current,
          [attemptItemId]: {
            value: (existing?.value ?? null) as ResponseValue,
            seq: existing?.seq ?? 0,
            flagged: existing?.flagged ?? false,
            visited: true,
          },
        };
      });
    },
    [],
  );

  useEffect(() => {
    if (!currentItem) return undefined;
    // Deferred: marking the item seen is a reaction to navigation, not state
    // React needs during this render.
    const mark = setTimeout(() => visit(currentItem.id), 0);
    return () => clearTimeout(mark);
  }, [currentItem, visit]);

  /* --- heartbeat --------------------------------------------------------- */

  const syncClock = useCallback(async () => {
    try {
      const response = await fetch(`/api/v1/attempts/${attemptId}/heartbeat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId }),
      });
      if (response.status === 401) setSignedOut(true);
      if (!response.ok) return;
      setSignedOut(false);

      const payload = (await response.json()) as {
        serverNow: string;
        deadlineAt: string | null;
        status: AttemptStateView['status'];
        paused?: boolean;
        sessionValid?: boolean;
        integrity?: IntegrityView | null;
        sections?: ExamModeStateView | null;
      };

      resync(payload.serverNow);

      setState((current) => ({
        ...current,
        serverNow: payload.serverNow,
        // This is how an invigilator's EXTEND reaches the candidate's clock:
        // the deadline moved server-side and the next beat brings it back.
        deadlineAt: payload.deadlineAt ?? current.deadlineAt,
        // The server may have auto-submitted or suspended us while we answered.
        status: payload.status,
      }));

      setPaused(payload.paused ?? false);
      setSessionValid(payload.sessionValid ?? true);
      if (payload.integrity) setIntegrity(payload.integrity);
      /**
       * Pass 10. This is how a SECTION expiry reaches a candidate who is doing
       * nothing — the same channel an invigilator's extension arrives through.
       * Sitting idle on a question whose section has just run out, they are told
       * by the next beat rather than by their next save being refused.
       */
      if (payload.sections) setSections(payload.sections);
    } catch {
      // A missed heartbeat is not fatal: the previous sync point still holds and
      // the monotonic clock keeps counting down from it.
    }
  }, [attemptId, resync, sessionId]);

  useEffect(() => {
    if (!isLive) return undefined;
    const beat = setInterval(() => void syncClock(), HEARTBEAT_MS);
    return () => clearInterval(beat);
  }, [isLive, syncClock]);

  /* --- connectivity ------------------------------------------------------- */

  useEffect(() => {
    const update = () => {
      const isOnline = typeof navigator === 'undefined' ? true : navigator.onLine;
      setOnline(isOnline);
      if (isOnline) void flush();
      else setSaveStatus('offline');
    };

    update();
    window.addEventListener('online', update);
    window.addEventListener('offline', update);
    return () => {
      window.removeEventListener('online', update);
      window.removeEventListener('offline', update);
    };
  }, [flush]);

  useEffect(() => {
    if (!isLive) return undefined;
    const retry = setInterval(() => void flush(), FLUSH_MS);
    return () => clearInterval(retry);
  }, [isLive, flush]);

  /**
   * Put answers still in the queue back on screen when the runner mounts.
   *
   * After a reload while offline the server does not have them yet. Without this
   * the question looked unanswered, and answering it again reused the queued
   * write's `seq`, so the server kept the OLDER answer.
   */
  useEffect(() => {
    let cancelled = false;
    void pendingForAttempt(attemptId).then((queued) => {
      if (!cancelled && queued.length > 0) setAnswers((current) => overlayPending(current, queued));
    });
    return () => {
      cancelled = true;
    };
  }, [attemptId]);

  // Replay anything left from a previous session on mount, and anything held
  // back by a pause as soon as the exam resumes.
  useEffect(() => {
    pausedRef.current = paused;
    if (!paused) void flush();
  }, [flush, paused]);

  /**
   * Claim THE exam session for this attempt (§13).
   *
   * Runs once per mount, and only once the paper exists: a PRECREATED attempt
   * has nothing to protect, and claiming before the candidate presses "I am
   * ready" would mean a tab left open on the instructions page supersedes the
   * one actually sitting the exam.
   */
  useEffect(() => {
    if (!sessionId || state.status === 'PRECREATED') return;

    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch(`/api/v1/attempts/${attemptId}/session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ sessionId }),
        });
        if (!cancelled && response.ok) setSessionValid(true);
      } catch {
        // The heartbeat will discover the truth soon enough.
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [attemptId, sessionId, state.status]);

  /* --- transitions -------------------------------------------------------- */

  const start = useCallback(async () => {
    setFatal(null);
    let response: Response;
    try {
      response = await fetch(`/api/v1/attempts/${attemptId}/start`, { method: 'POST' });
    } catch {
      setFatal('The exam could not be started. Check the connection and try again.');
      return false;
    }
    const payload: unknown = await response.json().catch(() => ({}));

    if (!response.ok) {
      setFatal(readError(payload, 'Could not start the exam'));
      return false;
    }

    const started = payload as {
      status: AttemptStateView['status'];
      startedAt: string;
      deadlineAt: string;
      serverNow: string;
      questions?: AttemptStateView['questions'];
      items?: AttemptStateView['items'];
      responses?: AttemptStateView['responses'];
      integrity?: IntegrityView | null;
      sections?: ExamModeStateView | null;
    };

    resync(started.serverNow);

    // The paper only exists once the attempt has started, so the start response
    // carries it — no second round trip on the hot path.
    setState((current) => ({
      ...current,
      status: started.status,
      startedAt: started.startedAt,
      deadlineAt: started.deadlineAt,
      serverNow: started.serverNow,
      questions: started.questions ?? current.questions,
      items: started.items ?? current.items,
      responses: started.responses ?? current.responses,
      integrity: started.integrity ?? current.integrity,
    }));

    if (started.integrity) setIntegrity(started.integrity);
    /**
     * Pass 10. `start_attempt()` opened the first section from the same `now()`
     * the attempt started at, so its clock is already running when this
     * response arrives — the section timer is correct on the first paint rather
     * than after a round trip.
     */
    if (started.sections) setSections(started.sections);

    if (started.responses && started.responses.length > 0) {
      setAnswers(
        Object.fromEntries(
          started.responses.map((response) => [
            response.attemptItemId,
            {
              value: (response.value ?? null) as ResponseValue,
              seq: response.seq,
              flagged: response.flagged,
              visited: response.visited,
            },
          ]),
        ),
      );
    }
    return true;
  }, [attemptId, resync]);

  const submit = useCallback(async () => {
    // Drain the outbox before finalising: an answer still queued would be
    // rejected afterwards, and losing it is exactly what must not happen.
    setSubmitError(null);
    await flush();

    const unsent = (await pendingForAttempt(attemptId)).length;
    if (unsent > 0) {
      setSubmitError(
        `${unsent} ${unsent === 1 ? 'answer has' : 'answers have'} not reached the server yet, so nothing was submitted. Check the connection and try again.`,
      );
      return null;
    }

    let response: Response;
    try {
      response = await fetch(`/api/v1/attempts/${attemptId}/submit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
    } catch {
      setSubmitError('The exam could not be submitted. Check the connection and try again.');
      return null;
    }
    const payload: unknown = await response.json().catch(() => ({}));

    if (!response.ok) {
      setSubmitError(readError(payload, 'The exam could not be submitted. Try again.'));
      return null;
    }

    const result = payload as {
      status: AttemptStateView['status'];
      submittedAt: string;
      reference: string;
      answered: number;
    };

    setState((current) => ({
      ...current,
      status: result.status,
      submittedAt: result.submittedAt,
    }));
    await clearAttempt(attemptId);
    setPending(0);
    return result;
  }, [attemptId, flush]);

  /**
   * Re-reads everything from the server, and returns what it said (null when it
   * could not be reached).
   *
   * `refusedKey` is a queued write the server has just refused: unless the exam
   * is only paused it will never be stored, so it must not stay on screen.
   */
  const reload = useCallback(async (refusedKey?: string): Promise<AttemptStateView | null> => {
    let fresh: AttemptStateView;
    try {
      const response = await fetch(
        `/api/v1/attempts/${attemptId}?sessionId=${encodeURIComponent(sessionId)}`,
      );
      if (!response.ok) return null;
      fresh = (await response.json()) as AttemptStateView;
    } catch {
      return null;
    }

    const keepRefused = fresh.integrity?.paused ?? false;
    const queued =
      fresh.status === 'IN_PROGRESS'
        ? (await pendingForAttempt(attemptId)).filter(
            (item) => keepRefused || item.idempotencyKey !== refusedKey,
          )
        : [];

    setState(fresh);
    setSections(fresh.sections);
    if (fresh.integrity) {
      setIntegrity(fresh.integrity);
      setPaused(fresh.integrity.paused);
      setSessionValid(fresh.integrity.sessionValid);
    }
    setAnswers((current) => {
      const next: Record<string, AnswerState> = {};
      for (const response_ of fresh.responses) {
        const mine = current[response_.attemptItemId];
        next[response_.attemptItemId] = {
          value: (response_.value ?? null) as ResponseValue,
          // Never backwards: a reused seq is a write the server ignores.
          seq: Math.max(response_.seq, mine?.seq ?? 0),
          flagged: response_.flagged,
          visited: response_.visited || (mine?.visited ?? false),
        };
      }
      return overlayPending(next, queued);
    });
    setArtifacts(fresh.artifacts ?? {});
    resync(fresh.serverNow);
    return fresh;
  }, [attemptId, resync, sessionId]);

  // The outbox needs to be able to ask the server what a 423 meant; `reload` is
  // defined below it, so it is published through a ref.
  useEffect(() => {
    reloadRef.current = reload;
  }, [reload]);

  // When the clock runs out, stop guessing and ask the server what happened.
  useEffect(() => {
    if (!isLive || deadlineMs === null) return undefined;
    if (remaining > 0) return undefined;

    const check = setTimeout(() => void reload(), 2000);
    return () => clearTimeout(check);
  }, [isLive, deadlineMs, remaining, reload]);

  /**
   * Re-reads one item's attached files from the server.
   *
   * Called after every upload and every removal — from an event handler, never
   * from an effect. The FIRST paint needs no fetch at all: `loadAttemptState()`
   * carries the files, which is the Pass 3 rule that one call restores
   * everything, and is why a reload mid-exam shows what was already attached.
   */
  /* --- proctoring (Pass 9, BUILD-SPEC §15.1) ------------------------------ */

  /**
   * Records the candidate's answer to the consent question, then re-reads the
   * attempt.
   *
   * The re-read is the point: `proctoring.gate` is the server's, so after a
   * consent (or a decline, or a capture) the runner asks what the truth now is
   * rather than predicting it. A declined candidate is then shown the
   * alternative because the SERVER says their consent is 'declined', which is
   * also the state that makes every capture path refuse.
   */
  const recordConsent = useCallback(
    async (decision: 'consented' | 'declined') => {
      setFatal(null);
      try {
        const response = await fetch(`/api/v1/attempts/${attemptId}/identity/consent`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ decision, sessionId }),
        });

        if (!response.ok) {
          const payload: unknown = await response.json().catch(() => ({}));
          setFatal(readError(payload, 'Your answer could not be recorded'));
          return false;
        }

        await reloadRef.current?.();
        return true;
      } catch {
        setFatal('Your answer could not be recorded. Check the connection and try again.');
        return false;
      }
    },
    [attemptId, sessionId],
  );

  /**
   * Uploads one identity photograph and re-reads the attempt.
   *
   * Returns the server's MESSAGE on a refusal rather than throwing, because
   * every refusal here is something the candidate can act on — the image was too
   * large, it was not a photograph, the camera produced an empty frame — and the
   * capture screen is the right place to say so.
   */
  const uploadIdentityCapture = useCallback(
    async (kind: 'id_card' | 'face', file: File): Promise<string | null> => {
      const form = new FormData();
      form.append('file', file);
      form.append('kind', kind);
      form.append('sessionId', sessionId);

      try {
        const response = await fetch(`/api/v1/attempts/${attemptId}/identity/captures`, {
          method: 'POST',
          body: form,
        });

        if (!response.ok) {
          const payload: unknown = await response.json().catch(() => ({}));
          return readError(payload, 'That photograph could not be uploaded');
        }

        await reloadRef.current?.();
        return null;
      } catch {
        return 'That photograph could not be uploaded. Check the connection and try again.';
      }
    },
    [attemptId, sessionId],
  );

  /* --- sections (Pass 10) ------------------------------------------------ */

  /**
   * Open a section, and take the server's word for what happened.
   *
   * The response carries the whole section state, so the cursor is moved to the
   * section's first question only once the SERVER says the section is open. A
   * client that moved first and asked afterwards would show a candidate a
   * question they cannot answer, which is the Pass 3 rule this runner is built
   * around.
   */
  const enterSection = useCallback(
    async (sectionId: string): Promise<boolean> => {
      setSectionBusy(true);
      setNavRefusal(null);
      try {
        const response = await fetch(
          `/api/v1/attempts/${attemptId}/sections/${sectionId}/enter`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId }),
          },
        );

        const payload: unknown = await response.json().catch(() => ({}));

        if (!response.ok) {
          setNavRefusal(readError(payload, 'That section could not be opened'));
          // The refusal may be because the server has since locked something;
          // re-read rather than leaving a stale, optimistic-looking screen.
          await reloadRef.current?.();
          return false;
        }

        const result = payload as { state?: ExamModeStateView };
        if (result.state) setSections(result.state);

        const opened = result.state?.sections.find((s) => s.sectionId === sectionId) ?? null;
        const first = opened?.positions[0];
        if (first !== undefined) setPositionState(first);
        return true;
      } catch {
        setNavRefusal('That section could not be opened. Check the connection and try again.');
        return false;
      } finally {
        setSectionBusy(false);
      }
    },
    [attemptId, sessionId],
  );

  /**
   * Finish a section: it LOCKS, and under sectional navigation the server opens
   * the next one in the same transaction.
   *
   * The outbox is drained first. An answer still queued would be refused once
   * the section is locked, and losing it is exactly what must not happen — the
   * same reason `submit()` flushes before finalising.
   */
  const finishSection = useCallback(
    async (sectionId: string): Promise<boolean> => {
      setSectionBusy(true);
      setNavRefusal(null);
      try {
        await flush();

        const unsent = (await pendingForAttempt(attemptId)).length;
        if (unsent > 0) {
          setNavRefusal(
            `${unsent} ${unsent === 1 ? 'answer has' : 'answers have'} not reached the server yet, so the section was not finished. Check the connection and try again.`,
          );
          return false;
        }

        const response = await fetch(
          `/api/v1/attempts/${attemptId}/sections/${sectionId}/finish`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ sessionId, confirm: true }),
          },
        );

        const payload: unknown = await response.json().catch(() => ({}));

        if (!response.ok) {
          setNavRefusal(readError(payload, 'That section could not be finished'));
          await reloadRef.current?.();
          return false;
        }

        const result = payload as { state?: ExamModeStateView; nextSectionId?: string | null };
        if (result.state) setSections(result.state);

        const next = result.nextSectionId
          ? result.state?.sections.find((s) => s.sectionId === result.nextSectionId)
          : null;
        const first = next?.positions[0];
        if (first !== undefined) setPositionState(first);
        return true;
      } catch {
        setNavRefusal('That section could not be finished. Check the connection and try again.');
        return false;
      } finally {
        setSectionBusy(false);
      }
    },
    [attemptId, flush, sessionId],
  );

  /* --- coding (Pass 12) --------------------------------------------------- */

  /**
   * Asks the SERVER to run this item's example tests.
   *
   * Returns the run, or a SENTENCE to show the candidate — never throws. Every
   * refusal on this path is something they can act on: the runner is busy, the
   * allowance is spent, the section has closed, the service is down. None of them
   * affects their saved answer, and the message says so.
   *
   * The browser never learns where the execution service is. It asks this
   * application; this application asks Judge0 on its own isolated network.
   */
  const runCode = useCallback(
    async (
      attemptItemId: string,
      language: string,
      sourceCode: string,
    ): Promise<CodeRunView | string> => {
      /**
       * The code is SAVED before it is run.
       *
       * A candidate who runs, sees a pass, and loses their connection must not
       * lose the program that passed. Running is not saving — the outbox is what
       * saves — so this makes sure the answer is in it first.
       */
      await answer(attemptItemId, { language, source: sourceCode } as ResponseValue);

      try {
        const response = await fetch(
          `/api/v1/attempts/${attemptId}/items/${attemptItemId}/run`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ language, source: sourceCode, sessionId }),
          },
        );

        const payload: unknown = await response.json().catch(() => ({}));

        if (!response.ok) {
          return readError(payload, 'The example tests could not be run just now.');
        }

        return payload as CodeRunView;
      } catch {
        return 'The example tests could not be run — check the connection and try again. Your code is saved.';
      }
    },
    [answer, attemptId, sessionId],
  );

  const refreshArtifacts = useCallback(
    async (attemptItemId: string) => {
      try {
        const response = await fetch(
          `/api/v1/attempts/${attemptId}/items/${attemptItemId}/artifacts`,
          { cache: 'no-store' },
        );
        if (!response.ok) return;
        const payload = (await response.json()) as { artifacts?: ArtifactView[] };
        setArtifacts((current) => ({ ...current, [attemptItemId]: payload.artifacts ?? [] }));
      } catch {
        // Silent: the list is a view of server state, and a failed read leaves
        // the previous one on screen rather than claiming the files are gone.
      }
    },
    [attemptId],
  );

  return {
    state,
    answers,
    artifacts,
    refreshArtifacts,
    recordConsent,
    uploadIdentityCapture,
    items,
    currentItem,
    position,
    setPosition,
    counts,
    summary,
    paletteByPosition,
    remaining,
    timer: timerState(remaining),
    saveStatus: online ? saveStatus : ('offline' as SaveStatus),
    pending,
    online,
    fatal,
    submitError,
    clearSubmitError: () => setSubmitError(null),
    signedOut,
    uploadItems,
    isLive,
    isFinal,
    sessionId,
    integrity,
    paused,
    sessionValid,
    setIntegrity,
    answer,
    toggleFlag,
    start,
    submit,
    reload,
    flush,
    /* Pass 10 */
    mode,
    sections,
    sectionRuntimes,
    currentSection,
    sectionRemaining,
    sectionTimer: timerState(sectionRemaining),
    sectionBusy,
    sectionedExam: needsSectionState(mode),
    /** True when the cursor is in a section the SERVER has closed. */
    currentSectionClosed:
      currentSection !== null &&
      (currentSection.status === 'locked' || currentSection.status === 'expired'),
    reachableByPosition,
    navigateDecision,
    navRefusal,
    clearNavRefusal: () => setNavRefusal(null),
    enterSection,
    finishSection,
    /* Pass 12 */
    runCode,
  };
}

/** A monotonic reading, immune to the device's wall clock being wrong or changed. */
function monotonicNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : 0;
}

/**
 * The server's clock, now: the last sync point advanced monotonically.
 *
 * Pass 10 needs an instant rather than a remaining-time, because the section
 * decisions (`canNavigateTo`, `sectionStatus`) are expressed against a server
 * timestamp. This is the same quantity the exam countdown is derived from, so
 * the two cannot disagree — and it is still not the device's wall clock.
 */
function serverNowFromSync(sync: { serverNowMs: number; monotonic: number }): number {
  return sync.serverNowMs + Math.max(0, monotonicNow() - sync.monotonic);
}

function computeRemaining(
  deadlineAt: string | null,
  sync: { serverNowMs: number; monotonic: number },
): number {
  if (!deadlineAt) return 0;
  return remainingFromSync(Date.parse(deadlineAt), sync.serverNowMs, monotonicNow() - sync.monotonic);
}

/** The queued answers laid over the server's, wherever the queue is newer. */
function overlayPending(
  base: Record<string, AnswerState>,
  queued: OutboxItem[],
): Record<string, AnswerState> {
  const next = { ...base };
  for (const item of queued) {
    if (item.seq < (next[item.attemptItemId]?.seq ?? 0)) continue;
    next[item.attemptItemId] = {
      value: item.value,
      seq: item.seq,
      flagged: item.flagged,
      visited: item.visited,
    };
  }
  return next;
}

/**
 * Whether a stored value counts as an answer for the PALETTE and the summary.
 *
 * The engine's rule, plus the two shapes it does not know: gaps and code. Those
 * are added here for display only; the engine and `save_response()` agree with
 * each other about what locks a linear paper, and must change together.
 */
export function hasAnswer(value: ResponseValue): boolean {
  if (isAnsweredValue(value)) return true;
  if (value === null || typeof value !== 'object') return false;
  if ('blanks' in value) return Object.values(value.blanks).some((text) => text.trim() !== '');
  if ('source' in value) return value.source.trim() !== '';
  return false;
}

function readError(payload: unknown, fallback: string): string {
  if (typeof payload === 'object' && payload !== null && 'error' in payload) {
    return String((payload as { error: unknown }).error);
  }
  return fallback;
}
