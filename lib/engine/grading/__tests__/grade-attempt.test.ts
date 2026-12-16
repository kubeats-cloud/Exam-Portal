import { describe, expect, it } from 'vitest';
import { effectiveNegativeMarks, gradeAttempt, gradeItem } from '../grade-attempt';
import type { GradableItem } from '../types';
import { ENGINE_VERSION } from '../../version';
import type { SectionScoringPolicy } from '../../exam/types';

/**
 * Grading is the single most consequential calculation in the system: it decides
 * a mark on a transcript. These are tables of cases, not samples.
 */

const OPTIONS = [
  { id: 'a', text: 'Mercury' },
  { id: 'b', text: 'Venus' },
  { id: 'c', text: 'Mars' },
  { id: 'd', text: 'Jupiter' },
];

function single(overrides: Partial<GradableItem> = {}): GradableItem {
  return {
    attemptItemId: 'ai-1',
    position: 1,
    sectionId: 's-1',
    questionVersionId: 'qv-1',
    type: 'mcq_single',
    payload: { options: OPTIONS },
    answerKey: { correctOptionId: 'a' },
    maxMarks: 4,
    negativeMarks: 1,
    partialCredit: 'none',
    response: null,
    ...overrides,
  };
}

function multi(overrides: Partial<GradableItem> = {}): GradableItem {
  return {
    ...single(),
    attemptItemId: 'ai-m',
    type: 'mcq_multi',
    answerKey: { correctOptionIds: ['a', 'c'] },
    partialCredit: 'partial',
    ...overrides,
  };
}

function numeric(overrides: Partial<GradableItem> = {}): GradableItem {
  return {
    ...single(),
    attemptItemId: 'ai-n',
    type: 'numeric',
    payload: { tolerance: { mode: 'absolute', value: 0.5 } },
    answerKey: { expected: 9.8 },
    ...overrides,
  };
}

describe('effectiveNegativeMarks', () => {
  const policy = (
    enabled: boolean,
    override: number | null = null,
  ): Pick<SectionScoringPolicy, 'negativeMarking'> => ({
    negativeMarking: { enabled, override },
  });

  it('uses the question’s own value when the section only enables negative marking', () => {
    expect(effectiveNegativeMarks(1.5, policy(true))).toBe(1.5);
  });

  it('is zero when the section switches negative marking off', () => {
    expect(effectiveNegativeMarks(1.5, policy(false))).toBe(0);
  });

  it('a section override beats the question’s value', () => {
    expect(effectiveNegativeMarks(1.5, policy(true, 0.25))).toBe(0.25);
  });

  it('an override of 0 is honoured, not treated as absent', () => {
    expect(effectiveNegativeMarks(1.5, policy(true, 0))).toBe(0);
  });

  it('an absent policy means "use the question’s value", not "switch it off"', () => {
    expect(effectiveNegativeMarks(2, null)).toBe(2);
    expect(effectiveNegativeMarks(2, undefined)).toBe(2);
    expect(effectiveNegativeMarks(2, {} as never)).toBe(2);
  });

  it('normalises a negatively-signed magnitude', () => {
    expect(effectiveNegativeMarks(-1, policy(true))).toBe(1);
    expect(effectiveNegativeMarks(1, policy(true, -2))).toBe(2);
  });
});

