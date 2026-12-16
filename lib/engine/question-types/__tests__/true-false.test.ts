import { describe, expect, it } from 'vitest';
import {
  gradeTrueFalse,
  toTrueFalseCandidatePayload,
  trueFalseHandler,
  trueFalsePayload,
  validateTrueFalseDefinition,
  type TrueFalseDefinition,
  type TrueFalseVersion,
} from '../true-false';
import type { ScoringPolicy, SingleChoiceValue } from '../../types';

function definition(overrides: Partial<TrueFalseDefinition> = {}): TrueFalseDefinition {
  return {
    type: 'true_false',
    stemRich: 'Water boils at 100 °C at sea level.',
    payload: trueFalsePayload(),
    answerKey: { correctOptionId: 'true' },
    defaultMarks: 1,
    negativeMarks: 0.25,
    ...overrides,
  };
}

function version(overrides: Partial<TrueFalseVersion> = {}): TrueFalseVersion {
  return { id: 'qv-tf', ...definition(), ...overrides };
}

const policy = (maxMarks = 1, negativeMarks = 0.25): ScoringPolicy => ({
  maxMarks,
  negativeMarks,
  partialCredit: 'none',
});

describe('true_false · payload helper', () => {
  it('builds the canonical two-option payload', () => {
    expect(trueFalsePayload()).toEqual({
      options: [
        { id: 'true', text: 'True' },
        { id: 'false', text: 'False' },
      ],
    });
  });

  it('allows localised labels while keeping stable ids', () => {
    const payload = trueFalsePayload('सही', 'गलत');
    expect(payload.options.map((o) => o.id)).toEqual(['true', 'false']);
    expect(payload.options.map((o) => o.text)).toEqual(['सही', 'गलत']);
  });
});

describe('true_false · validateDefinition', () => {
  it('accepts exactly two options', () => {
    expect(validateTrueFalseDefinition(definition()).ok).toBe(true);
  });

  it('rejects three options', () => {
    const result = validateTrueFalseDefinition(
      definition({
        payload: {
          options: [
            { id: 'true', text: 'True' },
            { id: 'false', text: 'False' },
            { id: 'maybe', text: 'Maybe' },
          ],
        },
      }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain('payload.options');
  });

  it('rejects a single option', () => {
    expect(
      validateTrueFalseDefinition(
        definition({ payload: { options: [{ id: 'true', text: 'True' }] } }),
      ).ok,
    ).toBe(false);
  });

  it('rejects an answer key that is not one of the two options', () => {
    const result = validateTrueFalseDefinition(
      definition({ answerKey: { correctOptionId: 'maybe' } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain('answerKey.correctOptionId');
    }
  });

  it('accepts "false" as the answer', () => {
    expect(validateTrueFalseDefinition(definition({ answerKey: { correctOptionId: 'false' } })).ok)
      .toBe(true);
  });
});

describe('true_false · toCandidatePayload', () => {
  it('never includes the answer key', () => {
    const result = toTrueFalseCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    expect(JSON.stringify(result.value)).not.toContain('correctOptionId');
  });

  it('can present False first', () => {
    const result = toTrueFalseCandidatePayload(version(), [1, 0]);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.options.map((o) => o.id)).toEqual(['false', 'true']);
  });
});

describe('true_false · grade', () => {
  const key = { correctOptionId: 'true' };

  const table: Array<[string, SingleChoiceValue, ScoringPolicy, number]> = [
    ['unanswered scores zero', null, policy(), 0],
    ['correct scores full marks', { selectedOptionId: 'true' }, policy(), 1],
    ['wrong incurs the penalty', { selectedOptionId: 'false' }, policy(), -0.25],
    ['no negative marking means zero for wrong', { selectedOptionId: 'false' }, policy(1, 0), 0],
    ['an unknown id counts as wrong', { selectedOptionId: 'maybe' }, policy(), -0.25],
  ];

  it.each(table)('%s', (_label, value, scoring, expected) => {
    expect(gradeTrueFalse(value, key, scoring)).toBe(expected);
  });

  it('matches mcq_single grading exactly (it is the same code path)', () => {
    const scoring = policy(3, 1);
    for (const value of [
      null,
      { selectedOptionId: 'true' },
      { selectedOptionId: 'false' },
    ] as SingleChoiceValue[]) {
      expect(gradeTrueFalse(value, key, scoring)).toBe(
        trueFalseHandler.grade(value, key, scoring),
      );
    }
  });
});

describe('true_false · handler', () => {
  it('registers under the right key', () => {
    expect(trueFalseHandler.key).toBe('true_false');
  });
});
