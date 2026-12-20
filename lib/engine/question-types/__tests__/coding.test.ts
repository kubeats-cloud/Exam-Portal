import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIMITS,
  MAX_SOURCE_CHARS,
  codingHandler,
  gradeCoding,
  scoreCoding,
  toCodingCandidatePayload,
  validateCodingDefinition,
  validateCodingKey,
  validateCodingPayload,
  validateCodingResponse,
  validateTestResults,
} from '../coding';
import type {
  CodeTest,
  CodeTestResult,
  CodingKey,
  CodingPayload,
  ScoringPolicy,
} from '../../types';

/**
 * The coding type, with no container anywhere near it.
 *
 * That is the point of the split: execution is the server's and the scoring is
 * the engine's, so every weighting rule and every edge — a missing result, a zero
 * weight, no tests at all, a result that contradicts itself — is exercised here
 * as arithmetic.
 */

const VISIBLE: CodeTest[] = [
  { id: 'example-1', name: 'Example', stdin: '1 2\n', expectedStdout: '3\n' },
];

const HIDDEN: CodeTest[] = [
  { id: 'hidden-1', stdin: '10 20\n', expectedStdout: '30\n' },
  { id: 'hidden-2', stdin: '-1 1\n', expectedStdout: '0\n' },
  { id: 'hidden-3', stdin: '0 0\n', expectedStdout: '0\n' },
];

function payload(overrides: Partial<CodingPayload> = {}): CodingPayload {
  return {
    languages: ['python3', 'cpp'],
    limits: { timeSec: 2, memoryKb: 65_536, outputKb: 64 },
    visibleTests: VISIBLE,
    ...overrides,
  };
}

function key(overrides: Partial<CodingKey> = {}): CodingKey {
  return { hiddenTests: HIDDEN, ...overrides };
}

const policy = (partialCredit: ScoringPolicy['partialCredit'] = 'partial'): ScoringPolicy => ({
  maxMarks: 10,
  negativeMarks: 0,
  partialCredit,
});

function results(spec: Array<[string, boolean, boolean]>): CodeTestResult[] {
  return spec.map(([testId, hidden, passed]) => ({
    testId,
    hidden,
    passed,
    status: passed ? 'passed' : 'wrong_output',
  }));
}

/* ---------------------------------------------------------------------------
 * Payload
 * ------------------------------------------------------------------------- */

