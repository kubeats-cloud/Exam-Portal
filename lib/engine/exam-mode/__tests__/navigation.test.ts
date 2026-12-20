import { describe, expect, it } from 'vitest';
import {
  acceptItemWrite,
  acceptLinearWrite,
  canNavigateTo,
  linearClosedPositions,
  navigationFrontier,
  reachablePositions,
  sectionOfPosition,
} from '../navigation';
import { DEFAULT_EXAM_MODE } from '../policy';
import type { PositionProgress, ResolvedExamMode, SectionRuntime } from '../types';

const T0 = Date.parse('2026-05-01T09:00:00.000Z');
const minutes = (n: number) => n * 60_000;

const LINEAR: ResolvedExamMode = {
  navigation: 'linear',
  allowBackward: false,
  allowSectionReentry: false,
  timing: 'exam',
};

const SECTIONAL: ResolvedExamMode = {
  navigation: 'sectional',
  allowBackward: true,
  allowSectionReentry: false,
  timing: 'section',
};

function progressOf(spec: Array<[number, boolean, boolean]>): PositionProgress[] {
  return spec.map(([position, answered, visited]) => ({ position, answered, visited }));
}

const TWO_SECTIONS: SectionRuntime[] = [
  {
    sectionId: 'a',
    ord: 1,
    title: 'Part A',
    durationSec: 1200,
    startedAtMs: T0,
    deadlineAtMs: T0 + minutes(20),
    lockedAtMs: null,
    lockReason: null,
    positions: [1, 2, 3],
  },
  {
    sectionId: 'b',
    ord: 2,
    title: 'Part B',
    durationSec: 1200,
    startedAtMs: null,
    deadlineAtMs: null,
    lockedAtMs: null,
    lockReason: null,
    positions: [4, 5, 6],
  },
];

describe('navigationFrontier / linearClosedPositions', () => {
  it('treats the furthest visited or answered question as the frontier', () => {
    expect(navigationFrontier(progressOf([[1, true, true], [2, false, true], [3, false, false]]))).toBe(2);
    expect(navigationFrontier(progressOf([[1, false, false]]))).toBe(0);
  });

  it('closes an answered question only once the candidate has moved past it', () => {
    // On question 1, having answered it: still open.
    expect(linearClosedPositions(progressOf([[1, true, true], [2, false, false]]))).toEqual([]);
    // Moved to question 2: question 1 is closed.
    expect(linearClosedPositions(progressOf([[1, true, true], [2, false, true]]))).toEqual([1]);
  });

  it('never closes a SKIPPED question', () => {
    const progress = progressOf([[1, false, true], [2, true, true], [3, false, true]]);
    // 1 was skipped and stays open; 2 is answered and behind the frontier.
    expect(linearClosedPositions(progress)).toEqual([2]);
  });
});

describe('canNavigateTo - free navigation', () => {
  const base = {
    mode: DEFAULT_EXAM_MODE,
    totalItems: 6,
    progress: progressOf([[1, true, true], [2, true, true], [3, false, true]]),
    sections: [] as SectionRuntime[],
    graceSec: 60,
    nowMs: T0,
  };

  it('allows any question in either direction', () => {
    expect(canNavigateTo({ ...base, from: 3, to: 1 })).toEqual({ allowed: true });
    expect(canNavigateTo({ ...base, from: 1, to: 6 })).toEqual({ allowed: true });
    expect(canNavigateTo({ ...base, from: 2, to: 2 })).toEqual({ allowed: true });
  });

  it('refuses a position off the end of the paper', () => {
    const decision = canNavigateTo({ ...base, from: 1, to: 7 });
    expect(decision).toMatchObject({ allowed: false, reason: 'out_of_range' });
    expect(canNavigateTo({ ...base, from: 1, to: 0 }).allowed).toBe(false);
    expect(canNavigateTo({ ...base, from: 1, to: 1.5 }).allowed).toBe(false);
  });
});

