import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DOUBLE_MARKING,
  reconcileMarks,
  resolveDoubleMarking,
  rubricMaxPoints,
  scoreFromRubric,
  validateDirectMark,
  validateRubric,
  type DoubleMarkingPolicy,
  type RecordedMark,
} from '../rubric';
import type { CriterionAward, Rubric } from '../../types';

/**
 * Rubrics and human marks — the specification, as a table.
 *
 * Everything a marker's decision turns into a number is here, and none of it
 * touches a database: a disputed mark has to be recomputable from the record
 * years later and come out the same.
 */

const RUBRIC: Rubric = {
  criteria: [
    { id: 'structure', label: 'Structure', maxPoints: 4 },
    { id: 'evidence', label: 'Evidence', maxPoints: 4, guidance: 'Two sources minimum' },
    { id: 'expression', label: 'Expression', maxPoints: 2 },
  ],
};

const award = (...pairs: Array<[string, number]>): CriterionAward[] =>
  pairs.map(([criterionId, points]) => ({ criterionId, points }));

describe('validateRubric', () => {
  it('accepts a well-formed rubric', () => {
    const result = validateRubric(RUBRIC);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.criteria).toHaveLength(3);
  });

  it('keeps guidance when it is given and drops a blank one', () => {
    const result = validateRubric({
      criteria: [
        { id: 'a', label: 'A', maxPoints: 1, guidance: 'look for this' },
        { id: 'b', label: 'B', maxPoints: 1, guidance: '   ' },
      ],
    });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.criteria[0]?.guidance).toBe('look for this');
    expect(result.value.criteria[1]?.guidance).toBeUndefined();
  });

  const invalid: Array<[string, unknown, string]> = [
    ['a non-object', 'rubric', 'rubric'],
    ['an array', [], 'rubric'],
    ['no criteria array', { criteria: 'none' }, 'rubric.criteria'],
    ['an empty rubric', { criteria: [] }, 'rubric.criteria'],
    [
      'a criterion with no id',
      { criteria: [{ label: 'A', maxPoints: 1 }] },
      'rubric.criteria.0.id',
    ],
    [
      'a duplicated id',
      {
        criteria: [
          { id: 'a', label: 'A', maxPoints: 1 },
          { id: 'a', label: 'B', maxPoints: 1 },
        ],
      },
      'rubric.criteria.1.id',
    ],
    ['a blank label', { criteria: [{ id: 'a', label: ' ', maxPoints: 1 }] }, 'rubric.criteria.0.label'],
    [
      'zero points',
      { criteria: [{ id: 'a', label: 'A', maxPoints: 0 }] },
      'rubric.criteria.0.maxPoints',
    ],
    [
      'negative points',
      { criteria: [{ id: 'a', label: 'A', maxPoints: -2 }] },
      'rubric.criteria.0.maxPoints',
    ],
  ];

  it.each(invalid)('rejects %s', (_label, input, path) => {
    const result = validateRubric(input);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(path);
  });

  it('sums its points', () => {
    expect(rubricMaxPoints(RUBRIC)).toBe(10);
  });
});

/**
 * The rubric's points are SCALED to the item's marks rather than required to
 * equal them. An examiner describing the shape of a good answer should not have
 * to rewrite the rubric when the paper's weighting changes.
 */