describe('validateCodingPayload', () => {
  it('accepts a well-formed item and fills the default limits', () => {
    const result = validateCodingPayload({ languages: ['python3'], visibleTests: [] });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value.limits).toEqual(DEFAULT_LIMITS);
  });

  it('requires at least one language', () => {
    expect(validateCodingPayload({ languages: [], visibleTests: [] }).ok).toBe(false);
    expect(validateCodingPayload({ visibleTests: [] }).ok).toBe(false);
  });

  it('refuses an unknown language and names it', () => {
    const result = validateCodingPayload({ languages: ['brainfuck'], visibleTests: [] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/brainfuck/);
  });

  it('refuses a duplicated language', () => {
    expect(
      validateCodingPayload({ languages: ['python3', 'python3'], visibleTests: [] }).ok,
    ).toBe(false);
  });

  it('refuses starter code for a language the item does not offer', () => {
    const result = validateCodingPayload({
      languages: ['python3'],
      starterCode: { cpp: 'int main(){}' },
      visibleTests: [],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/not in the allowed languages/i);
  });

  it('accepts an EMPTY expected output — printing nothing can be correct', () => {
    expect(
      validateCodingPayload({
        languages: ['python3'],
        visibleTests: [{ id: 'quiet', stdin: '', expectedStdout: '' }],
      }).ok,
    ).toBe(true);
  });

  it('refuses a test with no id, and a duplicated id', () => {
    expect(
      validateCodingPayload({
        languages: ['python3'],
        visibleTests: [{ stdin: '', expectedStdout: '' } as never],
      }).ok,
    ).toBe(false);

    expect(
      validateCodingPayload({
        languages: ['python3'],
        visibleTests: [
          { id: 'same', stdin: '', expectedStdout: '' },
          { id: 'same', stdin: '', expectedStdout: '' },
        ],
      }).ok,
    ).toBe(false);
  });

  it('bounds the resource limits', () => {
    const tooLong = validateCodingPayload({
      languages: ['python3'],
      limits: { timeSec: 600, memoryKb: 65_536, outputKb: 64 },
      visibleTests: [],
    });
    expect(tooLong.ok).toBe(false);
    if (!tooLong.ok) expect(tooLong.errors[0]?.path).toBe('payload.limits.timeSec');

    expect(
      validateCodingPayload({
        languages: ['python3'],
        limits: { timeSec: 2, memoryKb: 10, outputKb: 64 },
        visibleTests: [],
      }).ok,
    ).toBe(false);

    expect(
      validateCodingPayload({
        languages: ['python3'],
        limits: { timeSec: 2, memoryKb: 65_536, outputKb: 1_000_000 },
        visibleTests: [],
      }).ok,
    ).toBe(false);
  });
});

/* ---------------------------------------------------------------------------
 * Answer key
 * ------------------------------------------------------------------------- */

describe('validateCodingKey', () => {
  it('requires at least one HIDDEN test', () => {
    const result = validateCodingKey({ hiddenTests: [] }, payload());
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toMatch(/can be passed by printing their expected output/i);
    }
  });

  it('refuses a hidden test whose id collides with a visible one', () => {
    const result = validateCodingKey(
      { hiddenTests: [{ id: 'example-1', stdin: 'x', expectedStdout: 'y' }] },
      payload(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.code).toBe('duplicate');
  });

  it('refuses a reference solution in a language the item does not allow', () => {
    const result = validateCodingKey(
      { hiddenTests: HIDDEN, referenceSolution: { language: 'rust', source: 'fn main(){}' } },
      payload(),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/does not allow/i);
  });

  it('accepts a reference solution in an allowed language', () => {
    expect(
      validateCodingKey(
        { hiddenTests: HIDDEN, referenceSolution: { language: 'python3', source: 'print(1)' } },
        payload(),
      ).ok,
    ).toBe(true);
  });
});

describe('validateCodingDefinition', () => {
  const definition = {
    type: 'coding' as const,
    stemRich: 'Read two integers and print their sum.',
    payload: payload(),
    answerKey: key(),
    defaultMarks: 10,
    negativeMarks: 0,
  };

  it('accepts a complete item', () => {
    expect(validateCodingDefinition(definition as never).ok).toBe(true);
  });

  it('requires a problem statement', () => {
    expect(validateCodingDefinition({ ...definition, stemRich: '  ' } as never).ok).toBe(false);
  });

  it('refuses negative marking', () => {
    const result = validateCodingDefinition({ ...definition, negativeMarks: 2 } as never);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.path === 'negativeMarks')).toBe(true);
    }
  });
});

/* ---------------------------------------------------------------------------
 * The candidate view
 * ------------------------------------------------------------------------- */

describe('toCodingCandidatePayload', () => {
  const version = {
    id: 'v-1',
    type: 'coding' as const,
    stemRich: 'Sum two integers.',
    payload: payload({ starterCode: { python3: '# your code here' } }),
    answerKey: key({
      referenceSolution: { language: 'python3', source: 'print(sum(map(int, input().split())))' },
    }),
    defaultMarks: 10,
    negativeMarks: 0,
  };

  it('shows the problem, the languages, the starter code, the limits and the examples', () => {
    const result = toCodingCandidatePayload(version as never);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.value.payload.languages).toEqual(['python3', 'cpp']);
    expect(result.value.payload.starterCode?.python3).toBe('# your code here');
    expect(result.value.payload.limits.timeSec).toBe(2);
    expect(result.value.payload.visibleTests).toHaveLength(1);
    expect(result.value.payload.visibleTests[0]?.expectedStdout).toBe('3\n');
  });

  it('carries NO hidden test and NO reference solution', () => {
    const result = toCodingCandidatePayload(version as never);
    if (!result.ok) throw new Error('expected ok');

    const serialised = JSON.stringify(result.value);
    for (const secret of ['hidden-1', 'hidden-2', '10 20', 'referenceSolution', 'print(sum']) {
      expect(serialised, `leaked ${secret}`).not.toContain(secret);
    }
  });

  it('drops a weight an author put on a visible test', () => {
    /**
     * How much an example is worth is marking information. The visible tests are
     * worked examples; the weights belong to the mark scheme.
     */
    const weighted = {
      ...version,
      payload: payload({ visibleTests: [{ ...VISIBLE[0]!, weight: 7 }] }),
    };
    const result = toCodingCandidatePayload(weighted as never);
    if (!result.ok) throw new Error('expected ok');
    expect(JSON.stringify(result.value)).not.toContain('weight');
  });

  it('drops anything else a bad import wrote into the payload', () => {
    const polluted = {
      ...version,
      payload: { ...payload(), hiddenTests: HIDDEN, secretNote: 'the answer is 42' } as never,
    };
    const result = toCodingCandidatePayload(polluted as never);
    if (!result.ok) throw new Error('expected ok');

    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('hiddenTests');
    expect(serialised).not.toContain('secretNote');
    expect(serialised).not.toContain('the answer is 42');
  });
});