describe('canNavigateTo - linear navigation', () => {
  const base = {
    mode: LINEAR,
    totalItems: 6,
    sections: [] as SectionRuntime[],
    graceSec: 60,
    nowMs: T0,
  };

  it('always allows going forward', () => {
    expect(
      canNavigateTo({ ...base, from: 1, to: 2, progress: progressOf([[1, true, true]]) }),
    ).toEqual({ allowed: true });
  });

  it('refuses going back to an ANSWERED question', () => {
    const progress = progressOf([[1, true, true], [2, true, true], [3, false, true]]);
    const decision = canNavigateTo({ ...base, from: 3, to: 1, progress });
    expect(decision).toMatchObject({ allowed: false, reason: 'backward_closed' });
    expect(decision.allowed === false && decision.message).toMatch(/already answered/);
  });

  it('ALLOWS going back to a skipped question', () => {
    const progress = progressOf([[1, false, true], [2, true, true], [3, false, true]]);
    expect(canNavigateTo({ ...base, from: 3, to: 1, progress })).toEqual({ allowed: true });
    expect(canNavigateTo({ ...base, from: 3, to: 2, progress }).allowed).toBe(false);
  });
});

describe('canNavigateTo - sections', () => {
  it('refuses a question in an expired section', () => {
    const decision = canNavigateTo({
      mode: { ...DEFAULT_EXAM_MODE, timing: 'section' },
      from: 4,
      to: 1,
      totalItems: 6,
      progress: progressOf([]),
      sections: TWO_SECTIONS,
      graceSec: 60,
      nowMs: T0 + minutes(45),
    });
    expect(decision).toMatchObject({ allowed: false, reason: 'section_locked' });
    expect(decision.allowed === false && decision.message).toMatch(/time for "Part A" has ended/);
  });

  it('refuses a question in a section finished by the candidate', () => {
    const sections: SectionRuntime[] = [
      { ...TWO_SECTIONS[0]!, lockedAtMs: T0 + minutes(5), lockReason: 'submitted' },
      { ...TWO_SECTIONS[1]!, startedAtMs: T0 + minutes(5), deadlineAtMs: T0 + minutes(25) },
    ];
    const decision = canNavigateTo({
      mode: SECTIONAL,
      from: 4,
      to: 2,
      totalItems: 6,
      progress: progressOf([]),
      sections,
      graceSec: 60,
      nowMs: T0 + minutes(6),
    });
    expect(decision.allowed === false && decision.message).toMatch(/cannot be reopened/);
  });

  it('refuses crossing from one open section into another under sectional mode', () => {
    const decision = canNavigateTo({
      mode: SECTIONAL,
      from: 2,
      to: 4,
      totalItems: 6,
      progress: progressOf([]),
      sections: TWO_SECTIONS,
      graceSec: 60,
      nowMs: T0 + minutes(1),
    });
    expect(decision).toMatchObject({ allowed: false, reason: 'section_not_reachable' });
    expect(decision.allowed === false && decision.message).toMatch(/Finish "Part A"/);
  });

  it('allows free movement WITHIN the open section under sectional mode', () => {
    expect(
      canNavigateTo({
        mode: SECTIONAL,
        from: 1,
        to: 3,
        totalItems: 6,
        progress: progressOf([]),
        sections: TWO_SECTIONS,
        graceSec: 60,
        nowMs: T0 + minutes(1),
      }),
    ).toEqual({ allowed: true });
    expect(
      canNavigateTo({
        mode: SECTIONAL,
        from: 3,
        to: 1,
        totalItems: 6,
        progress: progressOf([]),
        sections: TWO_SECTIONS,
        graceSec: 60,
        nowMs: T0 + minutes(1),
      }),
    ).toEqual({ allowed: true });
  });

  it('lets the candidate into the next section once the current one is closed', () => {
    const sections: SectionRuntime[] = [
      { ...TWO_SECTIONS[0]!, lockedAtMs: T0 + minutes(5), lockReason: 'submitted' },
      TWO_SECTIONS[1]!,
    ];
    expect(
      canNavigateTo({
        mode: SECTIONAL,
        from: 3,
        to: 4,
        totalItems: 6,
        progress: progressOf([]),
        sections,
        graceSec: 60,
        nowMs: T0 + minutes(6),
      }),
    ).toEqual({ allowed: true });
  });
});

