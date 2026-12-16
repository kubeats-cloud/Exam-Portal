import { describe, expect, it } from 'vitest';
import {
  MAX_EXTENSION_SEC,
  MAX_REOPEN_ALLOWANCE_SEC,
  PRESENCE_ONLINE_SEC,
  PRESENCE_STALE_SEC,
  canExtend,
  canPause,
  canReopen,
  canResume,
  presenceFrom,
  progressPercent,
  validateExtension,
  validateReopenAllowance,
  type AttemptControlState,
} from '../index';

const live = (overrides: Partial<AttemptControlState> = {}): AttemptControlState => ({
  status: 'IN_PROGRESS',
  paused: false,
  deadlineAtMs: Date.parse('2026-05-01T10:00:00.000Z'),
  resultReleased: false,
  ...overrides,
});

describe('pause / resume', () => {
  it('pauses a live, unpaused attempt', () => {
    expect(canPause(live()).ok).toBe(true);
  });

  it('refuses to pause twice', () => {
    expect(canPause(live({ paused: true })).ok).toBe(false);
  });

  it('refuses to pause an attempt that is not running', () => {
    for (const status of ['PRECREATED', 'SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED'] as const) {
      expect(canPause(live({ status })).ok).toBe(false);
    }
  });

  it('resumes only a paused attempt', () => {
    expect(canResume(live({ paused: true })).ok).toBe(true);
    expect(canResume(live()).ok).toBe(false);
  });
});

describe('extend', () => {
  it('accepts a sensible extension', () => {
    const result = validateExtension(600);
    expect(result.ok && result.value).toBe(600);
  });

  it('refuses a negative one — shortening is not an invigilator action', () => {
    const result = validateExtension(-600);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toMatch(/adds time/);
  });

  it('refuses zero and fractions', () => {
    expect(validateExtension(0).ok).toBe(false);
    expect(validateExtension(1.5).ok).toBe(false);
  });

  it('caps a single extension', () => {
    expect(validateExtension(MAX_EXTENSION_SEC).ok).toBe(true);
    expect(validateExtension(MAX_EXTENSION_SEC + 1).ok).toBe(false);
  });

  it('only extends a running exam', () => {
    expect(canExtend(live()).ok).toBe(true);
    expect(canExtend(live({ status: 'SUBMITTED' })).ok).toBe(false);
    expect(canExtend(live({ status: 'PRECREATED' })).ok).toBe(false);
  });

  it('refuses when there is no deadline to move', () => {
    expect(canExtend(live({ deadlineAtMs: null })).ok).toBe(false);
  });
});

describe('reopen', () => {
  it('reopens a submitted attempt whose result is still held', () => {
    expect(canReopen(live({ status: 'SUBMITTED' })).ok).toBe(true);
    expect(canReopen(live({ status: 'AUTO_SUBMITTED' })).ok).toBe(true);
  });

  it('REFUSES once the result has been released', () => {
    // Pass 4 made release one-way. Reopening a published mark would contradict
    // what the candidate has already been told.
    const result = canReopen(live({ status: 'AUTO_SUBMITTED', resultReleased: true }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toMatch(/already been released/);
  });

  it('refuses an attempt that is already running, or never started', () => {
    expect(canReopen(live()).ok).toBe(false);
    expect(canReopen(live({ status: 'PRECREATED' })).ok).toBe(false);
  });

  it('bounds the new allowance', () => {
    expect(validateReopenAllowance(900).ok).toBe(true);
    expect(validateReopenAllowance(0).ok).toBe(false);
    expect(validateReopenAllowance(-1).ok).toBe(false);
    expect(validateReopenAllowance(MAX_REOPEN_ALLOWANCE_SEC + 1).ok).toBe(false);
  });
});

describe('presence', () => {
  const NOW = Date.parse('2026-05-01T09:30:00.000Z');

  it('is online within two heartbeats', () => {
    expect(presenceFrom(NOW - 10_000, NOW)).toBe('online');
    expect(presenceFrom(NOW - PRESENCE_ONLINE_SEC * 1000, NOW)).toBe('online');
  });

  it('degrades through slow to stale', () => {
    expect(presenceFrom(NOW - (PRESENCE_ONLINE_SEC + 1) * 1000, NOW)).toBe('slow');
    expect(presenceFrom(NOW - PRESENCE_STALE_SEC * 1000, NOW)).toBe('slow');
    expect(presenceFrom(NOW - (PRESENCE_STALE_SEC + 1) * 1000, NOW)).toBe('stale');
  });

  it('distinguishes "never arrived" from "gone quiet"', () => {
    expect(presenceFrom(null, NOW)).toBe('never_seen');
    expect(presenceFrom(Number.NaN, NOW)).toBe('never_seen');
  });
});

describe('progressPercent', () => {
  it('is a whole percentage', () => {
    expect(progressPercent(1, 3)).toBe(33);
    expect(progressPercent(2, 3)).toBe(67);
    expect(progressPercent(4, 4)).toBe(100);
  });

  it('never exceeds 100 or dips below 0', () => {
    expect(progressPercent(9, 4)).toBe(100);
    expect(progressPercent(-3, 4)).toBe(0);
  });

  it('treats an empty paper as 0 rather than dividing by zero', () => {
    expect(progressPercent(0, 0)).toBe(0);
  });
});
