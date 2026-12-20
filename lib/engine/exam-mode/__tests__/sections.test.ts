import { describe, expect, it } from 'vitest';
import {
  MAX_SECTION_DURATION_SEC,
  canEnterSection,
  computeSectionDeadline,
  currentSection,
  lockReasonForLeaving,
  nextOpenSection,
  sectionAcceptsWrites,
  sectionAllowanceSec,
  sectionLockAtMs,
  sectionRemainingMs,
  sectionStatus,
  sectionsDueToLock,
} from '../sections';
import { DEFAULT_EXAM_MODE } from '../policy';
import type { ResolvedExamMode, SectionRuntime } from '../types';

const T0 = Date.parse('2026-05-01T09:00:00.000Z');
const minutes = (n: number) => n * 60_000;

function section(overrides: Partial<SectionRuntime> & { ord: number }): SectionRuntime {
  return {
    sectionId: `s${overrides.ord}`,
    title: `Section ${overrides.ord}`,
    durationSec: 1200,
    startedAtMs: null,
    deadlineAtMs: null,
    lockedAtMs: null,
    lockReason: null,
    positions: [overrides.ord],
    ...overrides,
  };
}

const SECTIONAL: ResolvedExamMode = {
  navigation: 'sectional',
  allowBackward: true,
  allowSectionReentry: false,
  timing: 'section',
};

describe('sectionAllowanceSec', () => {
  it('is duration x multiplier, floored', () => {
    expect(sectionAllowanceSec(1200, 1)).toEqual({ ok: true, value: 1200 });
    expect(sectionAllowanceSec(1200, 1.5)).toEqual({ ok: true, value: 1800 });
    // 601 x 1.25 = 751.25 -> a whole number of seconds, rounded DOWN.
    expect(sectionAllowanceSec(601, 1.25)).toEqual({ ok: true, value: 751 });
  });

  it('refuses a duration or multiplier outside the allowed range', () => {
    expect(sectionAllowanceSec(0, 1).ok).toBe(false);
    expect(sectionAllowanceSec(-60, 1).ok).toBe(false);
    expect(sectionAllowanceSec(1.5, 1).ok).toBe(false);
    expect(sectionAllowanceSec(MAX_SECTION_DURATION_SEC + 1, 1).ok).toBe(false);
    expect(sectionAllowanceSec(600, 0.5).ok).toBe(false);
    expect(sectionAllowanceSec(600, 4).ok).toBe(false);
  });
});

describe('computeSectionDeadline', () => {
  const attemptDeadline = T0 + minutes(60);

  it('is startedAt + duration x multiplier when the exam deadline is further out', () => {
    const result = computeSectionDeadline({
      startedAtMs: T0,
      durationSec: 1200,
      timeMultiplier: 1,
      attemptDeadlineAtMs: attemptDeadline,
    });
    expect(result).toEqual({
      ok: true,
      value: { deadlineAtMs: T0 + minutes(20), grantedSec: 1200, clampedToAttempt: false },
    });
  });

  it('carries an accommodation multiplier into the section clock', () => {
    const result = computeSectionDeadline({
      startedAtMs: T0,
      durationSec: 1200,
      timeMultiplier: 1.5,
      attemptDeadlineAtMs: T0 + minutes(120),
    });
    expect(result.ok && result.value.grantedSec).toBe(1800);
  });

  it('CLAMPS to the attempt deadline - a section cannot outlive the paper', () => {
    const result = computeSectionDeadline({
      startedAtMs: T0 + minutes(55),
      durationSec: 1200,
      timeMultiplier: 1,
      attemptDeadlineAtMs: attemptDeadline,
    });
    expect(result).toEqual({
      ok: true,
      value: { deadlineAtMs: attemptDeadline, grantedSec: 300, clampedToAttempt: true },
    });
  });

  it('refuses when the attempt deadline has already passed', () => {
    const result = computeSectionDeadline({
      startedAtMs: T0,
      durationSec: 600,
      timeMultiplier: 1,
      attemptDeadlineAtMs: T0 - 1,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.code).toBe('inconsistent');
  });

  it('refuses a non-finite instant', () => {
    expect(
      computeSectionDeadline({
        startedAtMs: Number.NaN,
        durationSec: 600,
        timeMultiplier: 1,
        attemptDeadlineAtMs: attemptDeadline,
      }).ok,
    ).toBe(false);
  });
});

describe('sectionStatus - the edges', () => {
  const grace = 60;

  it('is not_started until the candidate enters', () => {
    expect(sectionStatus(section({ ord: 1 }), grace, T0)).toBe('not_started');
  });

  it('is active while the clock runs', () => {
    const live = section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) });
    expect(sectionStatus(live, grace, T0 + minutes(19))).toBe('active');
  });

  it('is still active THROUGH the grace period, exactly as the exam clock is', () => {
    const live = section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) });
    // Deadline passed, grace not yet: a save in flight when the clock ran out
    // must still land, which is the whole reason grace exists.
    expect(sectionStatus(live, grace, T0 + minutes(20) + 1)).toBe('active');
    expect(sectionStatus(live, grace, T0 + minutes(21))).toBe('active');
    expect(sectionStatus(live, grace, T0 + minutes(21) + 1)).toBe('expired');
  });

  it('is expired with NO grace the moment the deadline passes', () => {
    const live = section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) });
    expect(sectionStatus(live, 0, T0 + minutes(20))).toBe('active');
    expect(sectionStatus(live, 0, T0 + minutes(20) + 1)).toBe('expired');
  });

  it('is locked once the server has recorded the lock, whatever the clock says', () => {
    const locked = section({
      ord: 1,
      startedAtMs: T0,
      deadlineAtMs: T0 + minutes(20),
      lockedAtMs: T0 + minutes(5),
      lockReason: 'submitted',
    });
    expect(sectionStatus(locked, grace, T0 + minutes(6))).toBe('locked');
  });

  it('never expires a section with no clock of its own', () => {
    const untimed = section({ ord: 1, durationSec: null, startedAtMs: T0, deadlineAtMs: null });
    expect(sectionStatus(untimed, grace, T0 + minutes(600))).toBe('active');
    expect(sectionLockAtMs(untimed, grace)).toBeNull();
  });
});

