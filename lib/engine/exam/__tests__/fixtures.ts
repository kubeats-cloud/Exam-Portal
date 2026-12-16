import type {
  DrawRuleBlueprint,
  ExamBlueprint,
  ExamSettings,
  FixedRuleBlueprint,
  PoolCandidate,
  SectionBlueprint,
  SectionScoringPolicy,
} from '../types';

/** Shared blueprint builders for the exam engine tests. */

export function settings(overrides: Partial<ExamSettings> = {}): ExamSettings {
  return {
    timing: { totalDurationSec: 3600, mode: 'exam', graceSec: 60 },
    navigation: { mode: 'free', allowBackward: true, allowSectionReentry: false },
    feedback: {
      releasePolicy: 'after_close',
      showScore: true,
      showCorrectAnswers: false,
      showSectionBreakdown: true,
    },
    shuffle: { questions: false, options: false },
    integrityTier: 'T0',
    ...overrides,
  };
}

export function policy(overrides: Partial<SectionScoringPolicy> = {}): SectionScoringPolicy {
  return {
    partialCredit: 'none',
    negativeMarking: { enabled: true, override: null },
    marksOverride: null,
    ...overrides,
  };
}

export function fixedRule(
  id: string,
  questionVersionId: string,
  overrides: Partial<FixedRuleBlueprint> = {},
): FixedRuleBlueprint {
  return {
    id,
    kind: 'fixed',
    questionVersionId,
    questionId: `q-${questionVersionId}`,
    defaultMarks: 4,
    optionCount: 4,
    marksOverride: null,
    ...overrides,
  };
}

export function candidate(index: number, overrides: Partial<PoolCandidate> = {}): PoolCandidate {
  const id = `pool-${String(index).padStart(3, '0')}`;
  return {
    key: id,
    questionVersionId: id,
    questionId: `q-${id}`,
    defaultMarks: 4,
    optionCount: 4,
    ...overrides,
  };
}

export function poolOf(size: number, overrides: Partial<PoolCandidate> = {}): PoolCandidate[] {
  return Array.from({ length: size }, (_, index) => candidate(index, overrides));
}

export function drawRule(
  id: string,
  drawCount: number,
  poolSize: number,
  overrides: Partial<DrawRuleBlueprint> = {},
): DrawRuleBlueprint {
  return {
    id,
    kind: 'draw',
    drawCount,
    marksOverride: null,
    pool: poolOf(poolSize),
    ...overrides,
  };
}

export function section(overrides: Partial<SectionBlueprint> = {}): SectionBlueprint {
  return {
    id: 'sec-1',
    ord: 1,
    title: 'Section A',
    durationSec: null,
    scoringPolicy: policy(),
    rules: [fixedRule('r1', 'qv-1'), fixedRule('r2', 'qv-2')],
    ...overrides,
  };
}

export function blueprint(overrides: Partial<ExamBlueprint> = {}): ExamBlueprint {
  return {
    examVersionId: 'ev-1',
    version: 1,
    settings: settings(),
    sections: [section()],
    ...overrides,
  };
}

/**
 * A realistic two-section paper: one fixed section, one pool-draw section.
 * Mirrors the exit check's "mix of fixed and pool-draw sections".
 */
export function mixedBlueprint(overrides: Partial<ExamBlueprint> = {}): ExamBlueprint {
  return blueprint({
    sections: [
      section({
        id: 'sec-fixed',
        ord: 1,
        title: 'Part A — Core',
        rules: [fixedRule('f1', 'qv-a'), fixedRule('f2', 'qv-b'), fixedRule('f3', 'qv-c')],
      }),
      section({
        id: 'sec-draw',
        ord: 2,
        title: 'Part B — Drawn',
        rules: [drawRule('d1', 5, 20)],
      }),
    ],
    ...overrides,
  });
}
