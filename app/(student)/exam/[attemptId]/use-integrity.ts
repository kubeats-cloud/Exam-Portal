'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ClientIntegrityEventType, IntegrityReportView, IntegrityView } from '@/lib/contracts';

/**
 * The runner's half of T1 integrity (docs/BUILD-SPEC.md §14 — Pass 5).
 *
 * What this hook does: WATCH and REPORT. It listens for the three things a
 * browser can honestly observe — the tab being hidden, the window losing focus,
 * fullscreen being left — and posts each one to the server.
 *
 * What it does NOT do, and this is the whole design:
 *
 *   * it does not count. The count it renders came back from the server.
 *   * it does not decide. "Warning 2 of 3" and "suspended" are the server's
 *     words, relayed.
 *   * it holds nothing a reload would reset. Clearing site data, reopening the
 *     tab or opening a private window changes the overlay for a moment and
 *     changes the count not at all — the next report brings the real number
 *     back, and the suspension already happened server-side.
 *
 * It is a reporter, in other words, and the system is designed so that a
 * candidate who disables it gains nothing but a missing timeline — the live
 * board shows a candidate whose heartbeats stop, which is its own signal.
 */

export interface IntegrityWarning {
  number: number;
  max: number;
  type: ClientIntegrityEventType;
}

export interface IntegrityController {
  state: IntegrityView | null;
  /** The blocking overlay, or null. Dismissed by the candidate acknowledging it. */
  warning: IntegrityWarning | null;
  acknowledge: () => void;
  suspended: boolean;
  /** True once a newer exam session has taken over this attempt. */
  superseded: boolean;
  fullscreen: boolean;
  /** Must be called from a user gesture — browsers refuse otherwise. */
  enterFullscreen: () => Promise<void>;
  /** Reports an observed-only signal (a blocked copy, say). Never counts. */
  observe: (type: ClientIntegrityEventType, detail?: Record<string, string | number | boolean>) => void;
}

/**
 * Client-side coalescing, on top of the server's.
 *
 * One alt-tab fires `visibilitychange` and `blur` together, so without this the
 * runner would post two requests for one act. The SERVER's window is what
 * decides whether either of them counts — this only keeps the network quiet, and
 * is deliberately shorter than the server's so a genuine second switch is never
 * swallowed here.
 */
const CLIENT_COALESCE_MS = 700;

