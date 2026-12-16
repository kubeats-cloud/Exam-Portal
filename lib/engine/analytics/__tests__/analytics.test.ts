import { describe, expect, it } from 'vitest';
import { scoreDistribution } from '../distribution';
import { difficultyBand, flagItems, itemDifficulty, type ItemTally } from '../difficulty';

describe('scoreDistribution', () => {
  it('summarises a simple cohort', () => {
    const report = scoreDistribution([0, 5, 10, 10, 15, 20], 20, 4);

    expect(report.count).toBe(6);
    expect(report.min).toBe(0);
    expect(report.max).toBe(20);
    expect(report.mean).toBe(10);
    expect(report.median).toBe(10);
    expect(report.meanPercent).toBe(50);
    expect(report.buckets).toHaveLength(4);
    expect(report.buckets.reduce((sum, bucket) => sum + bucket.count, 0)).toBe(6);
  });

  it('puts the top score in the last bucket, not past the end', () => {
    const report = scoreDistribution([20], 20, 4);
    expect(report.buckets[3]?.count).toBe(1);
    expect(report.buckets[3]).toMatchObject({ from: 15, to: 20 });
  });

  it('folds a negative total into the first bucket rather than dropping it', () => {
    // Negative marking makes negative totals real. Excluding them would make the
    // histogram and the mean disagree about who sat the exam.
    const report = scoreDistribution([-4, 10], 20, 4);
    expect(report.count).toBe(2);
    expect(report.buckets[0]?.count).toBe(1);
    expect(report.min).toBe(-4);
    expect(report.mean).toBe(3);
  });

  it('computes the population standard deviation', () => {
    const report = scoreDistribution([2, 4, 4, 4, 5, 5, 7, 9], 10, 5);
    expect(report.mean).toBe(5);
    expect(report.stdDev).toBe(2);
  });

  it('interpolates the median of an even cohort', () => {
    expect(scoreDistribution([1, 2, 3, 4], 10).median).toBe(2.5);
  });

  it('reports an empty cohort without dividing by zero', () => {
    const report = scoreDistribution([], 20, 5);
    expect(report).toMatchObject({ count: 0, mean: 0, median: 0, stdDev: 0, meanPercent: 0 });
    expect(report.buckets).toHaveLength(5);
    expect(report.buckets.every((bucket) => bucket.count === 0)).toBe(true);
  });

  it('survives a zero maxTotal', () => {
    const report = scoreDistribution([0, 0], 0, 5);
    expect(report.meanPercent).toBe(0);
    expect(report.buckets[0]?.count).toBe(2);
  });

  it('ignores non-finite scores rather than poisoning the mean', () => {
    const report = scoreDistribution([10, Number.NaN, 20] as number[], 20, 2);
    expect(report.count).toBe(2);
    expect(report.mean).toBe(15);
  });

  it('counts passes when a pass mark is given', () => {
    const report = scoreDistribution([4, 8, 12, 16], 20, 4, 10);
    expect(report.passMark).toBe(10);
    expect(report.passCount).toBe(2);
  });

  it('reports shares that sum to 1', () => {
    const report = scoreDistribution([1, 2, 3, 4, 5, 6, 7, 8], 10, 4);
    const total = report.buckets.reduce((sum, bucket) => sum + bucket.share, 0);
    expect(total).toBeCloseTo(1, 5);
  });

  it('clamps an absurd bucket count instead of allocating it', () => {
    expect(scoreDistribution([5], 10, 5000).buckets).toHaveLength(50);
    expect(scoreDistribution([5], 10, 0).buckets).toHaveLength(10);
  });
});

function tally(overrides: Partial<ItemTally> = {}): ItemTally {
  return {
    questionVersionId: 'qv-1',
    position: 1,
    sectionId: 's-1',
    sectionTitle: 'Part A',
    type: 'mcq_single',
    seen: 100,
    correct: 50,
    answered: 90,
    scoreSum: 150,
    maxMarks: 4,
    ...overrides,
  };
}

describe('itemDifficulty', () => {
  it('computes the p-value as the share awarded full marks', () => {
    const [item] = itemDifficulty([tally({ seen: 200, correct: 50 })]);
    expect(item?.pValue).toBe(0.25);
    expect(item?.percentCorrect).toBe(25);
    expect(item?.band).toBe('hard');
  });

  it('computes the blank rate and the mean mark', () => {
    const [item] = itemDifficulty([tally({ seen: 100, answered: 60, scoreSum: -20 })]);
    expect(item?.blankRate).toBe(0.4);
    // Negative marking can drag the mean below zero; that is information.
    expect(item?.meanScore).toBe(-0.2);
  });

  it('sorts hardest first', () => {
    const report = itemDifficulty([
      tally({ questionVersionId: 'easy', position: 1, correct: 90 }),
      tally({ questionVersionId: 'hard', position: 2, correct: 10 }),
      tally({ questionVersionId: 'mid', position: 3, correct: 50 }),
    ]);
    expect(report.map((item) => item.questionVersionId)).toEqual(['hard', 'mid', 'easy']);
  });

  it('sorts an unseen item last, not first', () => {
    // "Nobody got it right" and "nobody saw it" must not read the same.
    const report = itemDifficulty([
      tally({ questionVersionId: 'unseen', seen: 0, correct: 0, answered: 0, scoreSum: 0 }),
      tally({ questionVersionId: 'hard', correct: 5 }),
    ]);
    expect(report.map((item) => item.questionVersionId)).toEqual(['hard', 'unseen']);
    expect(report[1]?.pValue).toBe(0);
    expect(report[1]?.meanScore).toBe(0);
  });

  it('bands by the conventional thresholds', () => {
    expect(difficultyBand(1)).toBe('very_easy');
    expect(difficultyBand(0.85)).toBe('very_easy');
    expect(difficultyBand(0.7)).toBe('easy');
    expect(difficultyBand(0.5)).toBe('moderate');
    expect(difficultyBand(0.2)).toBe('hard');
    expect(difficultyBand(0.05)).toBe('very_hard');
  });
});

describe('flagItems', () => {
  const report = itemDifficulty([
    tally({ questionVersionId: 'brutal', position: 1, correct: 5 }),
    tally({ questionVersionId: 'giveaway', position: 2, correct: 98 }),
    tally({ questionVersionId: 'skipped', position: 3, correct: 40, answered: 40 }),
    tally({ questionVersionId: 'fine', position: 4, correct: 60 }),
    tally({ questionVersionId: 'tiny-sample', position: 5, seen: 3, correct: 0, answered: 3 }),
  ]);

  it('flags items that were too hard, too easy or widely skipped', () => {
    const flags = flagItems(report);
    expect(flags).toContainEqual({ questionVersionId: 'brutal', reason: 'too_hard' });
    expect(flags).toContainEqual({ questionVersionId: 'giveaway', reason: 'too_easy' });
    expect(flags).toContainEqual({ questionVersionId: 'skipped', reason: 'high_blank_rate' });
  });

  it('leaves a well-behaved item alone', () => {
    expect(flagItems(report).some((flag) => flag.questionVersionId === 'fine')).toBe(false);
  });

  it('ignores items with too small a sample to judge', () => {
    expect(flagItems(report).some((flag) => flag.questionVersionId === 'tiny-sample')).toBe(false);
  });
});
