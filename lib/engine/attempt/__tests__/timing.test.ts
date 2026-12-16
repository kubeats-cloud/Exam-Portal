import { describe, expect, it } from 'vitest';
import {
  AMBER_THRESHOLD_SEC,
  computeAllowanceSec,
  autoSubmitAtMs,
  canStart,
  clockOffsetMs,
  computeDeadline,
  formatRemaining,
  isWithinGrace,
  RED_THRESHOLD_SEC,
  remainingFromSync,
  remainingMs,
  timerState,
} from '../timing';

/**
 * Exam timing. These tests are the specification of
 * `deadline_at = min(started_at + duration × multiplier, schedule.closes_at)`
 * and of the countdown the candidate sees.
 */

const T0 = Date.UTC(2026, 2, 15, 9, 0, 0); // 09:00:00Z
const HOUR = 3_600_000;

/**
 * The allowance, not an absolute deadline, is what start_attempt() receives —
 * so started_at and deadline_at come from one Postgres clock reading instead of
 * disagreeing by the round-trip time.
 */
describe('computeAllowanceSec', () => {
  it.each([
    ['no extra time', 3600, 1, 3600],
    ['half again', 3600, 1.5, 5400],
    ['double', 1800, 2, 3600],
    ['a fractional product floors', 1000, 1.25, 1250],
    ['an awkward product floors', 1001, 1.5, 1501],
    ['one second', 1, 1, 1],
  ])('%s', (_label, durationSec, multiplier, expected) => {
    const result = computeAllowanceSec(durationSec, multiplier);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe(expected);
  });

  it('agrees with computeDeadline when the window is wide', () => {
    const allowance = computeAllowanceSec(3600, 1.5);
    const deadline = computeDeadline({
      startedAtMs: T0,
      durationSec: 3600,
      timeMultiplier: 1.5,
      closesAtMs: T0 + 10 * HOUR,
    });
    if (!allowance.ok || !deadline.ok) throw new Error('expected ok');
    expect(allowance.value).toBe(deadline.value.grantedSec);
  });

  it.each([
    ['a zero duration', 0, 1],
    ['a negative duration', -60, 1],
    ['a fractional duration', 10.5, 1],
    ['a duration beyond 24h', 90_000, 1],
    ['a multiplier below 1', 3600, 0.5],
    ['a multiplier above 3', 3600, 4],
    ['a NaN multiplier', 3600, Number.NaN],
  ])('rejects %s', (_label, durationSec, multiplier) => {
    expect(computeAllowanceSec(durationSec, multiplier).ok).toBe(false);
  });
});

