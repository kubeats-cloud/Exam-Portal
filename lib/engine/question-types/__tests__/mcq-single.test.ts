import { describe, expect, it } from 'vitest';
import {
  gradeSingleChoice,
  mcqSingleHandler,
  toSingleChoiceCandidatePayload,
  validateSingleChoiceDefinition,
  validateSingleChoiceResponse,
  type McqSingleDefinition,
  type McqSingleVersion,
} from '../mcq-single';
import type { ScoringPolicy, SingleChoiceValue } from '../../types';

const OPTIONS = [
  { id: 'a', text: 'Delhi' },
  { id: 'b', text: 'Mumbai' },
  { id: 'c', text: 'Kolkata' },
  { id: 'd', text: 'Chennai' },
];

function definition(overrides: Partial<McqSingleDefinition> = {}): McqSingleDefinition {
  return {
    type: 'mcq_single',
    stemRich: 'What is the capital of India?',
    payload: { options: OPTIONS },
    answerKey: { correctOptionId: 'a' },
    defaultMarks: 4,
    negativeMarks: 1,
    ...overrides,
  };
}

function version(overrides: Partial<McqSingleVersion> = {}): McqSingleVersion {
  return { id: 'qv-1', ...definition(), ...overrides };
}

const policy = (maxMarks = 4, negativeMarks = 1): ScoringPolicy => ({
  maxMarks,
  negativeMarks,
  partialCredit: 'none',
});

describe('mcq_single · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validateSingleChoiceDefinition(definition()).ok).toBe(true);
  });

  const invalid: Array<[string, Partial<McqSingleDefinition>, string]> = [
    ['no stem', { stemRich: '   ' }, 'stemRich'],
    ['one option', { payload: { options: [{ id: 'a', text: 'Only' }] } }, 'payload.options'],
    [
      'duplicate option ids',
      {
        payload: {
          options: [
            { id: 'a', text: 'One' },
            { id: 'a', text: 'Two' },
          ],
        },
      },
      'payload.options.1.id',
    ],
    [
      'blank option text',
      {
        payload: {
          options: [
            { id: 'a', text: '' },
            { id: 'b', text: 'Two' },
          ],
        },
      },
      'payload.options.0.text',
    ],
    ['missing answer key', { answerKey: { correctOptionId: '' } }, 'answerKey.correctOptionId'],
    [
      'answer key not among options',
      { answerKey: { correctOptionId: 'z' } },
      'answerKey.correctOptionId',
    ],
    ['zero marks', { defaultMarks: 0 }, 'defaultMarks'],
    ['negative marks below zero', { negativeMarks: -1 }, 'negativeMarks'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, expectedPath) => {
    const result = validateSingleChoiceDefinition(definition(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.map((e) => e.path)).toContain(expectedPath);
    }
  });

  it('reports several problems at once', () => {
    const result = validateSingleChoiceDefinition(
      definition({ stemRich: '', answerKey: { correctOptionId: 'zz' }, defaultMarks: 0 }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.length).toBeGreaterThanOrEqual(3);
  });
});