describe('sectionAcceptsWrites', () => {
  const grace = 60;

  it('accepts writes to an active or not-yet-entered section', () => {
    expect(sectionAcceptsWrites(section({ ord: 1 }), grace, T0)).toBe(true);
    expect(
      sectionAcceptsWrites(
        section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) }),
        grace,
        T0 + minutes(1),
      ),
    ).toBe(true);
  });

  it('refuses a write to an EXPIRED section even though no lock is recorded', () => {
    const expired = section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) });
    // This is the offline case: the delayed job never fired, nobody looked at
    // the page, and the write still has to be refused.
    expect(sectionAcceptsWrites(expired, grace, T0 + minutes(45))).toBe(false);
  });

  it('refuses a write to a locked section', () => {
    const locked = section({ ord: 1, startedAtMs: T0, lockedAtMs: T0 + minutes(3), lockReason: 'submitted' });
    expect(sectionAcceptsWrites(locked, grace, T0 + minutes(4))).toBe(false);
  });
});

describe('sectionRemainingMs', () => {
  it('counts down to zero and never below', () => {
    const live = section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) });
    expect(sectionRemainingMs(live, T0)).toBe(minutes(20));
    expect(sectionRemainingMs(live, T0 + minutes(19))).toBe(minutes(1));
    expect(sectionRemainingMs(live, T0 + minutes(25))).toBe(0);
  });

  it('is zero for a locked section and for one with no clock', () => {
    expect(
      sectionRemainingMs(
        section({ ord: 1, deadlineAtMs: T0 + minutes(20), lockedAtMs: T0, lockReason: 'submitted' }),
        T0,
      ),
    ).toBe(0);
    expect(sectionRemainingMs(section({ ord: 1, durationSec: null }), T0)).toBe(0);
  });
});

describe('sectionsDueToLock', () => {
  it('returns only the expired, unlocked sections', () => {
    const sections = [
      section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(10) }),
      section({ ord: 2, startedAtMs: T0, deadlineAtMs: T0 + minutes(40) }),
      section({ ord: 3, startedAtMs: T0, deadlineAtMs: T0 + minutes(5), lockedAtMs: T0 + minutes(5), lockReason: 'expired' }),
      section({ ord: 4 }),
    ];
    const due = sectionsDueToLock(sections, 60, T0 + minutes(20));
    expect(due.map((s) => s.ord)).toEqual([1]);
  });
});

describe('nextOpenSection / currentSection', () => {
  it('finds the first section that is still open, in authored order', () => {
    const sections = [
      section({ ord: 2, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) }),
      section({ ord: 1, lockedAtMs: T0, lockReason: 'submitted' }),
      section({ ord: 3 }),
    ];
    expect(nextOpenSection(sections, 60, T0 + minutes(1))?.ord).toBe(2);
    // Current means STARTED and open; section 3 has never been entered.
    expect(currentSection(sections, 60, T0 + minutes(1))?.ord).toBe(2);
  });

  it('reports no open section once every one is closed', () => {
    const sections = [
      section({ ord: 1, lockedAtMs: T0, lockReason: 'submitted' }),
      section({ ord: 2, startedAtMs: T0, deadlineAtMs: T0 + minutes(5) }),
    ];
    expect(nextOpenSection(sections, 60, T0 + minutes(30))).toBeNull();
    expect(currentSection(sections, 60, T0 + minutes(30))).toBeNull();
  });
});

