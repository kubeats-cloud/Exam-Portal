import { describe, expect, it } from 'vitest';
import {
  DEFAULT_EXAM_MODE,
  describeExamMode,
  isSectionNavigated,
  isSectionTimed,
  needsSectionState,
  normaliseNavigationMode,
  normaliseTimingMode,
  resolveExamMode,
  validateExamModeShape,
} from '../policy';

/**
 * Reading a FROZEN settings blob. The governing property is that absence and
 * nonsense both resolve to the Pass 3 behaviour - free navigation on one clock -
 * because that is what every exam published in Passes 2 to 9 actually ran as.
 */
describe('resolveExamMode', () => {
  it('defaults to free navigation on one exam clock', () => {
    expect(resolveExamMode({})).toEqual(DEFAULT_EXAM_MODE);
    expect(resolveExamMode(null)).toEqual(DEFAULT_EXAM_MODE);
    expect(resolveExamMode(undefined)).toEqual(DEFAULT_EXAM_MODE);
    expect(resolveExamMode('free')).toEqual(DEFAULT_EXAM_MODE);
    expect(resolveExamMode(42)).toEqual(DEFAULT_EXAM_MODE);
  });

  it('reads a Pass 2 settings blob verbatim', () => {
    expect(
      resolveExamMode({
        timing: { mode: 'section', totalDurationSec: null, graceSec: 60 },
        navigation: { mode: 'sectional', allowBackward: true, allowSectionReentry: true },
      }),
    ).toEqual({
      navigation: 'sectional',
      allowBackward: true,
      allowSectionReentry: true,
      timing: 'section',
    });
  });

  it('accepts the BUILD-SPEC spellings and stores the Pass 2 ones', () => {
    const mode = resolveExamMode({ timing: { mode: 'per_section' }, navigation: { mode: 'free' } });
    expect(mode.timing).toBe('section');

    expect(resolveExamMode({ timing: { mode: 'global' } }).timing).toBe('exam');
    expect(resolveExamMode({ timing: { mode: 'PER SECTION' } }).timing).toBe('section');
    expect(resolveExamMode({ timing: { mode: 'per-section' } }).timing).toBe('section');
  });

  it('forces allowBackward off under linear, whatever the row says', () => {
    const mode = resolveExamMode({
      navigation: { mode: 'linear', allowBackward: true },
    });
    expect(mode).toMatchObject({ navigation: 'linear', allowBackward: false });
  });

  it('forces section re-entry off outside sectional navigation', () => {
    expect(
      resolveExamMode({ navigation: { mode: 'free', allowSectionReentry: true } })
        .allowSectionReentry,
    ).toBe(false);
    expect(
      resolveExamMode({ navigation: { mode: 'linear', allowSectionReentry: true } })
        .allowSectionReentry,
    ).toBe(false);
    expect(
      resolveExamMode({ navigation: { mode: 'sectional', allowSectionReentry: true } })
        .allowSectionReentry,
    ).toBe(true);
  });

  it('accepts snake_case keys, as a hand-written or imported row may carry', () => {
    expect(
      resolveExamMode({
        navigation: { mode: 'sectional', allow_section_reentry: true, allow_backward: false },
      }),
    ).toEqual({
      navigation: 'sectional',
      allowBackward: false,
      allowSectionReentry: true,
      timing: 'exam',
    });
  });

  it('falls back on an unknown mode rather than throwing', () => {
    expect(resolveExamMode({ navigation: { mode: 'random' }, timing: { mode: 'hourly' } })).toEqual(
      DEFAULT_EXAM_MODE,
    );
  });
});

describe('mode predicates', () => {
  it('reports which exams need per-section state at all', () => {
    expect(needsSectionState(DEFAULT_EXAM_MODE)).toBe(false);
    expect(needsSectionState({ ...DEFAULT_EXAM_MODE, timing: 'section' })).toBe(true);
    expect(needsSectionState({ ...DEFAULT_EXAM_MODE, navigation: 'sectional' })).toBe(true);
    // Linear is a question-level rule: it needs no section rows.
    expect(
      needsSectionState({ ...DEFAULT_EXAM_MODE, navigation: 'linear', allowBackward: false }),
    ).toBe(false);
  });

  it('separates the two section concepts', () => {
    const sectionTimedFree = { ...DEFAULT_EXAM_MODE, timing: 'section' } as const;
    expect(isSectionTimed(sectionTimedFree)).toBe(true);
    expect(isSectionNavigated(sectionTimedFree)).toBe(false);
  });
});

describe('normalisers', () => {
  it('return null for anything they do not recognise', () => {
    expect(normaliseTimingMode('fortnightly')).toBeNull();
    expect(normaliseTimingMode(7)).toBeNull();
    expect(normaliseTimingMode('')).toBeNull();
    expect(normaliseNavigationMode('backwards')).toBeNull();
    expect(normaliseNavigationMode(null)).toBeNull();
  });

  it('are case- and separator-insensitive', () => {
    expect(normaliseNavigationMode('  Forward-Only ')).toBe('linear');
    expect(normaliseNavigationMode('SECTION_LOCKED')).toBe('sectional');
  });
});

describe('describeExamMode', () => {
  it('says nothing for the default mode', () => {
    expect(describeExamMode(DEFAULT_EXAM_MODE, 1)).toEqual([]);
  });

  it('states the linear rule including the skipped-question exception', () => {
    const lines = describeExamMode({ ...DEFAULT_EXAM_MODE, navigation: 'linear', allowBackward: false }, 2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/SKIP/);
  });

  it('states whether a left section can be reopened', () => {
    const noReentry = describeExamMode(
      { navigation: 'sectional', allowBackward: true, allowSectionReentry: false, timing: 'section' },
      3,
    );
    expect(noReentry.join(' ')).toMatch(/locked and cannot be reopened/);
    expect(noReentry.join(' ')).toMatch(/3 sections/);
    expect(noReentry.join(' ')).toMatch(/own time limit/);

    const reentry = describeExamMode(
      { navigation: 'sectional', allowBackward: true, allowSectionReentry: true, timing: 'exam' },
      3,
    );
    expect(reentry.join(' ')).toMatch(/may return to a section/);
  });
});

describe('validateExamModeShape', () => {
  const base = { sectionCount: 3, timedSectionCount: 3 };

  it('accepts a coherent sectional, per-section exam', () => {
    const result = validateExamModeShape({
      ...base,
      mode: { navigation: 'sectional', allowBackward: true, allowSectionReentry: false, timing: 'section' },
    });
    expect(result.ok).toBe(true);
  });

  it('refuses sectional navigation over a single section', () => {
    const result = validateExamModeShape({
      sectionCount: 1,
      timedSectionCount: 1,
      mode: { navigation: 'sectional', allowBackward: true, allowSectionReentry: false, timing: 'exam' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.path).toBe('settings.navigation.mode');
      expect(result.errors[0]?.message).toMatch(/at least two sections/);
    }
  });

  it('refuses per-section timing when a section has no clock', () => {
    const result = validateExamModeShape({
      sectionCount: 3,
      timedSectionCount: 2,
      mode: { navigation: 'free', allowBackward: true, allowSectionReentry: false, timing: 'section' },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('settings.timing.mode');
  });

  it('refuses an unknown mode', () => {
    const result = validateExamModeShape({
      ...base,
      mode: {
        navigation: 'zigzag' as never,
        allowBackward: true,
        allowSectionReentry: false,
        timing: 'exam',
      },
    });
    expect(result.ok).toBe(false);
  });
});
