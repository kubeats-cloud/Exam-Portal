import { describe, expect, it } from 'vitest';
import {
  gradeMultiChoice,
  mcqMultiHandler,
  toMultiChoiceCandidatePayload,
  validateMultiChoiceDefinition,
  validateMultiChoiceResponse,
  type McqMultiDefinition,
  type McqMultiVersion,
} from '../mcq-multi';
import type { MultiChoiceValue, PartialCreditPolicy, ScoringPolicy } from '../../types';

const OPTIONS = [
  { id: 'a', text: 'Hydrogen' },
  { id: 'b', text: 'Helium' },
  { id: 'c', text: 'Lithium' },
  { id: 'd', text: 'Neon' },
];

function definition(overrides: Partial<McqMultiDefinition> = {}): McqMultiDefinition {
  return {
    type: 'mcq_multi',
    stemRich: 'Which of these are noble gases?',
    payload: { options: OPTIONS },
    answerKey: { correctOptionIds: ['b', 'd'] },
    defaultMarks: 4,
    negativeMarks: 2,
    ...overrides,
  };
}

function version(overrides: Partial<McqMultiVersion> = {}): McqMultiVersion {
  return { id: 'qv-multi', ...definition(), ...overrides };
}

const policy = (partialCredit: PartialCreditPolicy, maxMarks = 4, negativeMarks = 2): ScoringPolicy => ({
  maxMarks,
  negativeMarks,
  partialCredit,
});

const selected = (...ids: string[]): MultiChoiceValue => ({ selectedOptionIds: ids });

describe('mcq_multi · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validateMultiChoiceDefinition(definition()).ok).toBe(true);
  });

  it('accepts a single correct option', () => {
    expect(validateMultiChoiceDefinition(definition({ answerKey: { correctOptionIds: ['b'] } })).ok)
      .toBe(true);
  });

  const invalid: Array<[string, Partial<McqMultiDefinition>, string]> = [
    ['an empty answer key', { answerKey: { correctOptionIds: [] } }, 'answerKey.correctOptionIds'],
    [
      'an answer key that is not an array',
      { answerKey: { correctOptionIds: 'b' } as never },
      'answerKey.correctOptionIds',
    ],
    [
      'a duplicated answer',
      { answerKey: { correctOptionIds: ['b', 'b'] } },
      'answerKey.correctOptionIds.1',
    ],
    [
      'an answer not among the options',
      { answerKey: { correctOptionIds: ['b', 'z'] } },
      'answerKey.correctOptionIds.1',
    ],
    [
      'every option marked correct',
      { answerKey: { correctOptionIds: ['a', 'b', 'c', 'd'] } },
      'answerKey.correctOptionIds',
    ],
    ['no stem', { stemRich: '' }, 'stemRich'],
    ['zero marks', { defaultMarks: 0 }, 'defaultMarks'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, expectedPath) => {
    const result = validateMultiChoiceDefinition(definition(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(expectedPath);
  });
});

describe('mcq_multi · toCandidatePayload', () => {
  it('never includes the answer key', () => {
    const result = toMultiChoiceCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('correctOptionIds');
    expect(serialised).not.toContain('answerKey');
  });

  it('applies the per-attempt option order', () => {
    const result = toMultiChoiceCandidatePayload(version(), [3, 2, 1, 0]);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.options.map((o) => o.id)).toEqual(['d', 'c', 'b', 'a']);
  });
});

describe('mcq_multi · validateResponse', () => {
  const cases: Array<[string, unknown, MultiChoiceValue | 'invalid']> = [
    ['null', null, null],
    ['an empty selection as unanswered', { selectedOptionIds: [] }, null],
    ['a cleared selection as unanswered', { selectedOptionIds: null }, null],
    ['one selection', { selectedOptionIds: ['b'] }, selected('b')],
    ['several selections', { selectedOptionIds: ['b', 'd'] }, selected('b', 'd')],
    ['a non-array', { selectedOptionIds: 'b' }, 'invalid'],
    ['a numeric entry', { selectedOptionIds: ['b', 7] }, 'invalid'],
    ['a duplicated entry', { selectedOptionIds: ['b', 'b'] }, 'invalid'],
    ['a blank entry', { selectedOptionIds: [' '] }, 'invalid'],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    const result = validateMultiChoiceResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });
});

/**
 * The grading table. Correct set is {b, d}, maxMarks 4, negativeMarks 2 unless
 * stated otherwise. Every row of every policy is enumerated deliberately —
 * this table is the specification of the three schemes.
 */
