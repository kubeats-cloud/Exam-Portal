'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { snapshotCapFor, snapshotPlan, type ProctoringStateView } from '@/lib/engine';

/**
 * Periodic snapshot capture during the sitting (§15.1 — Pass 9).
 *
 * ## What this hook does and does not decide
 *
 * It opens the camera, takes one frame, posts it, and closes the camera again.
 * WHEN that happens is `snapshotPlan()` in `lib/engine`, and whether the result
 * is accepted is `record_proctor_snapshot()` in Postgres, which applies the same
 * interval against the last stored row — atomically, which is the only way two
 * tabs can be stopped from both uploading. A tampered client can therefore make
 * this hook ask early; it cannot make the server say yes.
 *
 * ## The camera is not held open
 *
 * `getUserMedia` is called per snapshot and every track is stopped immediately
 * afterwards. Holding a stream for three hours would be cheaper in code and
 * would also mean the indicator light burns for the whole paper, which turns
 * "we take a photograph every five minutes" — the sentence on the consent
 * screen — into something a candidate can reasonably believe we lied about.
 *
 * ## It fails quietly, and that is deliberate
 *
 * A snapshot that cannot be taken is recorded as an absence: the timeline has a
 * gap, which an invigilator can see precisely because the SERVER writes the
 * series. What it must never be is an error thrown at a candidate mid-question.
 * A camera that was unplugged, a permission revoked, a flaky network — none of
 * those are the candidate's problem to solve during an exam, and none of them
 * are grounds for interrupting them.
 */

export interface ProctorSnapshotState {
  /** Stills stored so far, as the server last reported it. */
  taken: number;
  /** True while a frame is being captured or uploaded. */
  capturing: boolean;
  /** Set when the camera could not be used at all. Shown as a quiet notice. */
  unavailable: string | null;
}

/** How often the hook re-asks the engine whether a still is due. */
const TICK_MS = 15_000;