/* ---------------------------------------------------------------------------
 * The response
 * ------------------------------------------------------------------------- */

describe('validateCodingResponse', () => {
  it('accepts a submission', () => {
    expect(validateCodingResponse({ language: 'python3', source: 'print(1)' })).toEqual({
      ok: true,
      value: { language: 'python3', source: 'print(1)' },
    });
  });

  it('reads an empty editor as unanswered', () => {
    expect(validateCodingResponse(null)).toEqual({ ok: true, value: null });
    expect(validateCodingResponse({ language: 'python3', source: '   ' })).toEqual({
      ok: true,
      value: null,
    });
    expect(validateCodingResponse({})).toEqual({ ok: true, value: null });
  });

  it('refuses an unknown language', () => {
    const result = validateCodingResponse({ language: 'malbolge', source: 'x' });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.path).toBe('value.language');
  });

  it('refuses source beyond the cap', () => {
    const result = validateCodingResponse({
      language: 'python3',
      source: 'x'.repeat(MAX_SOURCE_CHARS + 1),
    });
    expect(result.ok).toBe(false);
  });

  it('accepts SERVER-supplied test results, and refuses a malformed set', () => {
    const good = validateCodingResponse({
      language: 'python3',
      source: 'print(1)',
      testResults: [{ testId: 'hidden-1', hidden: true, passed: true, status: 'passed' }],
    });
    expect(good.ok).toBe(true);

    const contradictory = validateCodingResponse({
      language: 'python3',
      source: 'print(1)',
      testResults: [{ testId: 'hidden-1', hidden: true, passed: true, status: 'timeout' }],
    });
    expect(contradictory.ok).toBe(false);
  });
});

