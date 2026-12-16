import { describe, expect, it } from 'vitest';
import {
  gradeNumeric,
  isWithinTolerance,
  numericHandler,
  toNumericCandidatePayload,
  validateNumericDefinition,
  validateNumericResponse,
  type NumericDefinition,
  type NumericVersion,
} from '../numeric';
import type { NumericValue, ScoringPolicy, ToleranceMode } from '../../types';

function definition(overrides: Partial<NumericDefinition> = {}): NumericDefinition {
  return {
    type: 'numeric',
    stemRich: 'What is the acceleration due to gravity in m/s²?',
    payload: { tolerance: { mode: 'absolute', value: 0.1 }, unit: 'm/s²' },
    answerKey: { expected: 9.8 },
    defaultMarks: 4,
    negativeMarks: 1,
    ...overrides,
  };
}

function version(overrides: Partial<NumericVersion> = {}): NumericVersion {
  return { id: 'qv-num', ...definition(), ...overrides };
}

const policy = (maxMarks = 4, negativeMarks = 1): ScoringPolicy => ({
  maxMarks,
  negativeMarks,
  partialCredit: 'none',
});

const abs = (value: number) => ({ mode: 'absolute' as ToleranceMode, value });
const rel = (value: number) => ({ mode: 'relative' as ToleranceMode, value });

describe('numeric · validateDefinition', () => {
  it('accepts an absolute tolerance', () => {
    expect(validateNumericDefinition(definition()).ok).toBe(true);
  });

  it('accepts a relative tolerance', () => {
    expect(
      validateNumericDefinition(
        definition({ payload: { tolerance: rel(0.02) }, answerKey: { expected: 100 } }),
      ).ok,
    ).toBe(true);
  });

  it('accepts a zero tolerance as exact match', () => {
    expect(validateNumericDefinition(definition({ payload: { tolerance: abs(0) } })).ok).toBe(true);
  });

  const invalid: Array<[string, Partial<NumericDefinition>, string]> = [
    ['a missing tolerance', { payload: {} as never }, 'payload.tolerance'],
    [
      'an unknown tolerance mode',
      { payload: { tolerance: { mode: 'percent' as never, value: 1 } } },
      'payload.tolerance.mode',
    ],
    ['a negative tolerance', { payload: { tolerance: abs(-1) } }, 'payload.tolerance.value'],
    [
      'a relative tolerance above 1',
      { payload: { tolerance: rel(1.5) }, answerKey: { expected: 10 } },
      'payload.tolerance.value',
    ],
    ['a missing expected value', { answerKey: {} as never }, 'answerKey.expected'],
    ['a NaN expected value', { answerKey: { expected: Number.NaN } }, 'answerKey.expected'],
    [
      'an infinite expected value',
      { answerKey: { expected: Number.POSITIVE_INFINITY } },
      'answerKey.expected',
    ],
    [
      'a relative tolerance around zero',
      { payload: { tolerance: rel(0.1) }, answerKey: { expected: 0 } },
      'payload.tolerance.mode',
    ],
    ['no stem', { stemRich: '' }, 'stemRich'],
    ['zero marks', { defaultMarks: 0 }, 'defaultMarks'],
    ['a non-string unit', { payload: { tolerance: abs(1), unit: 5 as never } }, 'payload.unit'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, expectedPath) => {
    const result = validateNumericDefinition(definition(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(expectedPath);
  });

  it('allows an expected value of zero with an absolute tolerance', () => {
    expect(
      validateNumericDefinition(
        definition({ payload: { tolerance: abs(0.001) }, answerKey: { expected: 0 } }),
      ).ok,
    ).toBe(true);
  });
});

describe('numeric · toCandidatePayload', () => {
  it('never includes the expected value', () => {
    const result = toNumericCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('expected');
    expect(serialised).not.toContain('answerKey');
    expect(serialised).not.toContain('9.8');
  });

  it('does tell the candidate the tolerance and unit', () => {
    const result = toNumericCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload).toEqual({
      tolerance: { mode: 'absolute', value: 0.1 },
      unit: 'm/s²',
    });
  });

  it('omits the unit when none was authored', () => {
    const result = toNumericCandidatePayload(version({ payload: { tolerance: abs(0.5) } }));
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload).toEqual({ tolerance: { mode: 'absolute', value: 0.5 } });
    expect('unit' in result.value.payload).toBe(false);
  });

  it('rejects a version with no tolerance', () => {
    expect(toNumericCandidatePayload(version({ payload: {} as never })).ok).toBe(false);
  });
});

describe('numeric · validateResponse', () => {
  const cases: Array<[string, unknown, NumericValue | 'invalid']> = [
    ['null', null, null],
    ['undefined', undefined, null],
    ['a cleared value', { value: null }, null],
    ['an empty string', { value: '' }, null],
    ['a whitespace string', { value: '   ' }, null],
    ['zero (a real answer, not blank)', { value: 0 }, { value: 0 }],
    ['a positive number', { value: 9.8 }, { value: 9.8 }],
    ['a negative number', { value: -273.15 }, { value: -273.15 }],
    ['a numeric string', { value: '9.81' }, { value: 9.81 }],
    ['a padded numeric string', { value: ' 9.81 ' }, { value: 9.81 }],
    ['an exponent string', { value: '1e3' }, { value: 1000 }],
    ['a non-numeric string', { value: 'nine' }, 'invalid'],
    ['NaN', { value: Number.NaN }, 'invalid'],
    ['Infinity', { value: Number.POSITIVE_INFINITY }, 'invalid'],
    ['a boolean', { value: true }, 'invalid'],
    ['an array', [9.8], 'invalid'],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    const result = validateNumericResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });
});