export function useIntegrity(params: {
  attemptId: string;
  sessionId: string;
  /**
   * The server's view of this attempt's standing. OWNED by useExamSession,
   * which refreshes it on every heartbeat — this hook reports and renders, it
   * does not hold a second copy of the count that could drift from the first.
   */
  state: IntegrityView | null;
  /** Only watch while the candidate is actually sitting the paper. */
  active: boolean;
  /** Hands back what the server said, so the session hook stays authoritative. */
  onUpdate: (view: IntegrityView) => void;
  /** Called once the server says the attempt has been suspended. */
  onSuspended: () => void;
  /** Called when a newer session has claimed this attempt. */
  onSuperseded: () => void;
}): IntegrityController {
  const { attemptId, sessionId, state, active, onUpdate, onSuspended, onSuperseded } = params;

  const [warning, setWarning] = useState<IntegrityWarning | null>(null);
  const [suspended, setSuspended] = useState(false);
  const [superseded, setSuperseded] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);

  const lastReportRef = useRef(0);
  const inFlightRef = useRef(false);

  /**
   * The DOM listeners are subscribed once per policy change, not once per
   * warning, so what they need is read through refs — set in an effect, because
   * writing a ref during render is a lie about when the value changed.
   */
  const activeRef = useRef(active);
  const suspendedRef = useRef(suspended);
  const stateRef = useRef(state);

  useEffect(() => {
    activeRef.current = active;
    suspendedRef.current = suspended;
    stateRef.current = state;
  }, [active, suspended, state]);

  const apply = useCallback(
    (report: IntegrityReportView, type: ClientIntegrityEventType) => {
      const current = stateRef.current;
      if (current) {
        onUpdate({
          ...current,
          countedEvents: report.countedEvents,
          warningsLeft: report.warningsLeft,
          paused: report.paused,
          sessionValid: report.sessionValid,
        });
      }

      if (!report.sessionValid) {
        setSuperseded(true);
        onSuperseded();
        return;
      }

      if (report.action === 'suspend') {
        setWarning(null);
        setSuspended(true);
        onSuspended();
        return;
      }

      if (report.action === 'warn') {
        setWarning({ number: report.warningNumber, max: report.maxWarnings, type });
      }
    },
    [onSuspended, onSuperseded, onUpdate],
  );

  const report = useCallback(
    async (
      type: ClientIntegrityEventType,
      detail: Record<string, string | number | boolean> = {},
    ) => {
      if (!activeRef.current || suspendedRef.current) return;

      try {
        const response = await fetch(`/api/v1/attempts/${attemptId}/integrity`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            type,
            sessionId,
            detail,
            clientTs: new Date().toISOString(),
          }),
        });

        if (!response.ok) return;
        apply((await response.json()) as IntegrityReportView, type);
      } catch {
        /**
         * A failed report is not fatal and is deliberately not retried.
         *
         * The count lives on the server, so a report that never arrived simply
         * did not happen as far as the warning allowance is concerned — the
         * candidate is treated more leniently, never more harshly, by a network
         * problem. Queueing these alongside the answer outbox would mean a
         * candidate being suspended minutes later for something that happened
         * while their connection was down, which is the wrong way round.
         */
      }
    },
    [apply, attemptId, sessionId],
  );

  const reportCoalesced = useCallback(
    (type: ClientIntegrityEventType, detail: Record<string, string | number | boolean> = {}) => {
      const now = Date.now();
      if (now - lastReportRef.current < CLIENT_COALESCE_MS) return;
      if (inFlightRef.current) return;

      lastReportRef.current = now;
      inFlightRef.current = true;
      void report(type, detail).finally(() => {
        inFlightRef.current = false;
      });
    },
    [report],
  );

  /* --- fullscreen --------------------------------------------------------- */

  const enterFullscreen = useCallback(async () => {
    if (typeof document === 'undefined') return;
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      /**
       * Fullscreen can be refused: a browser policy, a kiosk, an OS that has
       * none. A refusal must NOT end the exam — this is a deterrent, not a
       * lock, and a candidate whose browser will not go fullscreen has done
       * nothing wrong. The ready screen says so plainly.
       */
    }
  }, []);

  useEffect(() => {
    if (typeof document === 'undefined') return undefined;

    const sync = () => {
      const isFull = Boolean(document.fullscreenElement);
      setFullscreen(isFull);
    };

    sync();
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  /* --- the watchers -------------------------------------------------------- */

  useEffect(() => {
    if (!active || !state?.enforced || suspended) return undefined;

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        reportCoalesced('visibility_hidden', { visibilityState: 'hidden' });
      }
    };

    const onBlur = () => {
      // A blur while the page is still visible is a switch to another window;
      // a blur that accompanies a hide is the same act and the coalescing
      // window drops it.
      reportCoalesced('window_blur', { visibilityState: document.visibilityState });
    };

    const onFullscreenChange = () => {
      if (document.fullscreenElement) {
        // Compliance, not a breach: recorded, never counted.
        void report('fullscreen_entered');
        return;
      }
      // Read through the ref, not the closure: depending on the whole `state`
      // would re-subscribe these three listeners after EVERY report, and an
      // event landing in the gap between the removal and the re-add would be
      // lost — the one direction this must never fail in.
      if (stateRef.current?.fullscreenRequired) {
        reportCoalesced('fullscreen_exit', {});
      }
    };

    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('blur', onBlur);
    document.addEventListener('fullscreenchange', onFullscreenChange);

    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('blur', onBlur);
      document.removeEventListener('fullscreenchange', onFullscreenChange);
    };
  }, [active, state?.enforced, suspended, reportCoalesced, report]);

  const observe = useCallback(
    (type: ClientIntegrityEventType, detail: Record<string, string | number | boolean> = {}) => {
      if (!state?.enforced) return;
      void report(type, detail);
    },
    [report, state?.enforced],
  );

  const acknowledge = useCallback(() => {
    setWarning(null);
    // Returning to fullscreen is part of acknowledging, where it is required.
    if (state?.fullscreenRequired && !fullscreen) void enterFullscreen();
  }, [enterFullscreen, fullscreen, state?.fullscreenRequired]);

  return {
    state,
    warning,
    acknowledge,
    suspended,
    superseded,
    fullscreen,
    enterFullscreen,
    observe,
  };
}
