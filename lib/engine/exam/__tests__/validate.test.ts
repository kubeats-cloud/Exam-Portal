import { describe, expect, it } from 'vitest';
import {
  effectiveMarks,
  validateExamVersion,
  validateScoringPolicy,
  validateSettings,
} from '../validate';
import {
  blueprint,
  drawRule,
  fixedRule,
  mixedBlueprint,
  policy,
  poolOf,
  section,
  settings,
} from './fixtures';

/** Publish-time validation: the last cheap chance to catch a broken exam. */

describe('validateSettings', () => {
  it('accepts a sane default', () => {
    expect(validateSettings(settings()).ok).toBe(true);
  });

  const invalid: Array<[string, Parameters<typeof settings>[0], string]> = [
    [
      'an unknown timing mode',
      { timing: { totalDurationSec: 3600, mode: 'whenever' as never, graceSec: 60 } },
      'settings.timing.mode',
    ],
    [
      'a zero duration',
      { timing: { totalDurationSec: 0, mode: 'exam', graceSec: 60 } },
      'settings.timing.totalDurationSec',
    ],
    [
      'a duration beyond 24 hours',
      { timing: { totalDurationSec: 90_000, mode: 'exam', graceSec: 60 } },
      'settings.timing.totalDurationSec',
    ],
    [
      'a negative grace',
      { timing: { totalDurationSec: 3600, mode: 'exam', graceSec: -1 } },
      'settings.timing.graceSec',
    ],
    [
      'an unknown navigation mode',
      { navigation: { mode: 'random' as never, allowBackward: true, allowSectionReentry: false } },
      'settings.navigation.mode',
    ],
    [
      'linear navigation that allows going back',
      { navigation: { mode: 'linear', allowBackward: true, allowSectionReentry: false } },
      'settings.navigation.allowBackward',
    ],
    [
      'section re-entry outside sectional navigation',
      { navigation: { mode: 'free', allowBackward: true, allowSectionReentry: true } },
      'settings.navigation.allowSectionReentry',
    ],
    [
      'an unknown release policy',
      {
        feedback: {
          releasePolicy: 'soon' as never,
          showScore: true,
          showCorrectAnswers: false,
          showSectionBreakdown: true,
        },
      },
      'settings.feedback.releasePolicy',
    ],
    [
      'answers shown without a score',
      {
        feedback: {
          releasePolicy: 'manual',
          showScore: false,
          showCorrectAnswers: true,
          showSectionBreakdown: false,
        },
      },
      'settings.feedback.showCorrectAnswers',
    ],
    [
      'answers released immediately',
      {
        feedback: {
          releasePolicy: 'immediate',
          showScore: true,
          showCorrectAnswers: true,
          showSectionBreakdown: false,
        },
      },
      'settings.feedback.showCorrectAnswers',
    ],
    ['an unknown integrity tier', { integrityTier: 'T9' as never }, 'settings.integrityTier'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, expectedPath) => {
    const result = validateSettings(settings(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(expectedPath);
  });

  it('allows linear navigation with backward movement off', () => {
    expect(
      validateSettings(
        settings({ navigation: { mode: 'linear', allowBackward: false, allowSectionReentry: false } }),
      ).ok,
    ).toBe(true);
  });

  it('allows sectional navigation with re-entry', () => {
    expect(
      validateSettings(
        settings({ navigation: { mode: 'sectional', allowBackward: true, allowSectionReentry: true } }),
      ).ok,
    ).toBe(true);
  });
});

describe('validateScoringPolicy', () => {
  it('accepts the default', () => {
    expect(validateScoringPolicy(policy(), 'p').ok).toBe(true);
  });

  it.each(['none', 'partial', 'partial_with_penalty'] as const)('accepts %s partial credit', (mode) => {
    expect(validateScoringPolicy(policy({ partialCredit: mode }), 'p').ok).toBe(true);
  });

  it('rejects an unknown partial-credit mode', () => {
    const result = validateScoringPolicy(policy({ partialCredit: 'generous' as never }), 'p');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('p.partialCredit');
  });

  it('rejects a negative negative-marks override', () => {
    const result = validateScoringPolicy(
      policy({ negativeMarking: { enabled: true, override: -1 } }),
      'p',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('p.negativeMarking.override');
  });

  it('rejects an override set while negative marking is disabled', () => {
    const result = validateScoringPolicy(
      policy({ negativeMarking: { enabled: false, override: 1 } }),
      'p',
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.code).toBe('inconsistent');
  });

  it('accepts a zero override (negative marking explicitly switched off)', () => {
    expect(
      validateScoringPolicy(policy({ negativeMarking: { enabled: true, override: 0 } }), 'p').ok,
    ).toBe(true);
  });

  it('rejects a non-positive marks override', () => {
    expect(validateScoringPolicy(policy({ marksOverride: 0 }), 'p').ok).toBe(false);
    expect(validateScoringPolicy(policy({ marksOverride: -2 }), 'p').ok).toBe(false);
  });
});

describe('effectiveMarks', () => {
  it.each([
    ['no overrides', 4, null, null, 4],
    ['rule override wins', 4, 2, 6, 2],
    ['section override applies when the rule has none', 4, null, 6, 6],
    ['a zero rule override is respected over the default', 4, 0, 6, 0],
  ])('%s', (_label, base, rule, sectionOverride, expected) => {
    expect(effectiveMarks(base, rule, sectionOverride)).toBe(expected);
  });
});

describe('validateExamVersion', () => {
  it('accepts a fixed-only exam', () => {
    const result = validateExamVersion(blueprint());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.totalItems).toBe(2);
      expect(result.value.totalMarks).toBe(8);
      expect(result.value.sections).toHaveLength(1);
    }
  });

  it('accepts a mixed fixed + pool-draw exam and reports the totals', () => {
    const result = validateExamVersion(mixedBlueprint());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.totalItems).toBe(8); // 3 fixed + 5 drawn
    expect(result.value.totalMarks).toBe(32); // 8 × 4
    expect(result.value.sections.map((s) => s.title)).toEqual(['Part A — Core', 'Part B — Drawn']);
    expect(result.value.sections[1]).toMatchObject({ drawCount: 5, poolSize: 20, fixedCount: 0 });
  });

  it('rejects an exam with no sections', () => {
    const result = validateExamVersion(blueprint({ sections: [] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('sections');
  });

  it('rejects a section with no rules', () => {
    const result = validateExamVersion(blueprint({ sections: [section({ rules: [] })] }));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('has no questions');
    }
  });

  it('rejects a section with no title', () => {
    const result = validateExamVersion(blueprint({ sections: [section({ title: '  ' })] }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain('sections.0.title');
  });

  /** The named publish check. */
  it('rejects a draw larger than its pool', () => {
    const result = validateExamVersion(
      blueprint({ sections: [section({ rules: [drawRule('d1', 10, 6)] })] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('draws 10 questions');
      expect(result.errors[0]?.message).toContain('only 6');
    }
  });

  it('accepts a draw exactly the size of its pool', () => {
    expect(
      validateExamVersion(blueprint({ sections: [section({ rules: [drawRule('d1', 6, 6)] })] })).ok,
    ).toBe(true);
  });

  it('rejects a non-positive draw count', () => {
    expect(
      validateExamVersion(blueprint({ sections: [section({ rules: [drawRule('d1', 0, 6)] })] })).ok,
    ).toBe(false);
  });

  it('rejects a pool containing the same question twice', () => {
    const pool = poolOf(4);
    const duplicated = [...pool, pool[0]!];
    const result = validateExamVersion(
      blueprint({ sections: [section({ rules: [drawRule('d1', 2, 0, { pool: duplicated })] })] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.code === 'duplicate')).toBe(true);
  });

  it('rejects a pool whose questions are worth different marks', () => {
    const pool = [...poolOf(3), { ...poolOf(1)[0]!, key: 'odd', questionVersionId: 'odd', defaultMarks: 2 }];
    const result = validateExamVersion(
      blueprint({ sections: [section({ rules: [drawRule('d1', 2, 0, { pool })] })] }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('worth different marks');
    }
  });

  it('accepts a mixed-marks pool when a marks override levels it', () => {
    const pool = [...poolOf(3), { ...poolOf(1)[0]!, key: 'odd', questionVersionId: 'odd', defaultMarks: 2 }];
    const result = validateExamVersion(
      blueprint({
        sections: [section({ rules: [drawRule('d1', 2, 0, { pool, marksOverride: 5 })] })],
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.totalMarks).toBe(10);
  });

  it('rejects duplicate section order', () => {
    const result = validateExamVersion(
      blueprint({
        sections: [section({ id: 'a', ord: 1 }), section({ id: 'b', ord: 1, title: 'B' })],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.code === 'duplicate')).toBe(true);
  });

  it('rejects a gap in section order', () => {
    const result = validateExamVersion(
      blueprint({
        sections: [section({ id: 'a', ord: 1 }), section({ id: 'b', ord: 3, title: 'B' })],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.message.includes('no gaps'))).toBe(true);
  });

  it('rejects the same fixed question used twice', () => {
    const result = validateExamVersion(
      blueprint({
        sections: [
          section({ id: 'a', ord: 1, rules: [fixedRule('r1', 'qv-dup')] }),
          section({ id: 'b', ord: 2, title: 'B', rules: [fixedRule('r2', 'qv-dup')] }),
        ],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.message.includes('used twice'))).toBe(true);
  });

  it('rejects a fixed question that also sits in a draw pool', () => {
    const pool = poolOf(5);
    const result = validateExamVersion(
      blueprint({
        sections: [
          section({ id: 'a', ord: 1, rules: [fixedRule('r1', pool[2]!.questionVersionId)] }),
          section({ id: 'b', ord: 2, title: 'B', rules: [drawRule('d1', 2, 0, { pool })] }),
        ],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.message.includes('could receive it twice'))).toBe(true);
    }
  });

  it('requires per-section durations when section timing is on', () => {
    const result = validateExamVersion(
      blueprint({
        settings: settings({ timing: { totalDurationSec: null, mode: 'section', graceSec: 60 } }),
        sections: [section({ durationSec: null })],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain('sections.0.durationSec');
    }
  });

  it('accepts section timing when every section has a duration', () => {
    expect(
      validateExamVersion(
        blueprint({
          settings: settings({ timing: { totalDurationSec: null, mode: 'section', graceSec: 60 } }),
          sections: [section({ durationSec: 1800 })],
        }),
      ).ok,
    ).toBe(true);
  });

  it('requires a total duration when exam timing is on', () => {
    const result = validateExamVersion(
      blueprint({
        settings: settings({ timing: { totalDurationSec: null, mode: 'exam', graceSec: 60 } }),
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain('settings.timing.totalDurationSec');
    }
  });

  it('warns when section durations exceed the exam duration', () => {
    const result = validateExamVersion(
      blueprint({
        settings: settings({ timing: { totalDurationSec: 600, mode: 'exam', graceSec: 60 } }),
        sections: [section({ durationSec: 900 })],
      }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.warnings.some((w) => w.includes('more than'))).toBe(true);
    }
  });

  it('warns when a pool is barely larger than the draw', () => {
    const result = validateExamVersion(
      blueprint({ sections: [section({ rules: [drawRule('d1', 5, 6)] })] }),
    );
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.warnings.some((w) => w.includes('very similar papers'))).toBe(true);
    }
  });

  it('does not warn when the pool is comfortably large', () => {
    const result = validateExamVersion(mixedBlueprint());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.warnings.filter((w) => w.includes('very similar'))).toHaveLength(0);
    }
  });

  it('reports every problem at once rather than the first', () => {
    const result = validateExamVersion(
      blueprint({
        sections: [
          section({ title: '', rules: [drawRule('d1', 99, 3)] }),
          section({ id: 'b', ord: 5, title: 'B', rules: [] }),
        ],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThanOrEqual(3);
  });

  it('rejects an unknown rule kind', () => {
    const result = validateExamVersion(
      blueprint({
        sections: [section({ rules: [{ id: 'x', kind: 'magic' } as never] })],
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.code === 'not_allowed')).toBe(true);
  });
});