export function useProctoring({
  attemptId,
  proctoring,
  active,
  durationSec,
  onCaptured,
}: {
  attemptId: string;
  proctoring: ProctoringStateView | null;
  /** False whenever the attempt must not be photographed: paused, finished, superseded. */
  active: boolean;
  /** The candidate's own allowance, so the cap matches the paper they are sitting. */
  durationSec: number;
  onCaptured?: (sequence: number) => void;
}): ProctorSnapshotState {
  const [taken, setTaken] = useState(proctoring?.snapshotCount ?? 0);
  const [capturing, setCapturing] = useState(false);
  const [unavailable, setUnavailable] = useState<string | null>(null);

  /**
   * The last still's time, held in a ref rather than in state.
   *
   * It is read by the tick and written by the upload; putting it in state would
   * re-run the interval effect on every snapshot and restart the timer, which is
   * how a five-minute cadence quietly becomes "five minutes after the last
   * render".
   */
  const lastAtRef = useRef<number | null>(
    proctoring?.lastSnapshotAt ? Date.parse(proctoring.lastSnapshotAt) : null,
  );
  const takenRef = useRef(proctoring?.snapshotCount ?? 0);
  const inFlight = useRef(false);

  /**
   * CONSENT is part of `enabled`, and it belongs here rather than in the engine's
   * timing maths.
   *
   * `captureAccepted()` already refuses every kind without a recorded consent,
   * and `record_proctor_snapshot()` refuses it again in SQL — so a candidate who
   * declined is safe either way. What this adds is that the camera is never
   * OPENED for them: a waived decliner (an invigilator let them sit it in the
   * lab) would otherwise have `getUserMedia` called every interval for three
   * hours, each call refused by the server afterwards. The right place for
   * "never capture without consent" is as close to the camera as it can get.
   */
  const consented = proctoring?.consent === 'consented';
  const enabled = Boolean(proctoring?.liveSnapshots) && consented && active;
  const intervalSec = proctoring?.snapshotIntervalSec ?? null;
  const cap = snapshotCapFor(durationSec, intervalSec);

  const capture = useCallback(async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setCapturing(true);

    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 } },
        audio: false,
      });

      const blob = await grabFrame(stream);
      if (!blob) return;

      const form = new FormData();
      form.append('file', new File([blob], `snapshot-${Date.now()}.jpg`, { type: 'image/jpeg' }));
      form.append('clientTs', new Date().toISOString());

      const response = await fetch(`/api/v1/attempts/${attemptId}/snapshots`, {
        method: 'POST',
        body: form,
      });

      if (response.status === 429) {
        /**
         * Not due yet, by the SERVER's reckoning.
         *
         * Treated as a success for pacing purposes: the server knows when the
         * last still was, and anchoring to now stops the hook asking again on
         * the next tick. This is the honest path for a client whose clock, tab
         * throttling or reload left it out of step.
         */
        lastAtRef.current = Date.now();
        return;
      }

      if (!response.ok) return;

      const payload = (await response.json()) as { sequence?: number };
      lastAtRef.current = Date.now();
      takenRef.current = payload.sequence ?? takenRef.current + 1;
      setTaken(takenRef.current);
      setUnavailable(null);
      onCaptured?.(takenRef.current);
    } catch (cause) {
      const name = cause instanceof Error ? cause.name : '';
      if (name === 'NotAllowedError' || name === 'NotFoundError') {
        setUnavailable(
          name === 'NotAllowedError'
            ? 'The camera is blocked, so the periodic photographs for this exam are not being taken. Tell the invigilator.'
            : 'No camera was found, so the periodic photographs for this exam are not being taken. Tell the invigilator.',
        );
        // Back off a full interval rather than retrying on the next tick: a
        // revoked permission does not come back within fifteen seconds, and
        // asking repeatedly would prompt the browser over and over.
        lastAtRef.current = Date.now();
      }
    } finally {
      stream?.getTracks().forEach((track) => track.stop());
      inFlight.current = false;
      setCapturing(false);
    }
  }, [attemptId, onCaptured]);

  useEffect(() => {
    if (!enabled || !proctoring) return undefined;

    const tick = () => {
      const plan = snapshotPlan({
        proctoring: {
          active: proctoring.active,
          identityCheck: proctoring.identityCheck,
          liveSnapshots: proctoring.liveSnapshots,
          snapshotIntervalSec: proctoring.snapshotIntervalSec,
          retentionDays: proctoring.retentionDays,
          declineAlternative: proctoring.declineAlternative,
          requireIdCard: proctoring.requireIdCard,
          requireFace: proctoring.requireFace,
        },
        lastSnapshotAtMs: lastAtRef.current,
        snapshotCount: takenRef.current,
        cap,
        nowMs: Date.now(),
        live: true,
      });

      if (plan.due) void capture();
    };

    // The first still is due as soon as the paper is on screen, which is also
    // the moment the candidate most expects it, having just been told.
    tick();
    const timer = setInterval(tick, TICK_MS);
    return () => clearInterval(timer);
  }, [enabled, proctoring, cap, capture]);

  return { taken, capturing, unavailable };
}

/**
 * One frame from a stream, as a JPEG.
 *
 * Waits for `loadedmetadata` before drawing — the Pass 8 lesson about the
 * `<video>` element racing the stream, in its headless form: a canvas drawn from
 * a video with no dimensions yields a blank image and no error at all, which
 * would fill the invigilator's timeline with black rectangles.
 */
async function grabFrame(stream: MediaStream): Promise<Blob | null> {
  const video = document.createElement('video');
  video.playsInline = true;
  video.muted = true;
  video.srcObject = stream;

  await new Promise<void>((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    video.addEventListener('loadedmetadata', done, { once: true });
    video.addEventListener('canplay', done, { once: true });
    // A camera that never reports readiness must not hang the exam runner.
    setTimeout(done, 3000);
    void video.play().catch(done);
  });

  if (video.videoWidth === 0) return null;

  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth;
  canvas.height = video.videoHeight;
  canvas.getContext('2d')?.drawImage(video, 0, 0);

  return new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.7));
}
