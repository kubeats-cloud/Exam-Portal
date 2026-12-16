import { roundMarks } from '../question-types/shared';

/**
 * Score distribution for one schedule (docs/BUILD-SPEC.md §11).
 *
 * Pure: the worker hands over the list of totals it read, this turns them into a
 * histogram and summary statistics. Computing it here rather than in SQL keeps
 * the definition of "the mean" in one tested place, and keeps the heavy part of
 * analytics out of any request path.
 */

export interface ScoreBucket {
  /** Inclusive lower bound, in marks. */
  from: number;
  /** Exclusive upper bound, except for the last bucket, which includes it. */
  to: number;
  count: number;
  /** Share of the cohort in this bucket, 0–1, rounded to 4 decimals. */
  share: number;
  label: string;
}

export interface ScoreDistribution {
  count: number;
  maxTotal: number;
  min: number;
  max: number;
  mean: number;
  median: number;
  /** Population standard deviation (the cohort IS the population here). */
  stdDev: number;
  /** Mean as a percentage of maxTotal, 0 when maxTotal is 0. */
  meanPercent: number;
  passCount: number | null;
  passMark: number | null;
  buckets: ScoreBucket[];
}

export const DEFAULT_BUCKET_COUNT = 10;

function round(value: number, places: number): number {
  const factor = 10 ** places;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const low = sorted[lower] ?? 0;
  if (lower === upper) return low;
  const high = sorted[upper] ?? low;
  return low + (high - low) * (position - lower);
}

/**
 * Buckets scores across [0, maxTotal].
 *
 * Negative totals are possible under negative marking, so anything below zero is
 * folded into the first bucket rather than dropped — a candidate who scored −3
 * is part of the distribution, and silently excluding them would make the mean
 * and the histogram disagree.
 */
export function scoreDistribution(
  scores: readonly number[],
  maxTotal: number,
  bucketCount = DEFAULT_BUCKET_COUNT,
  passMark: number | null = null,
): ScoreDistribution {
  const values = scores.filter((score) => Number.isFinite(score));
  const buckets = Math.max(1, Math.min(Math.floor(bucketCount) || DEFAULT_BUCKET_COUNT, 50));
  const ceiling = Number.isFinite(maxTotal) && maxTotal > 0 ? maxTotal : 0;

  const empty: ScoreBucket[] = [];
  const width = ceiling > 0 ? ceiling / buckets : 0;

  for (let index = 0; index < buckets; index += 1) {
    const from = round(index * width, 3);
    const to = index === buckets - 1 ? round(ceiling, 3) : round((index + 1) * width, 3);
    empty.push({
      from,
      to,
      count: 0,
      share: 0,
      label: `${from}–${to}`,
    });
  }

  if (values.length === 0) {
    return {
      count: 0,
      maxTotal: round(ceiling, 3),
      min: 0,
      max: 0,
      mean: 0,
      median: 0,
      stdDev: 0,
      meanPercent: 0,
      passCount: passMark === null ? null : 0,
      passMark,
      buckets: empty,
    };
  }

  for (const score of values) {
    let index: number;
    if (width === 0) index = 0;
    else if (score <= 0) index = 0;
    else if (score >= ceiling) index = buckets - 1;
    else index = Math.min(buckets - 1, Math.floor(score / width));

    const bucket = empty[index];
    if (bucket) bucket.count += 1;
  }

  for (const bucket of empty) bucket.share = round(bucket.count / values.length, 4);

  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((sum, score) => sum + score, 0) / values.length;
  const variance =
    values.reduce((sum, score) => sum + (score - mean) ** 2, 0) / values.length;

  return {
    count: values.length,
    maxTotal: round(ceiling, 3),
    min: roundMarks(sorted[0] ?? 0),
    max: roundMarks(sorted[sorted.length - 1] ?? 0),
    mean: round(mean, 3),
    median: round(percentile(sorted, 0.5), 3),
    stdDev: round(Math.sqrt(variance), 3),
    meanPercent: ceiling > 0 ? round((mean / ceiling) * 100, 2) : 0,
    passMark,
    passCount: passMark === null ? null : values.filter((score) => score >= passMark).length,
    buckets: empty,
  };
}
