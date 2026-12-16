import { describe, expect, it } from 'vitest';
import {
  captureExpiresAtMs,
  captureIsExpired,
  nextSnapshotAtMs,
  resolveProctoring,
  snapshotCapFor,
  snapshotMinGapSec,
  snapshotPlan,
  SNAPSHOT_CAP_CEILING,
} from '../index';

const SNAPSHOTS = resolveProctoring({
  identity_check: true,
  live_snapshots: true,
  snapshot_interval_sec: 300,
});

const NO_SNAPSHOTS = resolveProctoring({ identity_check: true });

const T0 = Date.parse('2026-12-16T09:00:00.000Z');

describe('snapshotMinGapSec', () => {
  it('is a tolerance below the nominal interval, not the interval itself', () => {
    expect(snapshotMinGapSec(300)).toBe(270);
    expect(snapshotMinGapSec(120)).toBe(108);
  });

  it('never falls below the configured floor however small the input', () => {
    expect(snapshotMinGapSec(1)).toBe(snapshotMinGapSec(60));
    expect(snapshotMinGapSec(-99)).toBe(snapshotMinGapSec(60));
  });
});

describe('nextSnapshotAtMs', () => {
  it('is due immediately when none has been taken', () => {
    expect(nextSnapshotAtMs(null, 300, T0)).toBe(T0);
  });

  it('is one gap after the previous one', () => {
    expect(nextSnapshotAtMs(T0, 300, T0 + 1000)).toBe(T0 + 270_000);
  });
});

describe('snapshotPlan', () => {
  const base = { snapshotCount: 0, cap: 20, nowMs: T0, live: true, lastSnapshotAtMs: null };

  it('takes the first still as soon as the paper is on screen', () => {
    const plan = snapshotPlan({ ...base, proctoring: SNAPSHOTS });
    expect(plan).toEqual({ due: true, inMs: 0, allowed: true, remaining: 20 });
  });

  it('does nothing at all when the exam has snapshots off', () => {
    const plan = snapshotPlan({ ...base, proctoring: NO_SNAPSHOTS });
    expect(plan.due).toBe(false);
    expect(plan.allowed).toBe(false);
  });

  it('does nothing when the attempt is not live', () => {
    const plan = snapshotPlan({ ...base, proctoring: SNAPSHOTS, live: false });
    expect(plan.due).toBe(false);
    expect(plan.allowed).toBe(false);
  });

  it('waits out the gap after a still, then becomes due', () => {
    const waiting = snapshotPlan({
      ...base,
      proctoring: SNAPSHOTS,
      lastSnapshotAtMs: T0,
      snapshotCount: 1,
      nowMs: T0 + 60_000,
    });
    expect(waiting.due).toBe(false);
    expect(waiting.inMs).toBe(210_000);

    const ready = snapshotPlan({
      ...base,
      proctoring: SNAPSHOTS,
      lastSnapshotAtMs: T0,
      snapshotCount: 1,
      nowMs: T0 + 270_000,
    });
    expect(ready.due).toBe(true);
    expect(ready.inMs).toBe(0);
  });

  /**
   * The runner is TOLD to stop rather than being refused on every tick: at the
   * cap, a three-hour paper would otherwise produce one rejected upload per
   * interval for the rest of the sitting.
   */
  it('stops asking once the attempt holds as many stills as it may', () => {
    const plan = snapshotPlan({
      ...base,
      proctoring: SNAPSHOTS,
      snapshotCount: 20,
      cap: 20,
      lastSnapshotAtMs: T0 - 10_000_000,
    });
    expect(plan.allowed).toBe(false);
    expect(plan.due).toBe(false);
    expect(plan.remaining).toBe(0);
  });

  it('reports how many are left', () => {
    const plan = snapshotPlan({ ...base, proctoring: SNAPSHOTS, snapshotCount: 18, cap: 20 });
    expect(plan.remaining).toBe(2);
  });
});

describe('snapshotCapFor', () => {
  it('is zero when there is no interval to count against', () => {
    expect(snapshotCapFor(3600, null)).toBe(0);
  });

  it('covers the paper plus slack for pauses, extensions and reopens', () => {
    // 2h at a 270s effective gap = 27 nominal, +1, x1.5 slack.
    expect(snapshotCapFor(7200, 300)).toBe(42);
  });

  it('is bounded however long the exam and however short the interval', () => {
    expect(snapshotCapFor(86_400, 60)).toBe(SNAPSHOT_CAP_CEILING);
  });

  it('still allows one still for a zero-length paper', () => {
    expect(snapshotCapFor(0, 300)).toBeGreaterThanOrEqual(1);
  });
});

describe('retention', () => {
  it('counts from when the photograph was TAKEN, not from the end of the exam', () => {
    expect(captureExpiresAtMs(T0, 30)).toBe(T0 + 30 * 24 * 3600 * 1000);
  });

  it('expires on the boundary, not after it', () => {
    const expiry = captureExpiresAtMs(T0, 7);
    expect(captureIsExpired(T0, 7, expiry - 1)).toBe(false);
    expect(captureIsExpired(T0, 7, expiry)).toBe(true);
  });

  it('treats zero days as "destroy at once"', () => {
    expect(captureIsExpired(T0, 0, T0)).toBe(true);
  });
});