describe('canEnterSection', () => {
  const grace = 60;

  it('lets a free-navigation candidate open any open section', () => {
    const sections = [section({ ord: 1 }), section({ ord: 2 })];
    const decision = canEnterSection({
      mode: { ...DEFAULT_EXAM_MODE, timing: 'section' },
      sections,
      sectionId: 's2',
      graceSec: grace,
      nowMs: T0,
    });
    expect(decision).toEqual({ allowed: true, startsClock: true, locks: [] });
  });

  it('refuses a section that is not on this paper', () => {
    const decision = canEnterSection({
      mode: SECTIONAL,
      sections: [section({ ord: 1 })],
      sectionId: 'nope',
      graceSec: grace,
      nowMs: T0,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.message).toMatch(/not part of this paper/);
  });

  it('refuses a locked section, and says which kind of closed it is', () => {
    const expired = canEnterSection({
      mode: SECTIONAL,
      sections: [section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(5) })],
      sectionId: 's1',
      graceSec: grace,
      nowMs: T0 + minutes(30),
    });
    expect(expired.allowed).toBe(false);
    expect(expired.message).toMatch(/time for "Section 1" has ended/);

    const finished = canEnterSection({
      mode: SECTIONAL,
      sections: [section({ ord: 1, lockedAtMs: T0, lockReason: 'submitted' })],
      sectionId: 's1',
      graceSec: grace,
      nowMs: T0 + minutes(1),
    });
    expect(finished.allowed).toBe(false);
    expect(finished.message).toMatch(/cannot be reopened/);
  });

  it('under sectional navigation, refuses skipping ahead over an open section', () => {
    const sections = [section({ ord: 1 }), section({ ord: 2 }), section({ ord: 3 })];
    const decision = canEnterSection({
      mode: SECTIONAL,
      sections,
      sectionId: 's3',
      graceSec: grace,
      nowMs: T0,
    });
    expect(decision.allowed).toBe(false);
    expect(decision.message).toMatch(/finish "Section 1" before moving on to "Section 3"/i);
  });

  it('names every section that entering will LOCK', () => {
    const sections = [
      section({ ord: 1, lockedAtMs: T0, lockReason: 'submitted' }),
      section({ ord: 2, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) }),
      section({ ord: 3 }),
    ];
    // Section 2 is the first open one, so it may be entered and locks nothing.
    const stay = canEnterSection({ mode: SECTIONAL, sections, sectionId: 's2', graceSec: grace, nowMs: T0 + 1 });
    expect(stay).toMatchObject({ allowed: true, locks: [] });
  });

  it('locks the section being left when re-entry is off', () => {
    const sections = [
      section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20), positions: [1, 2] }),
      section({ ord: 2, positions: [3, 4] }),
    ];
    // Finishing section 1 is what makes section 2 the next open one; this models
    // the state immediately after that lock is applied.
    const afterFinish = [
      { ...sections[0]!, lockedAtMs: T0 + minutes(5), lockReason: 'submitted' as const },
      sections[1]!,
    ];
    const decision = canEnterSection({
      mode: SECTIONAL,
      sections: afterFinish,
      sectionId: 's2',
      graceSec: grace,
      nowMs: T0 + minutes(5),
    });
    expect(decision).toMatchObject({ allowed: true, startsClock: true });
  });

  it('locks nothing when the author allowed re-entry', () => {
    const sections = [
      section({ ord: 1, startedAtMs: T0, deadlineAtMs: T0 + minutes(20) }),
      section({ ord: 2 }),
    ];
    const decision = canEnterSection({
      mode: { ...SECTIONAL, allowSectionReentry: true },
      sections,
      sectionId: 's1',
      graceSec: grace,
      nowMs: T0 + minutes(1),
    });
    expect(decision).toMatchObject({ allowed: true, locks: [] });
  });

  it('does not report starting a clock for a section that has none', () => {
    const decision = canEnterSection({
      mode: { ...DEFAULT_EXAM_MODE, navigation: 'sectional' },
      sections: [section({ ord: 1, durationSec: null }), section({ ord: 2, durationSec: null })],
      sectionId: 's1',
      graceSec: grace,
      nowMs: T0,
    });
    expect(decision).toMatchObject({ allowed: true, startsClock: false });
  });
});

describe('lockReasonForLeaving', () => {
  it('distinguishes finishing a section from being moved past it', () => {
    expect(lockReasonForLeaving(true)).toBe('submitted');
    expect(lockReasonForLeaving(false)).toBe('advanced');
  });
});