describe('validateTestResults', () => {
  it('refuses a result whose passed and status disagree', () => {
    const result = validateTestResults([
      { testId: 'a', hidden: false, passed: false, status: 'passed' },
    ]);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toMatch(/disagrees with passed/);
  });

  it('refuses an unknown status and a duplicated test id', () => {
    expect(
      validateTestResults([{ testId: 'a', hidden: false, passed: false, status: 'exploded' }]).ok,
    ).toBe(false);

    expect(
      validateTestResults([
        { testId: 'a', hidden: false, passed: true, status: 'passed' },
        { testId: 'a', hidden: false, passed: true, status: 'passed' },
      ]).ok,
    ).toBe(false);
  });

  it('keeps the timing figures when they are present', () => {
    const result = validateTestResults([
      { testId: 'a', hidden: true, passed: true, status: 'passed', timeMs: 12, memoryKb: 2048 },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value[0]).toMatchObject({ timeMs: 12, memoryKb: 2048 });
  });
});

/* ---------------------------------------------------------------------------
 * Scoring — the arithmetic
 * ------------------------------------------------------------------------- */

describe('scoreCoding', () => {
  const tests = [...VISIBLE, ...HIDDEN];

  it('scores the weighted fraction of tests passed', () => {
    const breakdown = scoreCoding({
      tests,
      results: results([
        ['example-1', false, true],
        ['hidden-1', true, true],
        ['hidden-2', true, false],
        ['hidden-3', true, true],
      ]),
      policy: policy('partial'),
    });

    expect(breakdown.passed).toBe(3);
    expect(breakdown.total).toBe(4);
    expect(breakdown.fraction).toBe(0.75);
    expect(breakdown.score).toBe(7.5);
    expect(breakdown.missing).toEqual([]);
  });

  it('counts the VISIBLE tests too', () => {
    // An author who wanted an example not to count would have made it hidden.
    const breakdown = scoreCoding({
      tests,
      results: results([
        ['example-1', false, false],
        ['hidden-1', true, true],
        ['hidden-2', true, true],
        ['hidden-3', true, true],
      ]),
      policy: policy('partial'),
    });
    expect(breakdown.fraction).toBe(0.75);
  });

  it('honours weights', () => {
    const weighted: CodeTest[] = [
      { id: 'a', stdin: '', expectedStdout: '', weight: 1 },
      { id: 'b', stdin: '', expectedStdout: '', weight: 3 },
    ];

    expect(
      scoreCoding({
        tests: weighted,
        results: results([
          ['a', true, true],
          ['b', true, false],
        ]),
        policy: policy('partial'),
      }).fraction,
    ).toBe(0.25);

    expect(
      scoreCoding({
        tests: weighted,
        results: results([
          ['a', true, false],
          ['b', true, true],
        ]),
        policy: policy('partial'),
      }).fraction,
    ).toBe(0.75);
  });

  it('treats a MISSING result as a failed test and names it', () => {
    /**
     * A crashed run must not score full marks on the tests it never reached.
     * Excluding missing tests from the denominator is exactly how that happens.
     */
    const breakdown = scoreCoding({
      tests,
      results: results([['example-1', false, true]]),
      policy: policy('partial'),
    });

    expect(breakdown.fraction).toBe(0.25);
    expect(breakdown.missing).toEqual(['hidden-1', 'hidden-2', 'hidden-3']);
  });

  it('ignores a result for a test that is not on the paper', () => {
    const breakdown = scoreCoding({
      tests: VISIBLE,
      results: results([
        ['example-1', false, true],
        ['not-a-test', true, true],
      ]),
      policy: policy('partial'),
    });
    expect(breakdown.fraction).toBe(1);
    expect(breakdown.total).toBe(1);
  });

  it('scores ZERO when there are no tests at all', () => {
    // 0/0 is the shape of a broken import, and it must not pay out.
    const breakdown = scoreCoding({ tests: [], results: [], policy: policy('partial') });
    expect(breakdown.score).toBe(0);
    expect(breakdown.fraction).toBe(0);
  });

  it('is all-or-nothing under partialCredit: none', () => {
    const nearly = results([
      ['example-1', false, true],
      ['hidden-1', true, true],
      ['hidden-2', true, true],
      ['hidden-3', true, false],
    ]);
    expect(scoreCoding({ tests, results: nearly, policy: policy('none') }).score).toBe(0);

    const all = results([
      ['example-1', false, true],
      ['hidden-1', true, true],
      ['hidden-2', true, true],
      ['hidden-3', true, true],
    ]);
    expect(scoreCoding({ tests, results: all, policy: policy('none') }).score).toBe(10);
  });

  it('treats partial_with_penalty as plain partial — there is nothing to penalise', () => {
    const half = results([
      ['example-1', false, true],
      ['hidden-1', true, true],
      ['hidden-2', true, false],
      ['hidden-3', true, false],
    ]);
    expect(scoreCoding({ tests, results: half, policy: policy('partial_with_penalty') }).score).toBe(
      scoreCoding({ tests, results: half, policy: policy('partial') }).score,
    );
    expect(
      scoreCoding({ tests, results: results([]), policy: policy('partial_with_penalty') }).score,
    ).toBe(0);
  });

  it('rounds to three decimals', () => {
    const three: CodeTest[] = [
      { id: 'a', stdin: '', expectedStdout: '' },
      { id: 'b', stdin: '', expectedStdout: '' },
      { id: 'c', stdin: '', expectedStdout: '' },
    ];
    const breakdown = scoreCoding({
      tests: three,
      results: results([
        ['a', true, true],
        ['b', true, false],
        ['c', true, false],
      ]),
      policy: { maxMarks: 10, negativeMarks: 0, partialCredit: 'partial' },
    });
    expect(breakdown.score).toBe(3.333);
  });

  it('scores a timeout as a failure, not as an error', () => {
    const breakdown = scoreCoding({
      tests: VISIBLE,
      results: [{ testId: 'example-1', hidden: false, passed: false, status: 'timeout' }],
      policy: policy('partial'),
    });
    expect(breakdown.score).toBe(0);
    expect(breakdown.passed).toBe(0);
  });
});

describe('gradeCoding', () => {
  it('scores zero for an unanswered item', () => {
    expect(gradeCoding(null, key(), policy())).toBe(0);
  });

  it('scores zero when no tests were run', () => {
    expect(gradeCoding({ language: 'python3', source: 'print(1)' }, key(), policy(), payload())).toBe(
      0,
    );
  });

  it('grades over visible AND hidden tests together', () => {
    const score = gradeCoding(
      {
        language: 'python3',
        source: 'print(1)',
        testResults: results([
          ['example-1', false, true],
          ['hidden-1', true, true],
          ['hidden-2', true, true],
          ['hidden-3', true, true],
        ]),
      },
      key(),
      policy('partial'),
      payload(),
    );
    expect(score).toBe(10);
  });

  it('is not a manual type', () => {
    /**
     * The marks come from a machine — just not from this one. `manual: true`
     * would park every coding item in the human marking queue.
     */
    expect(codingHandler.manual).toBe(false);
    expect(codingHandler.key).toBe('coding');
  });
});