describe('scoreFromRubric', () => {
  const cases: Array<[string, CriterionAward[], number, number]> = [
    ['full marks', award(['structure', 4], ['evidence', 4], ['expression', 2]), 10, 10],
    ['nothing', award(['structure', 0], ['evidence', 0], ['expression', 0]), 10, 0],
    ['half', award(['structure', 2], ['evidence', 2], ['expression', 1]), 10, 5],
    // 10 rubric points scaled to a 20-mark item: 7 points → 14 marks.
    ['scaled up', award(['structure', 3], ['evidence', 3], ['expression', 1]), 20, 14],
    // …and to a 5-mark item: 7 points → 3.5 marks.
    ['scaled down', award(['structure', 3], ['evidence', 3], ['expression', 1]), 5, 3.5],
    // 1/10 of 3 = 0.3
    ['a fraction, rounded to three decimals', award(['structure', 1], ['evidence', 0], ['expression', 0]), 3, 0.3],
  ];

  it.each(cases)('%s', (_label, awards, maxMarks, expected) => {
    const result = scoreFromRubric(RUBRIC, awards, maxMarks);
    if (!result.ok) throw new Error(result.errors.map((e) => e.message).join('; '));
    expect(result.value.score).toBe(expected);
  });

  it('rounds a recurring fraction to three decimals', () => {
    // 10 marks × 1/3 of a 3-point rubric
    const thirds: Rubric = { criteria: [{ id: 'a', label: 'A', maxPoints: 3 }] };
    const result = scoreFromRubric(thirds, award(['a', 1]), 10);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.score).toBe(3.333);
  });

  it('keeps the breakdown with the mark', () => {
    const awards = award(['structure', 3], ['evidence', 2], ['expression', 2]);
    const result = scoreFromRubric(RUBRIC, awards, 10);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.criteria).toEqual(awards);
  });

  /**
   * A MISSING criterion is not zero.
   *
   * A marker who has not looked at one row of the rubric has not finished
   * marking, and recording that as "nothing earned" would make an incomplete
   * mark indistinguishable from a harsh one.
   */
  it('refuses an incomplete mark and names what is missing', () => {
    const result = scoreFromRubric(RUBRIC, award(['structure', 4]), 10);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    const messages = result.errors.map((e) => e.message).join(' ');
    expect(messages).toContain('Evidence');
    expect(messages).toContain('Expression');
  });

  const refused: Array<[string, CriterionAward[], string]> = [
    ['an award above the criterion', award(['structure', 5], ['evidence', 4], ['expression', 2]), 'awards.0.points'],
    ['a negative award', award(['structure', -1], ['evidence', 4], ['expression', 2]), 'awards.0.points'],
    ['an unknown criterion', award(['nope', 1], ['structure', 4], ['evidence', 4], ['expression', 2]), 'awards.0.criterionId'],
    [
      'a duplicated criterion',
      award(['structure', 4], ['structure', 0], ['evidence', 4], ['expression', 2]),
      'awards.1.criterionId',
    ],
  ];

  it.each(refused)('refuses %s', (_label, awards, path) => {
    const result = scoreFromRubric(RUBRIC, awards, 10);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(path);
  });

  it('refuses an item worth nothing', () => {
    expect(scoreFromRubric(RUBRIC, award(['structure', 4], ['evidence', 4], ['expression', 2]), 0).ok).toBe(
      false,
    );
  });
});

describe('validateDirectMark', () => {
  it.each([
    [0, 10, true],
    [10, 10, true],
    [4.5, 10, true],
    [-1, 10, false],
    [10.5, 10, false],
  ])('%p out of %p → %p', (score, maxMarks, valid) => {
    expect(validateDirectMark(score, maxMarks).ok).toBe(valid);
  });

  it.each([['a string', '5'], ['null', null], ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY]])(
    'refuses %s',
    (_label, value) => {
      expect(validateDirectMark(value, 10).ok).toBe(false);
    },
  );

  it('rounds to the stored precision', () => {
    const result = validateDirectMark(3.33333, 10);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.score).toBe(3.333);
  });
});

/* ---------------------------------------------------------------------------
 * Double marking
 * ------------------------------------------------------------------------- */

describe('resolveDoubleMarking', () => {
  it('is OFF by default, and for an absent settings block', () => {
    expect(resolveDoubleMarking(undefined)).toEqual(DEFAULT_DOUBLE_MARKING);
    expect(resolveDoubleMarking({})).toEqual(DEFAULT_DOUBLE_MARKING);
    expect(resolveDoubleMarking({ enabled: false, requiredMarks: 3 })).toEqual(
      DEFAULT_DOUBLE_MARKING,
    );
  });

  it('floors requiredMarks at two when it is on', () => {
    expect(resolveDoubleMarking({ enabled: true }).requiredMarks).toBe(2);
    expect(resolveDoubleMarking({ enabled: true, requiredMarks: 1 }).requiredMarks).toBe(2);
    expect(resolveDoubleMarking({ enabled: true, requiredMarks: 3 }).requiredMarks).toBe(3);
  });

  it('falls back to a safe resolution for an unknown one', () => {
    expect(resolveDoubleMarking({ enabled: true, resolution: 'coin_toss' }).resolution).toBe(
      'average',
    );
  });

  it('refuses a negative tolerance', () => {
    expect(resolveDoubleMarking({ enabled: true, toleranceMarks: -3 }).toleranceMarks).toBe(0);
  });
});

