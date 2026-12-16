import { MIN_SNAPSHOT_INTERVAL_SEC, type ResolvedProctoring } from './types';

/**
 * When the next still is due, and how many an attempt may ever hold
 * (docs/BUILD-SPEC.md §15.1 — "periodic webcam snapshots … snapshots, not
 * continuous video").
 *
 * Pure: every function takes the clock as an argument. The runner asks "is one
 * due?" on a tick and the DATABASE applies the same interval against the last
 * stored row — the Pass 5 shape, where the engine owns the policy number and
 * Postgres applies it atomically. Two tabs, a replayed request or a tampered
 * timer therefore cannot produce a burst: the second upload inside the window is
 * refused by SQL, not by politeness.
 */

/**
 * How much of the interval may elapse before the next still is accepted.
 *
 * A browser timer is not a clock: a throttled background tab, a slow upload and
 * a re-render all make the client late, never early. Accepting at 90% of the
 * nominal interval means an honest runner is never refused for arriving a moment
 * before the server's reckoning of its own schedule, while a client trying to
 * take ten a minute is still refused nine times out of ten.
 */
export const SNAPSHOT_TOLERANCE = 0.9;

/** The server-side floor on the gap between two stored stills, in seconds. */
export function snapshotMinGapSec(intervalSec: number): number {
  const interval = Math.max(MIN_SNAPSHOT_INTERVAL_SEC, Math.trunc(intervalSec));
  return Math.max(1, Math.floor(interval * SNAPSHOT_TOLERANCE));
}

/**
 * The instant the next still is due.
 *
 * With no previous still the answer is "now" — the first one is taken as soon as
 * the paper is on screen, which is also the moment a candidate most expects it,
 * having just been told on the consent screen that it will happen.
 */
export function nextSnapshotAtMs(
  lastSnapshotAtMs: number | null,
  intervalSec: number,
  nowMs: number,
): number {
  if (lastSnapshotAtMs === null || !Number.isFinite(lastSnapshotAtMs)) return nowMs;
  return lastSnapshotAtMs + snapshotMinGapSec(intervalSec) * 1000;
}

export interface SnapshotPlan {
  /** Should the runner take one right now? */
  due: boolean;
  /** Milliseconds until it is due. Zero when it is due now. */
  inMs: number;
  /** False once the attempt has as many stills as it may hold. */
  allowed: boolean;
  /** Stills this attempt may still store. */
  remaining: number;
}

/**
 * What the runner should do on this tick.
 *
 * `cap` is the whole reason this returns a plan rather than a boolean: a sitting
 * has a bounded number of stills (see `snapshotCapFor`), and a runner that kept
 * asking after the cap was reached would generate a request per tick for the
 * rest of a three-hour paper, each one refused. Telling it to stop is cheaper
 * than refusing it politely six hundred times.
 */
export function snapshotPlan(params: {
  proctoring: ResolvedProctoring;
  /** Server time of the most recent stored still, in ms. Null when there is none. */
  lastSnapshotAtMs: number | null;
  snapshotCount: number;
  cap: number;
  nowMs: number;
  /** False when the attempt is not in a state that may be photographed. */
  live: boolean;
}): SnapshotPlan {
  const interval = params.proctoring.snapshotIntervalSec;

  if (!params.proctoring.liveSnapshots || interval === null || !params.live) {
    return { due: false, inMs: Number.POSITIVE_INFINITY, allowed: false, remaining: 0 };
  }

  const cap = Math.max(0, Math.trunc(params.cap));
  const taken = Math.max(0, Math.trunc(params.snapshotCount));
  const remaining = Math.max(0, cap - taken);

  if (remaining === 0) {
    return { due: false, inMs: Number.POSITIVE_INFINITY, allowed: false, remaining: 0 };
  }

  const dueAt = nextSnapshotAtMs(params.lastSnapshotAtMs, interval, params.nowMs);
  const inMs = Math.max(0, dueAt - params.nowMs);

  return { due: inMs === 0, inMs, allowed: true, remaining };
}

/**
 * The most stills one attempt may ever store.
 *
 * Derived from the paper's own length rather than configured, so it cannot drift
 * from the interval: a two-hour exam at five-minute stills wants twenty-four,
 * and this allows a few more for the pauses, extensions and reopens Pass 5
 * introduced — all of which legitimately lengthen a sitting.
 *
 * It is a STORAGE and PRIVACY bound, not an integrity one. A candidate whose
 * client is misbehaving must not be able to fill a bucket with pictures of
 * themselves, and "we only ever hold N images of you" is a sentence the consent
 * screen can honestly make because this number makes it true.
 */
export const SNAPSHOT_CAP_SLACK = 1.5;
export const SNAPSHOT_CAP_CEILING = 240;

export function snapshotCapFor(durationSec: number, intervalSec: number | null): number {
  if (intervalSec === null || intervalSec <= 0) return 0;

  const duration = Math.max(0, Math.trunc(durationSec));
  const interval = snapshotMinGapSec(intervalSec);
  const nominal = Math.ceil(duration / interval) + 1;

  return Math.min(SNAPSHOT_CAP_CEILING, Math.ceil(nominal * SNAPSHOT_CAP_SLACK));
}

/**
 * The instant a capture may be destroyed.
 *
 * Measured from when it was TAKEN, not from when the attempt ended: the
 * retention promise on the consent screen is about the photograph, and a paper
 * that is reopened three times must not quietly extend how long a candidate's
 * face is held.
 */
export function captureExpiresAtMs(capturedAtMs: number, retentionDays: number): number {
  const days = Math.max(0, Math.trunc(retentionDays));
  return capturedAtMs + days * 24 * 3600 * 1000;
}

export function captureIsExpired(
  capturedAtMs: number,
  retentionDays: number,
  nowMs: number,
): boolean {
  return nowMs >= captureExpiresAtMs(capturedAtMs, retentionDays);
}