describe('computeDeadline', () => {
  it('grants the full duration when the window is wide', () => {
    const result = computeDeadline({
      startedAtMs: T0,
      durationSec: 3600,
      timeMultiplier: 1,
      closesAtMs: T0 + 4 * HOUR,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.deadlineAtMs).toBe(T0 + HOUR);
    expect(result.value.grantedSec).toBe(3600);
    expect(result.value.clampedToWindow).toBe(false);
  });

  it('applies an accommodation multiplier', () => {
    const result = computeDeadline({
      startedAtMs: T0,
      durationSec: 3600,
      timeMultiplier: 1.5,
      closesAtMs: T0 + 4 * HOUR,
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.grantedSec).toBe(5400);
    expect(result.value.deadlineAtMs).toBe(T0 + 1.5 * HOUR);
  });

  it('clamps to the close of the window', () => {
    // Started 30 min before close, with a 60 min allowance.
    const closesAt = T0 + 30 * 60_000;
    const result = computeDeadline({
      startedAtMs: T0,
      durationSec: 3600,
      timeMultiplier: 1,
      closesAtMs: closesAt,
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.deadlineAtMs).toBe(closesAt);
    expect(result.value.grantedSec).toBe(1800);
    expect(result.value.clampedToWindow).toBe(true);
  });

  it('clamps extra time to the window too', () => {
    const closesAt = T0 + HOUR;
    const result = computeDeadline({
      startedAtMs: T0,
      durationSec: 3600,
      timeMultiplier: 2,
      closesAtMs: closesAt,
    });
    if (!result.ok) throw new Error('expected ok');
    // Extra time cannot buy a candidate time past the close of the exam.
    expect(result.value.deadlineAtMs).toBe(closesAt);
    expect(result.value.clampedToWindow).toBe(true);
  });

  it('lands exactly on the close when the allowance is exact', () => {
    const result = computeDeadline({
      startedAtMs: T0,
      durationSec: 3600,
      timeMultiplier: 1,
      closesAtMs: T0 + HOUR,
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.deadlineAtMs).toBe(T0 + HOUR);
    expect(result.value.clampedToWindow).toBe(false);
  });

  it('floors a fractional allowance to whole seconds', () => {
    const result = computeDeadline({
      startedAtMs: T0,
      durationSec: 1000,
      timeMultiplier: 1.25,
      closesAtMs: T0 + 4 * HOUR,
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.grantedSec).toBe(1250);
  });

  const invalid: Array<[string, Parameters<typeof computeDeadline>[0], string]> = [
    [
      'a zero duration',
      { startedAtMs: T0, durationSec: 0, timeMultiplier: 1, closesAtMs: T0 + HOUR },
      'durationSec',
    ],
    [
      'a duration beyond 24h',
      { startedAtMs: T0, durationSec: 90_000, timeMultiplier: 1, closesAtMs: T0 + HOUR },
      'durationSec',
    ],
    [
      'a fractional duration',
      { startedAtMs: T0, durationSec: 10.5, timeMultiplier: 1, closesAtMs: T0 + HOUR },
      'durationSec',
    ],
    [
      'a multiplier below 1',
      { startedAtMs: T0, durationSec: 3600, timeMultiplier: 0.5, closesAtMs: T0 + HOUR },
      'timeMultiplier',
    ],
    [
      'a multiplier above 3',
      { startedAtMs: T0, durationSec: 3600, timeMultiplier: 10, closesAtMs: T0 + HOUR },
      'timeMultiplier',
    ],
    [
      'a window that already closed',
      { startedAtMs: T0, durationSec: 3600, timeMultiplier: 1, closesAtMs: T0 - 1 },
      'closesAtMs',
    ],
    [
      'a NaN start',
      { startedAtMs: Number.NaN, durationSec: 3600, timeMultiplier: 1, closesAtMs: T0 + HOUR },
      'startedAtMs',
    ],
  ];

  it.each(invalid)('rejects %s', (_label, input, expectedPath) => {
    const result = computeDeadline(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe(expectedPath);
  });
});

describe('remainingMs', () => {
  it('counts down', () => {
    expect(remainingMs(T0 + 60_000, T0)).toBe(60_000);
  });

  it('never goes negative', () => {
    expect(remainingMs(T0, T0 + 60_000)).toBe(0);
  });

  it('is zero exactly on the deadline', () => {
    expect(remainingMs(T0, T0)).toBe(0);
  });

  it('is zero for nonsense input rather than NaN', () => {
    expect(remainingMs(Number.NaN, T0)).toBe(0);
    expect(remainingMs(T0, Number.NaN)).toBe(0);
  });
});

describe('timerState', () => {
  it.each([
    ['an hour left', 60 * 60_000, 'normal'],
    ['just over amber', (AMBER_THRESHOLD_SEC + 1) * 1000, 'normal'],
    ['exactly amber (10 min)', AMBER_THRESHOLD_SEC * 1000, 'amber'],
    ['between amber and red', 7 * 60_000, 'amber'],
    ['just over red', (RED_THRESHOLD_SEC + 1) * 1000, 'amber'],
    ['exactly red (5 min)', RED_THRESHOLD_SEC * 1000, 'red'],
    ['one minute', 60_000, 'red'],
    ['one second', 1000, 'red'],
    ['zero', 0, 'expired'],
  ])('%s → %s', (_label, remaining, expected) => {
    expect(timerState(remaining)).toBe(expected);
  });
});

describe('formatRemaining', () => {
  it.each([
    [0, '00:00:00'],
    [1000, '00:00:01'],
    [59_000, '00:00:59'],
    [60_000, '00:01:00'],
    [600_000, '00:10:00'],
    [3_600_000, '01:00:00'],
    [3_661_000, '01:01:01'],
    [10_800_000, '03:00:00'],
  ])('%sms → %s', (remaining, expected) => {
    expect(formatRemaining(remaining)).toBe(expected);
  });

  it('clamps a negative remaining to zero', () => {
    expect(formatRemaining(-5000)).toBe('00:00:00');
  });
});

describe('canStart', () => {
  const window = { opensAtMs: T0, closesAtMs: T0 + 3 * HOUR, lateStartLimitSec: 900 };

  it('allows a start inside the window', () => {
    expect(canStart(window, T0 + 60_000)).toEqual({ allowed: true });
  });

  it('allows a start exactly on opening', () => {
    expect(canStart(window, T0)).toEqual({ allowed: true });
  });

  it('refuses a start before opening', () => {
    expect(canStart(window, T0 - 1)).toEqual({ allowed: false, reason: 'not_open_yet' });
  });

  it('refuses a start at or after closing', () => {
    expect(canStart(window, T0 + 3 * HOUR)).toEqual({ allowed: false, reason: 'window_closed' });
  });

  it('allows a start exactly on the late-start limit', () => {
    expect(canStart(window, T0 + 900_000)).toEqual({ allowed: true });
  });

  it('refuses a start past the late-start limit', () => {
    expect(canStart(window, T0 + 900_001)).toEqual({
      allowed: false,
      reason: 'late_start_passed',
    });
  });

  it('treats a limit of 0 as no limit', () => {
    const open = { ...window, lateStartLimitSec: 0 };
    expect(canStart(open, T0 + 2 * HOUR)).toEqual({ allowed: true });
  });

  it('still refuses a closed window even with no late limit', () => {
    const open = { ...window, lateStartLimitSec: 0 };
    expect(canStart(open, T0 + 4 * HOUR)).toEqual({ allowed: false, reason: 'window_closed' });
  });
});

describe('autoSubmitAtMs', () => {
  it('adds the grace period to the deadline', () => {
    expect(autoSubmitAtMs(T0, 60)).toBe(T0 + 60_000);
  });

  it('treats a zero or negative grace as none', () => {
    expect(autoSubmitAtMs(T0, 0)).toBe(T0);
    expect(autoSubmitAtMs(T0, -5)).toBe(T0);
  });
});

describe('isWithinGrace', () => {
  it('accepts a write inside the grace period', () => {
    expect(isWithinGrace(T0, 60, T0 + 30_000)).toBe(true);
  });

  it('accepts a write exactly at the end of grace', () => {
    expect(isWithinGrace(T0, 60, T0 + 60_000)).toBe(true);
  });

  it('rejects a write after grace', () => {
    expect(isWithinGrace(T0, 60, T0 + 60_001)).toBe(false);
  });
});

/**
 * The reason the runner never reads the device clock: these two functions let it
 * measure elapsed time monotonically from a server-supplied sync point.
 */
describe('clock synchronisation', () => {
  it('computes the offset between server and device', () => {
    expect(clockOffsetMs(T0, T0 - 5000)).toBe(5000); // device is 5s slow
    expect(clockOffsetMs(T0, T0 + 5000)).toBe(-5000); // device is 5s fast
  });

  it('counts down from a sync point using monotonic elapsed time', () => {
    const deadline = T0 + 600_000; // 10 minutes after the sync
    expect(remainingFromSync(deadline, T0, 0)).toBe(600_000);
    expect(remainingFromSync(deadline, T0, 60_000)).toBe(540_000);
    expect(remainingFromSync(deadline, T0, 600_000)).toBe(0);
    expect(remainingFromSync(deadline, T0, 900_000)).toBe(0);
  });

  it('ignores a device clock that jumps backwards', () => {
    // A negative elapsed can only come from a clock being changed; treat as 0.
    const deadline = T0 + 600_000;
    expect(remainingFromSync(deadline, T0, -120_000)).toBe(600_000);
  });

  it('is unaffected by a wrong device clock, given a correct sync', () => {
    // The device believes it is a year earlier; the countdown is still right
    // because it is derived from serverNow plus monotonic elapsed time.
    const deadline = T0 + 300_000;
    const elapsed = 120_000;
    expect(remainingFromSync(deadline, T0, elapsed)).toBe(180_000);
  });
});