/** Tolerance boundaries, which is where numeric grading actually goes wrong. */
describe('numeric · isWithinTolerance', () => {
  const absoluteTable: Array<[number, number, number, boolean]> = [
    // answer, expected, tolerance, within
    [9.8, 9.8, 0.1, true],
    [9.9, 9.8, 0.1, true], // upper boundary, inclusive
    [9.7, 9.8, 0.1, true], // lower boundary, inclusive
    [9.90001, 9.8, 0.1, false], // just outside
    [9.69999, 9.8, 0.1, false],
    [10.5, 9.8, 0.1, false],
    [9.8, 9.8, 0, true], // exact match with zero tolerance
    [9.81, 9.8, 0, false],
    [0, 0, 0, true],
    [0.001, 0, 0.001, true], // boundary around zero
    [0.0011, 0, 0.001, false],
    [-5, -5.2, 0.2, true], // negatives, boundary
    [-5.5, -5.2, 0.2, false],
    [-5.2, 5.2, 0.2, false], // sign matters
  ];

  it.each(absoluteTable)('absolute: %s vs %s ±%s → %s', (answer, expected, tol, within) => {
    expect(isWithinTolerance(answer, expected, abs(tol))).toBe(within);
  });

  const relativeTable: Array<[number, number, number, boolean]> = [
    [100, 100, 0.01, true],
    [101, 100, 0.01, true], // +1%, boundary, inclusive
    [99, 100, 0.01, true], // −1%, boundary, inclusive
    [101.001, 100, 0.01, false],
    [98.999, 100, 0.01, false],
    [102, 100, 0.01, false],
    [0.0505, 0.05, 0.01, true], // boundary on a small magnitude
    [-100, -100, 0.01, true],
    [-99, -100, 0.01, true], // band uses |expected|
    [-101, -100, 0.01, true],
    [-102, -100, 0.01, false],
    [0, 0, 0.1, true], // |0| × 0.1 = 0, so only 0 matches
    [0.0001, 0, 0.1, false],
    [100, 100, 0, true], // zero relative tolerance is exact
    [100.1, 100, 0, false],
  ];

  it.each(relativeTable)('relative: %s vs %s ±%s → %s', (answer, expected, tol, within) => {
    expect(isWithinTolerance(answer, expected, rel(tol))).toBe(within);
  });

  it('absorbs binary floating-point error at the boundary', () => {
    // 0.1 + 0.2 === 0.30000000000000004, which must still count as 0.3.
    expect(isWithinTolerance(0.1 + 0.2, 0.3, abs(0))).toBe(true);
  });

  it('rejects non-finite inputs rather than guessing', () => {
    expect(isWithinTolerance(Number.NaN, 9.8, abs(1))).toBe(false);
    expect(isWithinTolerance(9.8, Number.NaN, abs(1))).toBe(false);
    expect(isWithinTolerance(Number.POSITIVE_INFINITY, 9.8, abs(1))).toBe(false);
  });
});

describe('numeric · grade', () => {
  const key = { expected: 9.8 };

  const table: Array<[string, NumericValue, { mode: ToleranceMode; value: number }, number]> = [
    ['unanswered scores zero, never a penalty', null, abs(0.1), 0],
    ['exact answer scores full marks', { value: 9.8 }, abs(0.1), 4],
    ['answer on the upper boundary scores full marks', { value: 9.9 }, abs(0.1), 4],
    ['answer on the lower boundary scores full marks', { value: 9.7 }, abs(0.1), 4],
    ['answer just outside incurs the penalty', { value: 9.91 }, abs(0.1), -1],
    ['a wildly wrong answer incurs the penalty', { value: 0 }, abs(0.1), -1],
    ['zero tolerance demands an exact match', { value: 9.81 }, abs(0), -1],
    ['relative tolerance accepts the boundary', { value: 9.898 }, rel(0.01), 4],
    ['relative tolerance rejects beyond the boundary', { value: 10 }, rel(0.01), -1],
  ];

  it.each(table)('%s', (_label, value, tolerance, expected) => {
    expect(gradeNumeric(value, key, policy(), tolerance)).toBe(expected);
  });

  it('falls back to an exact match when no tolerance is supplied', () => {
    expect(gradeNumeric({ value: 9.8 }, key, policy())).toBe(4);
    expect(gradeNumeric({ value: 9.85 }, key, policy())).toBe(-1);
  });

  it('applies no penalty when negativeMarks is zero', () => {
    expect(gradeNumeric({ value: 1 }, key, policy(4, 0), abs(0.1))).toBe(0);
  });

  it('grades through the handler with the payload tolerance', () => {
    const v = version();
    expect(numericHandler.grade({ value: 9.85 }, v.answerKey, policy(), v.payload)).toBe(4);
    expect(numericHandler.grade({ value: 9.95 }, v.answerKey, policy(), v.payload)).toBe(-1);
  });

  it('does not mutate its inputs', () => {
    const value = { value: 9.8 };
    const keyCopy = { expected: 9.8 };
    gradeNumeric(value, keyCopy, policy(), abs(0.1));
    expect(value).toEqual({ value: 9.8 });
    expect(keyCopy).toEqual({ expected: 9.8 });
  });
});

describe('numeric · handler', () => {
  it('registers under the right key', () => {
    expect(numericHandler.key).toBe('numeric');
  });
});