describe('mcq_single · toCandidatePayload', () => {
  it('never includes the answer key', () => {
    const result = toSingleChoiceCandidatePayload(version());
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('answerKey');
    expect(serialised).not.toContain('correctOptionId');
    expect(Object.keys(result.value)).not.toContain('answerKey');
  });

  it('keeps the authored order when no option order is given', () => {
    const result = toSingleChoiceCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.options.map((o) => o.id)).toEqual(['a', 'b', 'c', 'd']);
  });

  it('applies the per-attempt option order', () => {
    const result = toSingleChoiceCandidatePayload(version(), [2, 0, 3, 1]);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.options.map((o) => o.id)).toEqual(['c', 'a', 'd', 'b']);
    expect(result.value.payload.options.map((o) => o.text)).toEqual([
      'Kolkata',
      'Delhi',
      'Chennai',
      'Mumbai',
    ]);
  });

  it('carries the marks through', () => {
    const result = toSingleChoiceCandidatePayload(version({ defaultMarks: 2, negativeMarks: 0.5 }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.value).toMatchObject({
      questionVersionId: 'qv-1',
      type: 'mcq_single',
      maxMarks: 2,
      negativeMarks: 0.5,
    });
  });

  const badOrders: Array<[string, number[]]> = [
    ['too short', [0, 1]],
    ['too long', [0, 1, 2, 3, 0]],
    ['out of range', [0, 1, 2, 9]],
    ['duplicated index', [0, 1, 1, 2]],
    ['negative index', [-1, 1, 2, 3]],
    ['non-integer index', [0.5, 1, 2, 3]],
  ];

  it.each(badOrders)('rejects an option order that is %s', (_label, order) => {
    expect(toSingleChoiceCandidatePayload(version(), order).ok).toBe(false);
  });
});

describe('mcq_single · validateResponse', () => {
  const cases: Array<[string, unknown, SingleChoiceValue | 'invalid']> = [
    ['null', null, null],
    ['undefined', undefined, null],
    ['explicitly cleared', { selectedOptionId: null }, null],
    ['a selection', { selectedOptionId: 'b' }, { selectedOptionId: 'b' }],
    ['an unknown option id (shape is valid)', { selectedOptionId: 'z' }, { selectedOptionId: 'z' }],
    ['an array', ['a'], 'invalid'],
    ['a bare string', 'a', 'invalid'],
    ['a number selection', { selectedOptionId: 3 }, 'invalid'],
    ['a blank selection', { selectedOptionId: '  ' }, 'invalid'],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    const result = validateSingleChoiceResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });
});

describe('mcq_single · grade', () => {
  const key = { correctOptionId: 'a' };

  const table: Array<[string, SingleChoiceValue, ScoringPolicy, number]> = [
    ['unanswered scores zero, never a penalty', null, policy(4, 1), 0],
    ['correct scores full marks', { selectedOptionId: 'a' }, policy(4, 1), 4],
    ['wrong incurs the penalty', { selectedOptionId: 'b' }, policy(4, 1), -1],
    ['an unknown option id counts as wrong', { selectedOptionId: 'zz' }, policy(4, 1), -1],
    ['no negative marking means zero for wrong', { selectedOptionId: 'b' }, policy(4, 0), 0],
    ['fractional marks are preserved', { selectedOptionId: 'a' }, policy(2.5, 0.75), 2.5],
    ['fractional penalty is preserved', { selectedOptionId: 'c' }, policy(2.5, 0.75), -0.75],
    [
      'a penalty given as a negative number is still applied as a penalty',
      { selectedOptionId: 'b' },
      { maxMarks: 4, negativeMarks: -1, partialCredit: 'none' },
      -1,
    ],
    ['one-third marks round to three decimals', { selectedOptionId: 'a' }, policy(1 / 3, 0), 0.333],
  ];

  it.each(table)('%s', (_label, value, scoring, expected) => {
    expect(gradeSingleChoice(value, key, scoring)).toBe(expected);
  });

  it('is deterministic across repeated calls', () => {
    const scores = Array.from({ length: 5 }, () =>
      gradeSingleChoice({ selectedOptionId: 'a' }, key, policy()),
    );
    expect(new Set(scores).size).toBe(1);
  });

  it('does not mutate its inputs', () => {
    const value = { selectedOptionId: 'a' };
    const scoring = policy();
    const keyCopy = { ...key };
    gradeSingleChoice(value, keyCopy, scoring);
    expect(value).toEqual({ selectedOptionId: 'a' });
    expect(keyCopy).toEqual(key);
    expect(scoring).toEqual(policy());
  });
});

describe('mcq_single · handler', () => {
  it('registers under the right key', () => {
    expect(mcqSingleHandler.key).toBe('mcq_single');
  });
});
