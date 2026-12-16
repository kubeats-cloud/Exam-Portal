import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RELEASE_POLICY,
  normaliseReleasePolicy,
  parseReleasePolicy,
  releaseAtMs,
  releaseDecision,
  releasePolicyOf,
  resultVisibility,
} from '../release';
import type { ReleasePolicy } from '../../exam/types';

const CLOSES = Date.UTC(2026, 2, 1, 10, 0, 0);
const BEFORE = CLOSES - 60_000;
const AFTER = CLOSES + 60_000;

describe('normaliseReleasePolicy', () => {
  it('passes the canonical values through', () => {
    expect(normaliseReleasePolicy('after_close')).toBe('after_close');
    expect(normaliseReleasePolicy('immediate')).toBe('immediate');
    expect(normaliseReleasePolicy('manual')).toBe('manual');
  });

  it('accepts the spec’s alternative spellings', () => {
    expect(normaliseReleasePolicy('hold_until_close')).toBe('after_close');
    expect(normaliseReleasePolicy('instant')).toBe('immediate');
  });

  it('is case- and whitespace-insensitive', () => {
    expect(normaliseReleasePolicy('  INSTANT ')).toBe('immediate');
  });

  it('rejects anything else', () => {
    expect(normaliseReleasePolicy('later')).toBeNull();
    expect(normaliseReleasePolicy(null)).toBeNull();
    expect(normaliseReleasePolicy(7)).toBeNull();
  });

  it('parseReleasePolicy reports the accepted values in its error', () => {
    const result = parseReleasePolicy('whenever');
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.message).toContain('hold_until_close');
  });
});

describe('releasePolicyOf', () => {
  it('defaults to holding until the window closes', () => {
    expect(releasePolicyOf(null)).toBe('after_close');
    expect(releasePolicyOf(undefined)).toBe('after_close');
    expect(DEFAULT_RELEASE_POLICY).toBe('after_close');
  });

  it('falls back to the default for an unrecognised stored value', () => {
    // A hand-edited settings blob must not silently become "immediate".
    expect(releasePolicyOf({ feedback: { releasePolicy: 'nonsense' } } as never)).toBe('after_close');
  });

  it('reads an alias stored in settings', () => {
    expect(releasePolicyOf({ feedback: { releasePolicy: 'instant' } } as never)).toBe('immediate');
  });
});

describe('releaseDecision', () => {
  const decide = (
    policy: ReleasePolicy,
    trigger: 'grading' | 'window_close' | 'manual',
    nowMs = BEFORE,
    alreadyReleased = false,
  ) => releaseDecision({ policy, trigger, closesAtMs: CLOSES, nowMs, alreadyReleased });

  it('releases an "immediate" exam as soon as grading finishes', () => {
    expect(decide('immediate', 'grading')).toEqual({ release: true, trigger: 'grading' });
  });

  it('holds an "after_close" exam at grading time', () => {
    expect(decide('after_close', 'grading')).toEqual({
      release: false,
      reason: 'policy_holds_until_close',
    });
  });

  it('holds a "manual" exam at grading time', () => {
    expect(decide('manual', 'grading')).toEqual({
      release: false,
      reason: 'policy_requires_manual_release',
    });
  });

  it('releases an "after_close" exam once the window has closed', () => {
    expect(decide('after_close', 'window_close', AFTER)).toEqual({
      release: true,
      trigger: 'window_close',
    });
  });

  it('refuses to release early even when the close job fires early', () => {
    // The delayed job can fire a moment early; the clock, not the job, decides.
    expect(decide('after_close', 'window_close', BEFORE)).toEqual({
      release: false,
      reason: 'window_not_closed_yet',
    });
  });

  it('catches up an "immediate" result that was never released at grading', () => {
    // Self-healing: a grading-time release lost to a queue outage must not leave
    // one candidate with the only permanently hidden result in the cohort.
    expect(decide('immediate', 'window_close', AFTER)).toEqual({
      release: true,
      trigger: 'window_close',
    });
  });

  it('never auto-releases a "manual" exam at close', () => {
    expect(decide('manual', 'window_close', AFTER)).toEqual({
      release: false,
      reason: 'policy_requires_manual_release',
    });
  });

  it('a manual staff release always wins, before close and under any policy', () => {
    for (const policy of ['after_close', 'immediate', 'manual'] as ReleasePolicy[]) {
      expect(decide(policy, 'manual', BEFORE)).toEqual({ release: true, trigger: 'manual' });
    }
  });

  it('never releases twice', () => {
    expect(decide('immediate', 'grading', BEFORE, true)).toEqual({
      release: false,
      reason: 'already_released',
    });
    expect(decide('after_close', 'manual', AFTER, true)).toEqual({
      release: false,
      reason: 'already_released',
    });
  });
});