describe('mcq_multi · grade', () => {
  const key = { correctOptionIds: ['b', 'd'] };

  const allOrNothing: Array<[string, MultiChoiceValue, number]> = [
    ['unanswered → 0', null, 0],
    ['empty selection → 0', selected(), 0],
    ['exact match → full marks', selected('b', 'd'), 4],
    ['exact match, order irrelevant → full marks', selected('d', 'b'), 4],
    ['partial subset → penalty', selected('b'), -2],
    ['other partial subset → penalty', selected('d'), -2],
    ['superset → penalty', selected('b', 'd', 'a'), -2],
    ['all wrong → penalty', selected('a', 'c'), -2],
    ['one right one wrong → penalty', selected('b', 'a'), -2],
    ['unknown option id → penalty', selected('zz'), -2],
  ];

  it.each(allOrNothing)('all-or-nothing: %s', (_label, value, expected) => {
    expect(gradeMultiChoice(value, key, policy('none'))).toBe(expected);
  });

  const partial: Array<[string, MultiChoiceValue, number]> = [
    ['unanswered → 0', null, 0],
    ['empty selection → 0', selected(), 0],
    ['exact match → full marks', selected('b', 'd'), 4],
    ['half the correct set → half marks', selected('b'), 2],
    ['the other half → half marks', selected('d'), 2],
    ['any wrong pick forfeits credit → 0', selected('b', 'a'), 0],
    ['superset forfeits credit → 0', selected('b', 'd', 'a'), 0],
    ['all wrong → 0, no penalty', selected('a', 'c'), 0],
    ['unknown option id → 0', selected('zz'), 0],
  ];

  it.each(partial)('partial: %s', (_label, value, expected) => {
    expect(gradeMultiChoice(value, key, policy('partial'))).toBe(expected);
  });

  const partialPenalty: Array<[string, MultiChoiceValue, number]> = [
    ['unanswered → 0, never penalised', null, 0],
    ['empty selection → 0', selected(), 0],
    ['exact match → full marks', selected('b', 'd'), 4],
    ['half the correct set → half marks', selected('b'), 2],
    ['any wrong pick → penalty', selected('b', 'a'), -2],
    ['superset → penalty', selected('b', 'd', 'a'), -2],
    ['all wrong → penalty', selected('a', 'c'), -2],
    ['unknown option id → penalty', selected('zz'), -2],
  ];

  it.each(partialPenalty)('partial-with-penalty: %s', (_label, value, expected) => {
    expect(gradeMultiChoice(value, key, policy('partial_with_penalty'))).toBe(expected);
  });

  describe('proportional credit edges', () => {
    const threeCorrect = { correctOptionIds: ['a', 'b', 'c'] };

    it.each([
      [selected('a'), 1],
      [selected('a', 'b'), 2],
      [selected('a', 'b', 'c'), 3],
    ])('awards proportional marks out of 3 correct (%#)', (value, expected) => {
      expect(gradeMultiChoice(value, threeCorrect, policy('partial', 3, 1))).toBe(expected);
    });

    it('rounds a recurring fraction to three decimals', () => {
      // 4 × 1/3 = 1.3333…
      expect(gradeMultiChoice(selected('a'), threeCorrect, policy('partial', 4, 1))).toBe(1.333);
    });

    it('rounds two-thirds of 4 to three decimals', () => {
      expect(gradeMultiChoice(selected('a', 'b'), threeCorrect, policy('partial', 4, 1))).toBe(
        2.667,
      );
    });

    it('never exceeds full marks', () => {
      const score = gradeMultiChoice(selected('a', 'b', 'c'), threeCorrect, policy('partial', 4, 1));
      expect(score).toBeLessThanOrEqual(4);
      expect(score).toBe(4);
    });

    it('treats a four-correct key proportionally', () => {
      const fourCorrect = { correctOptionIds: ['a', 'b', 'c', 'd'] };
      expect(gradeMultiChoice(selected('a', 'b'), fourCorrect, policy('partial', 4, 1))).toBe(2);
    });
  });

  it('gives zero credit for wrong picks even when nothing correct is selected', () => {
    expect(gradeMultiChoice(selected('a'), key, policy('partial'))).toBe(0);
    expect(gradeMultiChoice(selected('a'), key, policy('partial_with_penalty'))).toBe(-2);
    expect(gradeMultiChoice(selected('a'), key, policy('none'))).toBe(-2);
  });

  it('applies no penalty when negativeMarks is zero', () => {
    expect(gradeMultiChoice(selected('a'), key, policy('none', 4, 0))).toBe(0);
    expect(gradeMultiChoice(selected('a'), key, policy('partial_with_penalty', 4, 0))).toBe(0);
  });

  it('does not mutate its inputs', () => {
    const value = selected('b', 'd');
    const keyCopy = { correctOptionIds: ['b', 'd'] };
    gradeMultiChoice(value, keyCopy, policy('partial'));
    expect(value).toEqual({ selectedOptionIds: ['b', 'd'] });
    expect(keyCopy).toEqual({ correctOptionIds: ['b', 'd'] });
  });
});

describe('mcq_multi · handler', () => {
  it('registers under the right key', () => {
    expect(mcqMultiHandler.key).toBe('mcq_multi');
  });
});