describe('gradeItem · mcq_single', () => {
  const cases: Array<[string, unknown, number, { answered: boolean; correct: boolean }]> = [
    ['correct answer earns full marks', { selectedOptionId: 'a' }, 4, { answered: true, correct: true }],
    ['wrong answer is penalised', { selectedOptionId: 'b' }, -1, { answered: true, correct: false }],
    ['null is unanswered and never penalised', null, 0, { answered: false, correct: false }],
    [
      'an explicit null selection is unanswered',
      { selectedOptionId: null },
      0,
      { answered: false, correct: false },
    ],
  ];

  it.each(cases)('%s', (_label, response, score, flags) => {
    const result = gradeItem(single({ response }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.score).toBe(score);
    expect(result.value.answered).toBe(flags.answered);
    expect(result.value.correct).toBe(flags.correct);
    expect(result.value.maxMarks).toBe(4);
  });

  it('stamps the engine version into the rubric', () => {
    const result = gradeItem(single({ response: { selectedOptionId: 'a' } }));
    expect(result.ok && result.value.rubric.engineVersion).toBe(ENGINE_VERSION);
    expect(result.ok && result.value.rubric.type).toBe('mcq_single');
  });

  it('scores 0 and records why when the stored response is uninterpretable', () => {
    const result = gradeItem(single({ response: { selectedOptionId: 42 } as never }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.score).toBe(0);
    expect(result.value.answered).toBe(false);
    expect(result.value.rubric.invalid?.length).toBeGreaterThan(0);
  });

  it('refuses an item worth no marks rather than grading it as zero', () => {
    const result = gradeItem(single({ maxMarks: 0 }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe('out_of_range');
  });

  it('refuses an unknown question type', () => {
    const result = gradeItem(single({ type: 'not_a_type' as never }));
    expect(result.ok).toBe(false);
  });

  it('applies the section’s zero negative marking', () => {
    const result = gradeItem(single({ response: { selectedOptionId: 'b' }, negativeMarks: 0 }));
    expect(result.ok && result.value.score).toBe(0);
  });
});

describe('gradeItem · mcq_multi partial credit', () => {
  it('awards proportional credit for a correct subset', () => {
    const result = gradeItem(multi({ response: { selectedOptionIds: ['a'] } }));
    expect(result.ok && result.value.score).toBe(2);
    // Partial credit is answered-but-not-correct: it must not count as correct.
    expect(result.ok && result.value.correct).toBe(false);
  });

  it('awards full marks for the exact set', () => {
    const result = gradeItem(multi({ response: { selectedOptionIds: ['c', 'a'] } }));
    expect(result.ok && result.value.score).toBe(4);
    expect(result.ok && result.value.correct).toBe(true);
  });

  it('forfeits credit when a wrong option is picked', () => {
    const result = gradeItem(multi({ response: { selectedOptionIds: ['a', 'b'] } }));
    expect(result.ok && result.value.score).toBe(0);
  });

  it('penalises a wrong pick under partial_with_penalty', () => {
    const result = gradeItem(
      multi({ partialCredit: 'partial_with_penalty', response: { selectedOptionIds: ['a', 'b'] } }),
    );
    expect(result.ok && result.value.score).toBe(-1);
  });

  it('treats an empty selection as unanswered', () => {
    const result = gradeItem(multi({ response: { selectedOptionIds: [] } }));
    expect(result.ok && result.value.score).toBe(0);
    expect(result.ok && result.value.answered).toBe(false);
  });
});

describe('gradeItem · numeric', () => {
  it('accepts a value inside the tolerance band', () => {
    const result = gradeItem(numeric({ response: { value: 9.81 } }));
    expect(result.ok && result.value.score).toBe(4);
  });

  it('penalises a value outside the band', () => {
    const result = gradeItem(numeric({ response: { value: 12 } }));
    expect(result.ok && result.value.score).toBe(-1);
  });

  it('grades a numeric answer sent as a string', () => {
    const result = gradeItem(numeric({ response: { value: '9.8' } }));
    expect(result.ok && result.value.score).toBe(4);
  });
});

describe('gradeAttempt', () => {
  const sections = [
    { sectionId: 's-1', ord: 1, title: 'Part A' },
    { sectionId: 's-2', ord: 2, title: 'Part B' },
  ];

  const paper: GradableItem[] = [
    single({ attemptItemId: 'i1', position: 1, response: { selectedOptionId: 'a' } }),
    single({ attemptItemId: 'i2', position: 2, response: { selectedOptionId: 'b' } }),
    single({ attemptItemId: 'i3', position: 3, response: null }),
    single({
      attemptItemId: 'i4',
      position: 4,
      sectionId: 's-2',
      response: { selectedOptionId: 'a' },
    }),
  ];

  it('totals the paper and breaks it down by section', () => {
    const result = gradeAttempt({ items: paper, sections });
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // 4 − 1 + 0 + 4
    expect(result.value.total).toBe(7);
    expect(result.value.maxTotal).toBe(16);
    expect(result.value.itemCount).toBe(4);
    expect(result.value.answered).toBe(3);
    expect(result.value.correct).toBe(2);
    expect(result.value.incorrect).toBe(1);
    expect(result.value.unanswered).toBe(1);

    expect(result.value.sections).toHaveLength(2);
    const [a, b] = result.value.sections;
    expect(a).toMatchObject({ sectionId: 's-1', title: 'Part A', score: 3, maxMarks: 12, items: 3 });
    expect(b).toMatchObject({ sectionId: 's-2', title: 'Part B', score: 4, maxMarks: 4, items: 1 });
  });

  it('returns items in paper order regardless of input order', () => {
    const result = gradeAttempt({ items: [...paper].reverse(), sections });
    expect(result.ok && result.value.items.map((item) => item.position)).toEqual([1, 2, 3, 4]);
  });

  it('orders the breakdown by section ord, not by first appearance', () => {
    const result = gradeAttempt({
      items: paper,
      sections: [
        { sectionId: 's-1', ord: 9, title: 'Part A' },
        { sectionId: 's-2', ord: 1, title: 'Part B' },
      ],
    });
    expect(result.ok && result.value.sections.map((s) => s.sectionId)).toEqual(['s-2', 's-1']);
  });

  it('keeps an item whose section is unknown, in an Unassigned bucket', () => {
    const result = gradeAttempt({
      items: [single({ attemptItemId: 'orphan', position: 1, sectionId: null, response: { selectedOptionId: 'a' } })],
      sections,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.total).toBe(4);
    expect(result.value.sections[0]).toMatchObject({ sectionId: null, title: 'Unassigned' });
  });

  it('can produce a negative total under negative marking', () => {
    const result = gradeAttempt({
      items: [
        single({ attemptItemId: 'i1', position: 1, negativeMarks: 2, response: { selectedOptionId: 'b' } }),
        single({ attemptItemId: 'i2', position: 2, negativeMarks: 2, response: { selectedOptionId: 'c' } }),
      ],
      sections,
    });
    // A floor at zero would be a presentation decision, not a scoring one.
    expect(result.ok && result.value.total).toBe(-4);
  });

  it('grades an empty paper to zero rather than failing', () => {
    const result = gradeAttempt({ items: [], sections });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.total).toBe(0);
    expect(result.value.maxTotal).toBe(0);
    expect(result.value.sections).toEqual([]);
  });

  it('rejects the same attempt item twice', () => {
    const result = gradeAttempt({ items: [paper[0]!, paper[0]!], sections });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors[0]?.code).toBe('duplicate');
  });

  it('is deterministic across repeated runs', () => {
    const first = gradeAttempt({ items: paper, sections });
    const second = gradeAttempt({ items: paper, sections });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
  });

  it('sums the marks it actually stored, not an unrounded ideal', () => {
    /**
     * 4 × 1/3 is 1.333 once stored (numeric(8,3)), so three of them total 3.999
     * — not 4. The total must agree with the per-item marks a candidate can see,
     * because those are the numbers on the breakdown they will add up
     * themselves. Rounding the total independently would make the report
     * contradict itself by a thousandth.
     */
    const thirds = [1, 2, 3].map((position) =>
      multi({
        attemptItemId: `t${position}`,
        position,
        answerKey: { correctOptionIds: ['a', 'b', 'c'] },
        response: { selectedOptionIds: ['a'] },
      }),
    );
    const result = gradeAttempt({ items: thirds, sections });
    expect(result.ok && result.value.items.every((item) => item.score === 1.333)).toBe(true);
    expect(result.ok && result.value.total).toBe(3.999);
    expect(result.ok && result.value.sections[0]?.score).toBe(3.999);
  });
});

/* ---------------------------------------------------------------------------
 * Pass 8 — manually marked items
 * ------------------------------------------------------------------------- */

/** An essay item, with or without a human mark attached. */
function essayItem(overrides: Partial<GradableItem> = {}): GradableItem {
  return {
    attemptItemId: 'ai-essay',
    position: 1,
    sectionId: null,
    questionVersionId: 'qv-essay',
    type: 'essay',
    payload: { wordLimit: 500 },
    answerKey: {},
    maxMarks: 10,
    negativeMarks: 0,
    partialCredit: 'none',
    response: { text: 'Demand-pull inflation arises when…' },
    ...overrides,
  };
}

describe('gradeItem · manually marked items', () => {
  it('is PENDING while no human has marked it, and scores a placeholder zero', () => {
    const result = gradeItem(essayItem());
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.pending).toBe(true);
    expect(result.value.manual).toBe(true);
    expect(result.value.score).toBe(0);
    expect(result.value.correct).toBe(false);
    // Answered is about the CANDIDATE, not the marker: they wrote something.
    expect(result.value.answered).toBe(true);
    expect(result.value.rubric.pending).toBe(true);
  });

  it('reaches a human even when the stored response is unreadable', () => {
    /**
     * The distinction Pass 8 exists to draw. An AUTO item with a malformed
     * response scores 0 and records why; a MANUAL one still goes to a marker,
     * because a person can tell an empty box from our bug and a silent zero
     * cannot.
     */
    const result = gradeItem(essayItem({ response: { text: 42 } as never }));
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.pending).toBe(true);
    expect(result.value.answered).toBe(false);
    expect(result.value.rubric.invalid?.length).toBeGreaterThan(0);
  });

  it('is unanswered but still pending when the candidate wrote nothing', () => {
    const result = gradeItem(essayItem({ response: null }));
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.pending).toBe(true);
    expect(result.value.answered).toBe(false);
    expect(result.value.score).toBe(0);
  });

  it('uses the human mark once one exists', () => {
    const result = gradeItem(essayItem({ manualScore: 7.5 }));
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.pending).toBe(false);
    expect(result.value.manual).toBe(true);
    expect(result.value.score).toBe(7.5);
    expect(result.value.correct).toBe(false);
    expect(result.value.rubric.manual).toBe(true);
    expect(result.value.rubric.pending).toBeUndefined();
  });

  it('counts full marks as correct', () => {
    const result = gradeItem(essayItem({ manualScore: 10 }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.correct).toBe(true);
  });

  it('carries the marker’s breakdown and comment into the trace', () => {
    const result = gradeItem(
      essayItem({
        manualScore: 6,
        manualCriteria: [{ criterionId: 'structure', points: 3 }],
        manualFeedback: 'Clear, but thin on evidence.',
      }),
    );
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.rubric.criteria).toEqual([{ criterionId: 'structure', points: 3 }]);
    expect(result.value.rubric.feedback).toBe('Clear, but thin on evidence.');
  });

  /**
   * A human's mark is CLAMPED rather than trusted.
   *
   * It is validated when the grader submits it and again by the RPC, but this is
   * the function a transcript's total is printed from, and a mark outside the
   * item's range reaching it would silently inflate a cohort's results.
   */
  it.each([
    ['above the item', 99, 10],
    ['below zero', -4, 0],
  ])('clamps a mark %s', (_label, given, expected) => {
    const result = gradeItem(essayItem({ manualScore: given }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.score).toBe(expected);
  });

  it('ignores a non-finite mark and stays pending', () => {
    const result = gradeItem(essayItem({ manualScore: Number.NaN }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.pending).toBe(true);
  });

  it('never applies negative marking to a human-marked item', () => {
    const result = gradeItem(essayItem({ manualScore: 0, negativeMarks: 5 }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.score).toBe(0);
    expect(result.value.rubric.negativeMarks).toBe(0);
  });
});

describe('gradeAttempt · a part-manual paper', () => {
  const auto = (id: string, correct: boolean): GradableItem => ({
    attemptItemId: id,
    position: id === 'a1' ? 1 : 2,
    sectionId: null,
    questionVersionId: `qv-${id}`,
    type: 'mcq_single',
    payload: { options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }] },
    answerKey: { correctOptionId: 'a' },
    maxMarks: 4,
    negativeMarks: 0,
    partialCredit: 'none',
    response: { selectedOptionId: correct ? 'a' : 'b' },
  });

  it('is INCOMPLETE while an item waits for a human', () => {
    const result = gradeAttempt({
      items: [auto('a1', true), auto('a2', false), essayItem({ position: 3 })],
    });
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.complete).toBe(false);
    expect(result.value.pendingManual).toBe(1);
    expect(result.value.pendingMaxMarks).toBe(10);
    expect(result.value.manuallyGraded).toBe(0);
    // The total is what has been AWARDED so far, and must not be published.
    expect(result.value.total).toBe(4);
    // `maxTotal` is the whole paper, pending items included — the denominator
    // does not shrink while marking is outstanding.
    expect(result.value.maxTotal).toBe(18);
  });

  it('is COMPLETE once every manual item has a mark, and combines the two', () => {
    const result = gradeAttempt({
      items: [auto('a1', true), auto('a2', false), essayItem({ position: 3, manualScore: 7 })],
    });
    if (!result.ok) throw new Error('expected ok');

    expect(result.value.complete).toBe(true);
    expect(result.value.pendingManual).toBe(0);
    expect(result.value.manuallyGraded).toBe(1);
    // 4 auto + 7 manual
    expect(result.value.total).toBe(11);
    expect(result.value.maxTotal).toBe(18);
  });

  it('is complete for a paper with no manual items at all', () => {
    const result = gradeAttempt({ items: [auto('a1', true), auto('a2', true)] });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.complete).toBe(true);
    expect(result.value.pendingManual).toBe(0);
  });

  it('counts a pending item in its section, so the breakdown stays whole', () => {
    const result = gradeAttempt({
      items: [
        { ...auto('a1', true), sectionId: 's1' },
        { ...essayItem({ position: 2 }), sectionId: 's1' },
      ],
      sections: [{ sectionId: 's1', ord: 1, title: 'Part A' }],
    });
    if (!result.ok) throw new Error('expected ok');

    const section = result.value.sections[0];
    expect(section?.items).toBe(2);
    expect(section?.maxMarks).toBe(14);
    expect(section?.score).toBe(4);
  });
});
