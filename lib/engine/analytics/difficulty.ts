/**
 * Per-question difficulty (docs/BUILD-SPEC.md §11: "item difficulty").
 *
 * Difficulty here is the classical p-value: the share of candidates who were
 * awarded FULL marks for the item. "Percent correct" is the whole definition —
 * partial credit counts as not-correct, which is the same rule
 * `gradeAttempt` uses, so the two reports can never disagree.
 *
 * Pure: the worker counts the rows, this interprets them.
 */

export interface ItemTally {
  questionVersionId: string;
  /** Representative position on the paper; papers may be shuffled per candidate. */
  position: number;
  sectionId: string | null;
  sectionTitle: string | null;
  type: string;
  /** How many graded attempts included this item. */
  seen: number;
  correct: number;
  answered: number;
  /** Sum of marks awarded for this item across all attempts. */
  scoreSum: number;
  maxMarks: number;
}

export type DifficultyBand = 'very_easy' | 'easy' | 'moderate' | 'hard' | 'very_hard';

export interface ItemDifficulty extends ItemTally {
  /** Share awarded full marks, 0–1. */
  pValue: number;
  percentCorrect: number;
  /** Share who left it blank, 0–1. */
  blankRate: number;
  /** Mean marks awarded. Can be negative where negative marking applies. */
  meanScore: number;
  band: DifficultyBand;
}

/**
 * Conventional p-value bands. Named rather than numeric so a report reads the
 * same to an examiner as to a psychometrician.
 */
export function difficultyBand(pValue: number): DifficultyBand {
  if (pValue >= 0.85) return 'very_easy';
  if (pValue >= 0.65) return 'easy';
  if (pValue >= 0.35) return 'moderate';
  if (pValue >= 0.15) return 'hard';
  return 'very_hard';
}

function round(value: number, places: number): number {
  const factor = 10 ** places;
  const rounded = Math.round(value * factor) / factor;
  return rounded === 0 ? 0 : rounded;
}

/**
 * Turns raw tallies into a difficulty report, hardest first.
 *
 * An item nobody has sat (`seen === 0`) gets a p-value of 0 but is sorted last,
 * because "nobody got it right" and "nobody saw it" are different statements and
 * the second must not head the list of problem questions.
 */
export function itemDifficulty(tallies: readonly ItemTally[]): ItemDifficulty[] {
  return tallies
    .map((tally) => {
      const seen = Math.max(0, tally.seen);
      const pValue = seen > 0 ? tally.correct / seen : 0;
      return {
        ...tally,
        pValue: round(pValue, 4),
        percentCorrect: round(pValue * 100, 2),
        blankRate: seen > 0 ? round((seen - tally.answered) / seen, 4) : 0,
        meanScore: seen > 0 ? round(tally.scoreSum / seen, 3) : 0,
        band: difficultyBand(pValue),
      };
    })
    .sort((a, b) => {
      if (a.seen === 0 && b.seen > 0) return 1;
      if (b.seen === 0 && a.seen > 0) return -1;
      return a.pValue - b.pValue || a.position - b.position;
    });
}

/** Items an examiner should look at before the next sitting. */
export function flagItems(
  report: readonly ItemDifficulty[],
  options: { minSeen?: number; tooHard?: number; tooEasy?: number } = {},
): Array<{ questionVersionId: string; reason: 'too_hard' | 'too_easy' | 'high_blank_rate' }> {
  const minSeen = options.minSeen ?? 10;
  const tooHard = options.tooHard ?? 0.15;
  const tooEasy = options.tooEasy ?? 0.95;

  const flags: Array<{
    questionVersionId: string;
    reason: 'too_hard' | 'too_easy' | 'high_blank_rate';
  }> = [];

  for (const item of report) {
    if (item.seen < minSeen) continue;
    if (item.pValue <= tooHard) {
      flags.push({ questionVersionId: item.questionVersionId, reason: 'too_hard' });
    } else if (item.pValue >= tooEasy) {
      flags.push({ questionVersionId: item.questionVersionId, reason: 'too_easy' });
    } else if (item.blankRate >= 0.5) {
      // Half the cohort skipping an item usually means it was unclear, not hard.
      flags.push({ questionVersionId: item.questionVersionId, reason: 'high_blank_rate' });
    }
  }

  return flags;
}