describe('sectionOfPosition', () => {
  it('maps a paper position to its section', () => {
    expect(sectionOfPosition(TWO_SECTIONS, 5)?.sectionId).toBe('b');
    expect(sectionOfPosition(TWO_SECTIONS, 9)).toBeNull();
    expect(sectionOfPosition([], 1)).toBeNull();
  });
});

describe('acceptLinearWrite - the SERVER rule', () => {
  it('accepts a first answer at any position', () => {
    expect(acceptLinearWrite({ position: 1, answeredPositions: [5, 6] }).ok).toBe(true);
  });

  it('accepts revising an answer while nothing later has been answered', () => {
    expect(acceptLinearWrite({ position: 3, answeredPositions: [1, 2, 3] }).ok).toBe(true);
  });

  it('refuses revising an answer once a later question has been answered', () => {
    const result = acceptLinearWrite({ position: 1, answeredPositions: [1, 2] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/answered in order/);
  });

  it('accepts CLEARING a question nothing later depends on, and refuses once past', () => {
    // A cleared answer leaves the answered set, which is what makes "clear then
    // re-answer" work at the frontier and stay refused behind it.
    expect(acceptLinearWrite({ position: 2, answeredPositions: [1, 2] }).ok).toBe(true);
    expect(acceptLinearWrite({ position: 2, answeredPositions: [1, 2, 3] }).ok).toBe(false);
  });
});

describe('acceptItemWrite', () => {
  const answered = [1, 2];

  it('refuses a write into an expired section before it considers navigation', () => {
    const result = acceptItemWrite({
      mode: { ...LINEAR, timing: 'section' },
      position: 1,
      sections: TWO_SECTIONS,
      answeredPositions: answered,
      graceSec: 60,
      nowMs: T0 + minutes(45),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.path).toBe('sectionId');
      expect(result.errors[0]?.message).toMatch(/time for "Part A" has ended/);
    }
  });

  it('refuses a write into a finished section', () => {
    const sections = [
      { ...TWO_SECTIONS[0]!, lockedAtMs: T0 + minutes(2), lockReason: 'submitted' as const },
      TWO_SECTIONS[1]!,
    ];
    const result = acceptItemWrite({
      mode: SECTIONAL,
      position: 2,
      sections,
      answeredPositions: [],
      graceSec: 60,
      nowMs: T0 + minutes(3),
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/completed/);
  });

  it('applies the linear rule inside an open section', () => {
    expect(
      acceptItemWrite({
        mode: { ...LINEAR, timing: 'section' },
        position: 1,
        sections: TWO_SECTIONS,
        answeredPositions: answered,
        graceSec: 60,
        nowMs: T0 + minutes(1),
      }).ok,
    ).toBe(false);

    expect(
      acceptItemWrite({
        mode: { ...LINEAR, timing: 'section' },
        position: 3,
        sections: TWO_SECTIONS,
        answeredPositions: answered,
        graceSec: 60,
        nowMs: T0 + minutes(1),
      }).ok,
    ).toBe(true);
  });

  it('accepts anything a free, exam-timed paper sends - the Pass 3 behaviour', () => {
    expect(
      acceptItemWrite({
        mode: DEFAULT_EXAM_MODE,
        position: 1,
        sections: [],
        answeredPositions: [1, 2, 3],
        graceSec: 60,
        nowMs: T0,
      }).ok,
    ).toBe(true);
  });
});

describe('reachablePositions', () => {
  it('marks every position of the paper, reachable or not', () => {
    const reachable = reachablePositions({
      mode: SECTIONAL,
      totalItems: 6,
      from: 1,
      progress: progressOf([]),
      sections: TWO_SECTIONS,
      graceSec: 60,
      nowMs: T0 + minutes(1),
    });
    expect(reachable).toEqual([true, true, true, false, false, false]);
  });

  it('closes answered questions behind the frontier under linear', () => {
    const reachable = reachablePositions({
      mode: LINEAR,
      totalItems: 4,
      from: 3,
      progress: progressOf([[1, true, true], [2, false, true], [3, false, true]]),
      sections: [],
      graceSec: 60,
      nowMs: T0,
    });
    expect(reachable).toEqual([false, true, true, true]);
  });
});