describe('reconcileMarks', () => {
  const single: DoubleMarkingPolicy = DEFAULT_DOUBLE_MARKING;
  const double = (
    overrides: Partial<DoubleMarkingPolicy> = {},
  ): DoubleMarkingPolicy => ({
    enabled: true,
    requiredMarks: 2,
    toleranceMarks: 2,
    resolution: 'average',
    ...overrides,
  });

  const mark = (graderId: string, score: number, isReconciliation = false): RecordedMark => ({
    graderId,
    score,
    isReconciliation,
  });

  describe('single marking — the degenerate case, treated as such', () => {
    it('one mark resolves the item', () => {
      const outcome = reconcileMarks({ marks: [mark('a', 7)], policy: single, maxMarks: 10 });
      expect(outcome).toEqual({
        state: 'agreed',
        score: 7,
        marks: 1,
        outstanding: 0,
        spread: 0,
      });
    });

    it('no marks is awaiting, not agreed at zero', () => {
      const outcome = reconcileMarks({ marks: [], policy: single, maxMarks: 10 });
      expect(outcome.state).toBe('awaiting_marks');
      expect(outcome.score).toBeNull();
      expect(outcome.outstanding).toBe(1);
    });
  });

  describe('double marking', () => {
    it('one mark waits for the second', () => {
      const outcome = reconcileMarks({ marks: [mark('a', 7)], policy: double(), maxMarks: 10 });
      expect(outcome.state).toBe('awaiting_marks');
      expect(outcome.score).toBeNull();
      expect(outcome.outstanding).toBe(1);
    });

    it('two marks within tolerance agree, at their mean', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 7), mark('b', 8)],
        policy: double({ toleranceMarks: 2 }),
        maxMarks: 10,
      });
      expect(outcome).toEqual({ state: 'agreed', score: 7.5, marks: 2, outstanding: 0, spread: 1 });
    });

    it('a spread exactly at the tolerance still agrees', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 6), mark('b', 8)],
        policy: double({ toleranceMarks: 2 }),
        maxMarks: 10,
      });
      expect(outcome.state).toBe('agreed');
      expect(outcome.spread).toBe(2);
    });

    it('a spread past the tolerance disputes, under third_marker', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 3), mark('b', 9)],
        policy: double({ toleranceMarks: 2, resolution: 'third_marker' }),
        maxMarks: 10,
      });
      expect(outcome).toEqual({
        state: 'disagreement',
        score: null,
        marks: 2,
        outstanding: 0,
        spread: 6,
      });
    });

    it('resolves a disagreement arithmetically when asked to average', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 3), mark('b', 9)],
        policy: double({ toleranceMarks: 2, resolution: 'average' }),
        maxMarks: 10,
      });
      expect(outcome.state).toBe('agreed');
      expect(outcome.score).toBe(6);
    });

    it('resolves to the candidate’s advantage when asked for the highest', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 3), mark('b', 9)],
        policy: double({ toleranceMarks: 2, resolution: 'highest' }),
        maxMarks: 10,
      });
      expect(outcome.state).toBe('agreed');
      expect(outcome.score).toBe(9);
    });

    it('needs three marks when the policy asks for three', () => {
      const two = reconcileMarks({
        marks: [mark('a', 7), mark('b', 8)],
        policy: double({ requiredMarks: 3 }),
        maxMarks: 10,
      });
      expect(two.state).toBe('awaiting_marks');
      expect(two.outstanding).toBe(1);

      const three = reconcileMarks({
        marks: [mark('a', 7), mark('b', 8), mark('c', 7)],
        policy: double({ requiredMarks: 3 }),
        maxMarks: 10,
      });
      expect(three.state).toBe('agreed');
      // (7 + 8 + 7) / 3
      expect(three.score).toBe(7.333);
    });

    /**
     * Two marks from one grader are ONE opinion, however many times they are
     * recorded. A marker revising their own mark must not satisfy the
     * requirement for a second, independent one.
     */
    it('counts distinct markers, not recorded marks', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 7), mark('a', 9)],
        policy: double(),
        maxMarks: 10,
      });
      expect(outcome.state).toBe('awaiting_marks');
      expect(outcome.marks).toBe(1);
      expect(outcome.outstanding).toBe(1);
    });
  });

  describe('reconciliation', () => {
    it('a reconciliation mark wins outright', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 3), mark('b', 9), mark('senior', 5, true)],
        policy: double({ toleranceMarks: 1, resolution: 'third_marker' }),
        maxMarks: 10,
      });
      expect(outcome.state).toBe('reconciled');
      expect(outcome.score).toBe(5);
      // Not averaged back together with the marks it was resolving.
      expect(outcome.score).not.toBe(5.666);
    });

    it('wins even where the policy would have averaged', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 2), mark('b', 10), mark('senior', 4, true)],
        policy: double({ toleranceMarks: 1, resolution: 'average' }),
        maxMarks: 10,
      });
      expect(outcome.score).toBe(4);
    });

    it('still reports the spread it settled', () => {
      const outcome = reconcileMarks({
        marks: [mark('a', 2), mark('b', 10), mark('senior', 4, true)],
        policy: double({ toleranceMarks: 1, resolution: 'third_marker' }),
        maxMarks: 10,
      });
      expect(outcome.spread).toBe(8);
    });
  });

  it('does not mutate its inputs', () => {
    const marks = [mark('a', 7), mark('b', 8)];
    const policy = double();
    reconcileMarks({ marks, policy, maxMarks: 10 });
    expect(marks).toHaveLength(2);
    expect(marks[0]).toEqual({ graderId: 'a', score: 7, isReconciliation: false });
    expect(policy.requiredMarks).toBe(2);
  });
});