describe('releaseAtMs', () => {
  it('schedules the automatic release at the window close', () => {
    expect(releaseAtMs('after_close', CLOSES)).toBe(CLOSES);
  });

  it('schedules nothing for policies that do not release on a timer', () => {
    expect(releaseAtMs('immediate', CLOSES)).toBeNull();
    expect(releaseAtMs('manual', CLOSES)).toBeNull();
  });

  it('schedules nothing without a close time', () => {
    expect(releaseAtMs('after_close', Number.NaN)).toBeNull();
  });
});

describe('resultVisibility', () => {
  const feedback = {
    showScore: true,
    showCorrectAnswers: true,
    showSectionBreakdown: true,
  };

  it('shows nothing at all while the result is held', () => {
    expect(
      resultVisibility({
        releasedAtMs: null,
        nowMs: AFTER,
        feedback,
        windowClosed: true,
        liveAttempts: 0,
      }),
    ).toEqual({
      released: false,
      showScore: false,
      showSectionBreakdown: false,
      showCorrectAnswers: false,
    });
  });

  it('treats a future release timestamp as not yet released', () => {
    const view = resultVisibility({
      releasedAtMs: AFTER,
      nowMs: BEFORE,
      feedback,
      windowClosed: false,
      liveAttempts: 0,
    });
    expect(view.released).toBe(false);
  });

  it('shows the score and breakdown once released', () => {
    const view = resultVisibility({
      releasedAtMs: BEFORE,
      nowMs: AFTER,
      feedback,
      windowClosed: true,
      liveAttempts: 0,
    });
    expect(view).toMatchObject({ released: true, showScore: true, showSectionBreakdown: true });
  });

  it('withholds the answer key while another candidate is still sitting', () => {
    // The releasing-early case: an "instant" exam, one candidate finished, the
    // rest of the lab still working. Score yes; key no.
    const view = resultVisibility({
      releasedAtMs: BEFORE,
      nowMs: BEFORE + 1,
      feedback,
      windowClosed: false,
      liveAttempts: 3,
    });
    expect(view.showScore).toBe(true);
    expect(view.showCorrectAnswers).toBe(false);
  });

  it('allows the answer key once every sitting on the schedule has finished', () => {
    const view = resultVisibility({
      releasedAtMs: BEFORE,
      nowMs: BEFORE + 1,
      feedback,
      windowClosed: false,
      liveAttempts: 0,
    });
    expect(view.showCorrectAnswers).toBe(true);
  });

  it('allows the answer key once the window has closed, even with a stuck attempt', () => {
    const view = resultVisibility({
      releasedAtMs: BEFORE,
      nowMs: AFTER,
      feedback,
      windowClosed: true,
      liveAttempts: 1,
    });
    expect(view.showCorrectAnswers).toBe(true);
  });

  it('never shows the answer key when the exam has not opted in', () => {
    const view = resultVisibility({
      releasedAtMs: BEFORE,
      nowMs: AFTER,
      feedback: { ...feedback, showCorrectAnswers: false },
      windowClosed: true,
      liveAttempts: 0,
    });
    expect(view.showCorrectAnswers).toBe(false);
  });

  it('can release a result with the score suppressed', () => {
    const view = resultVisibility({
      releasedAtMs: BEFORE,
      nowMs: AFTER,
      feedback: { ...feedback, showScore: false, showSectionBreakdown: false },
      windowClosed: true,
      liveAttempts: 0,
    });
    expect(view).toMatchObject({ released: true, showScore: false, showSectionBreakdown: false });
  });
});
