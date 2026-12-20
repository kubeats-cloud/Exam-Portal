import { describe, expect, it } from 'vitest';
import {
  DEFAULT_NORMALIZATION,
  MAX_BLANK_RESPONSE,
  MAX_PATTERN_LENGTH,
  blankIsCorrect,
  blankMarker,
  blankMarkersIn,
  blankPatternMatches,
  fillInBlankHandler,
  gradeFillInBlank,
  normaliseBlankText,
  screenBlankPattern,
  splitStemByBlanks,
  toFillInBlankCandidatePayload,
  validateFillInBlankDefinition,
  validateFillInBlankPayload,
  validateFillInBlankResponse,
} from '../fill-in-blank';
import type {
  BlankNormalization,
  FillInBlankKey,
  FillInBlankPayload,
  ScoringPolicy,
} from '../../types';

/* ---------------------------------------------------------------------------
 * Fixtures
 * ------------------------------------------------------------------------- */

const LOOSE: BlankNormalization = { trim: true, caseSensitive: false, collapseSpaces: true };
const STRICT: BlankNormalization = { trim: false, caseSensitive: true, collapseSpaces: false };

function blank(id: string, rules: BlankNormalization = LOOSE, weight = 1) {
  return { id, weight, normalization: rules };
}

const STEM = 'The capital of France is [[1]], and its currency is the [[2]].';

const PAYLOAD: FillInBlankPayload = {
  blanks: [blank('b1'), blank('b2')],
};

const KEY: FillInBlankKey = {
  blanks: [
    { id: 'b1', accepted: ['Paris'] },
    { id: 'b2', accepted: ['euro', 'EUR'] },
  ],
};

function definition(over: Partial<Record<string, unknown>> = {}) {
  return {
    type: 'fill_in_blank' as const,
    stemRich: STEM,
    payload: PAYLOAD,
    answerKey: KEY,
    defaultMarks: 4,
    negativeMarks: 1,
    ...over,
  };
}

function policy(
  partialCredit: ScoringPolicy['partialCredit'],
  maxMarks = 4,
  negativeMarks = 1,
): ScoringPolicy {
  return { maxMarks, negativeMarks, partialCredit };
}

/** Grades a typed answer against the two-blank fixture. */
function score(
  typed: Record<string, string>,
  partialCredit: ScoringPolicy['partialCredit'] = 'partial',
  payload: FillInBlankPayload = PAYLOAD,
  key: FillInBlankKey = KEY,
): number {
  const value = validateFillInBlankResponse({ blanks: typed });
  if (!value.ok) throw new Error(`fixture response did not validate: ${value.errors[0]?.message}`);
  return gradeFillInBlank(value.value, key, policy(partialCredit), payload);
}

/* ---------------------------------------------------------------------------
 * The stem
 * ------------------------------------------------------------------------- */

describe('splitStemByBlanks', () => {
  it('splits a sentence into text and ordered blanks', () => {
    expect(splitStemByBlanks('A [[1]] B [[2]] C')).toEqual([
      { kind: 'text', text: 'A ' },
      { kind: 'blank', index: 1 },
      { kind: 'text', text: ' B ' },
      { kind: 'blank', index: 2 },
      { kind: 'text', text: ' C' },
    ]);
  });

  it('handles a blank at the very start and the very end', () => {
    expect(splitStemByBlanks('[[1]] middle [[2]]')).toEqual([
      { kind: 'blank', index: 1 },
      { kind: 'text', text: ' middle ' },
      { kind: 'blank', index: 2 },
    ]);
  });

  it('returns a stem with no markers unchanged', () => {
    expect(splitStemByBlanks('no gaps here')).toEqual([{ kind: 'text', text: 'no gaps here' }]);
  });

  it('is stable across repeated calls on the same string', () => {
    // A module-level /g regex would carry lastIndex and make the second call
    // return nothing. This is the test that keeps the RegExp construction local.
    const stem = 'A [[1]] B';
    expect(splitStemByBlanks(stem)).toEqual(splitStemByBlanks(stem));
    expect(blankMarkersIn(stem)).toEqual([1]);
    expect(blankMarkersIn(stem)).toEqual([1]);
  });

  it('ignores things that only look like markers', () => {
    expect(blankMarkersIn('[[a]] [1] [[]] [[ 1 ]]')).toEqual([]);
  });

  it('blankMarker round-trips', () => {
    expect(blankMarkersIn(`x ${blankMarker(7)} y`)).toEqual([7]);
  });
});

/* ---------------------------------------------------------------------------
 * Normalisation — the edges
 * ------------------------------------------------------------------------- */

describe('normaliseBlankText', () => {
  it('lower-cases when the blank is case-insensitive', () => {
    expect(normaliseBlankText('PaRiS', LOOSE)).toBe('paris');
  });

  it('leaves case alone when the blank is case-sensitive', () => {
    expect(normaliseBlankText('PaRiS', { ...STRICT, trim: true })).toBe('PaRiS');
  });

  it('trims leading and trailing whitespace', () => {
    expect(normaliseBlankText('   Paris   ', LOOSE)).toBe('paris');
  });

  it('keeps surrounding whitespace when trim is off', () => {
    expect(normaliseBlankText(' Paris ', { ...STRICT, collapseSpaces: false })).toBe(' Paris ');
  });

  it('collapses internal runs of whitespace', () => {
    expect(normaliseBlankText('New     York', LOOSE)).toBe('new york');
  });

  it('collapses tabs and newlines, not just spaces', () => {
    expect(normaliseBlankText('New\t\n  York', LOOSE)).toBe('new york');
  });

  it('keeps internal whitespace when collapseSpaces is off', () => {
    expect(normaliseBlankText('New  York', { trim: true, caseSensitive: true, collapseSpaces: false })).toBe(
      'New  York',
    );
  });

  it('collapses a non-breaking space, which a paste from a word processor leaves', () => {
    // The literal below holds a real U+00A0, which is invisible in a source
    // file — so the assertion on the next line is the guard: if an editor or
    // a merge ever normalises it to an ordinary space, this test fails loudly
    // instead of quietly becoming a test of something already covered above.
    const pasted = 'New York';
    expect(pasted).not.toBe('New York');
    expect(normaliseBlankText(pasted, LOOSE)).toBe('new york');
  });

  it('treats a non-breaking space as whitespace when trimming too', () => {
    expect(normaliseBlankText(' Paris ', LOOSE)).toBe('paris');
  });

  it('reduces whitespace-only input to the empty string, which reads as unanswered', () => {
    expect(normaliseBlankText('    ', LOOSE)).toBe('');
    expect(normaliseBlankText('\t\n', LOOSE)).toBe('');
  });

  it('normalises composed and decomposed Unicode to the same answer', () => {
    // "café" typed on a Mac vs pasted from a PDF.
    const composed = 'café';
    const decomposed = 'café';
    expect(composed).not.toBe(decomposed);
    expect(normaliseBlankText(composed, LOOSE)).toBe(normaliseBlankText(decomposed, LOOSE));
  });

  it('collapse runs before trim, so a whitespace-only string still empties', () => {
    expect(normaliseBlankText('   \t  ', { trim: true, caseSensitive: true, collapseSpaces: true })).toBe(
      '',
    );
  });
});

describe('blankIsCorrect', () => {
  const answer = { id: 'b1', accepted: ['Paris', 'Paris, France'] };

  it('accepts an exact match', () => {
    expect(blankIsCorrect('Paris', answer, LOOSE)).toBe(true);
  });

  it('accepts a differently-cased match on a case-insensitive blank', () => {
    expect(blankIsCorrect('pARIS', answer, LOOSE)).toBe(true);
  });

  it('refuses a differently-cased match on a case-sensitive blank', () => {
    expect(blankIsCorrect('paris', answer, { ...LOOSE, caseSensitive: true })).toBe(false);
  });

  it('accepts any of several accepted answers', () => {
    expect(blankIsCorrect('  paris,   france ', answer, LOOSE)).toBe(true);
  });

  it('refuses an empty or whitespace-only answer', () => {
    expect(blankIsCorrect('', answer, LOOSE)).toBe(false);
    expect(blankIsCorrect('   ', answer, LOOSE)).toBe(false);
  });

  it('refuses a near miss', () => {
    expect(blankIsCorrect('Parris', answer, LOOSE)).toBe(false);
  });

  it('refuses a substring and a superstring', () => {
    expect(blankIsCorrect('Par', answer, LOOSE)).toBe(false);
    expect(blankIsCorrect('Paris France Europe', answer, LOOSE)).toBe(false);
  });

  it('accepts a regex alternative when the list does not match', () => {
    const withPattern = { id: 'b1', accepted: ['colour'], pattern: 'colou?r' };
    expect(blankIsCorrect('color', withPattern, LOOSE)).toBe(true);
    expect(blankIsCorrect('colour', withPattern, LOOSE)).toBe(true);
    expect(blankIsCorrect('colours', withPattern, LOOSE)).toBe(false);
  });

  it('accepts a blank whose only answer is a pattern', () => {
    const patternOnly = { id: 'b1', accepted: [], pattern: '[0-9]{4}' };
    expect(blankIsCorrect('1789', patternOnly, LOOSE)).toBe(true);
    expect(blankIsCorrect('178', patternOnly, LOOSE)).toBe(false);
  });
});

/* ---------------------------------------------------------------------------
 * Patterns — anchoring and the safety screen
 * ------------------------------------------------------------------------- */

describe('blankPatternMatches', () => {
  it('anchors the pattern, so a substring does not match', () => {
    expect(blankPatternMatches('cat', 'cat', LOOSE)).toBe(true);
    expect(blankPatternMatches('cat', 'concatenate', LOOSE)).toBe(false);
  });

  it('honours case sensitivity from the blank, not from the pattern', () => {
    expect(blankPatternMatches('Paris', 'paris', LOOSE)).toBe(true);
    expect(blankPatternMatches('Paris', 'paris', { ...LOOSE, caseSensitive: true })).toBe(false);
  });

  it('refuses an over-long input rather than matching it', () => {
    const long = 'a'.repeat(MAX_BLANK_RESPONSE + 1);
    expect(blankPatternMatches('a*', long, LOOSE)).toBe(false);
  });

  it('returns false rather than throwing on a malformed pattern', () => {
    // A key that somehow reached the database malformed marks the answer wrong;
    // it must not abort the grading of the whole paper.
    expect(blankPatternMatches('([unclosed', 'anything', LOOSE)).toBe(false);
  });
});

describe('screenBlankPattern', () => {
  it.each(['colou?r', '[0-9]{4}', '(cat|dog)', '\\d+', 'a{1,3}'])('accepts %s', (pattern) => {
    expect(screenBlankPattern(pattern).ok).toBe(true);
  });

  it.each([
    ['(a+)+', 'repeat a group that already repeats'],
    ['(\\d*)*', 'repeat a group that already repeats'],
    ['(x+|y)+', 'repeat a group that already repeats'],
  ])('refuses the catastrophic pattern %s', (pattern, fragment) => {
    const result = screenBlankPattern(pattern);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toContain(fragment);
  });

  it('refuses a backreference', () => {
    const result = screenBlankPattern('(a)\\1');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toContain('backreference');
  });

  it('refuses look-behind', () => {
    expect(screenBlankPattern('(?<=x)y').ok).toBe(false);
  });

  it('refuses a pattern that does not compile', () => {
    const result = screenBlankPattern('([unclosed');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.message).toContain('valid regular expression');
  });

  it('refuses an over-long pattern', () => {
    expect(screenBlankPattern('a'.repeat(MAX_PATTERN_LENGTH + 1)).ok).toBe(false);
  });

  it('refuses an empty pattern', () => {
    expect(screenBlankPattern('   ').ok).toBe(false);
  });

  it('accepts exactly what blankPatternMatches will compile', () => {
    // A pattern that screens clean must never throw at grading time.
    for (const pattern of ['colou?r', '[0-9]{4}', '(cat|dog)']) {
      expect(screenBlankPattern(pattern).ok).toBe(true);
      expect(() => blankPatternMatches(pattern, 'x', LOOSE)).not.toThrow();
    }
  });
});

/* ---------------------------------------------------------------------------
 * Definition validation
 * ------------------------------------------------------------------------- */

describe('validateFillInBlankDefinition', () => {
  it('accepts a well-formed two-blank item', () => {
    expect(validateFillInBlankDefinition(definition() as never).ok).toBe(true);
  });

  it('accepts a single-blank item', () => {
    const result = validateFillInBlankDefinition(
      definition({
        stemRich: 'The capital of France is [[1]].',
        payload: { blanks: [blank('b1')] },
        answerKey: { blanks: [{ id: 'b1', accepted: ['Paris'] }] },
      }) as never,
    );
    expect(result.ok).toBe(true);
  });

  it('refuses an empty stem', () => {
    expect(validateFillInBlankDefinition(definition({ stemRich: '  ' }) as never).ok).toBe(false);
  });

  it('refuses a stem missing one of its markers', () => {
    const result = validateFillInBlankDefinition(
      definition({ stemRich: 'The capital of France is [[1]].' }) as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.message.includes('[[2]]'))).toBe(true);
  });

  it('refuses a stem that repeats a marker', () => {
    const result = validateFillInBlankDefinition(
      definition({ stemRich: '[[1]] and [[1]] and [[2]]' }) as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.code === 'duplicate')).toBe(true);
  });

  it('refuses a marker beyond the number of blanks', () => {
    const result = validateFillInBlankDefinition(
      definition({ stemRich: '[[1]] [[2]] [[3]]' }) as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.some((e) => e.message.includes('[[3]]'))).toBe(true);
  });

  it('refuses a blank with no accepted answers and no pattern', () => {
    const result = validateFillInBlankDefinition(
      definition({
        answerKey: { blanks: [{ id: 'b1', accepted: ['Paris'] }, { id: 'b2', accepted: [] }] },
      }) as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.message.includes('can never be answered correctly'))).toBe(
        true,
      );
    }
  });

  it('accepts a blank whose only answer is a pattern', () => {
    const result = validateFillInBlankDefinition(
      definition({
        answerKey: {
          blanks: [
            { id: 'b1', accepted: ['Paris'] },
            { id: 'b2', accepted: [], pattern: 'eur[o]?' },
          ],
        },
      }) as never,
    );
    expect(result.ok).toBe(true);
  });

  it('refuses an answer key entry for a blank that does not exist', () => {
    const result = validateFillInBlankDefinition(
      definition({
        answerKey: {
          blanks: [
            { id: 'b1', accepted: ['Paris'] },
            { id: 'nope', accepted: ['euro'] },
          ],
        },
      }) as never,
    );
    expect(result.ok).toBe(false);
  });

  it('refuses a blank with no key entry', () => {
    const result = validateFillInBlankDefinition(
      definition({ answerKey: { blanks: [{ id: 'b1', accepted: ['Paris'] }] } }) as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors.some((e) => e.message.includes('no accepted answers'))).toBe(true);
    }
  });

  it('refuses two accepted answers that normalise to the same string', () => {
    // 'Paris' and 'paris' on a case-insensitive blank: not an error in grading,
    // but a sign the author believed the blank was case-sensitive.
    const result = validateFillInBlankDefinition(
      definition({
        answerKey: {
          blanks: [
            { id: 'b1', accepted: ['Paris', 'paris'] },
            { id: 'b2', accepted: ['euro'] },
          ],
        },
      }) as never,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.code).toBe('duplicate');
  });

  it('allows that same pair on a CASE-SENSITIVE blank', () => {
    const result = validateFillInBlankDefinition(
      definition({
        payload: { blanks: [blank('b1', { ...LOOSE, caseSensitive: true }), blank('b2')] },
        answerKey: {
          blanks: [
            { id: 'b1', accepted: ['Paris', 'paris'] },
            { id: 'b2', accepted: ['euro'] },
          ],
        },
      }) as never,
    );
    expect(result.ok).toBe(true);
  });

  it('refuses a dangerous pattern in the answer key', () => {
    const result = validateFillInBlankDefinition(
      definition({
        answerKey: {
          blanks: [
            { id: 'b1', accepted: ['Paris'] },
            { id: 'b2', accepted: ['euro'], pattern: '(a+)+' },
          ],
        },
      }) as never,
    );
    expect(result.ok).toBe(false);
  });

  it('refuses a weight of zero or less', () => {
    expect(
      validateFillInBlankDefinition(
        definition({ payload: { blanks: [blank('b1', LOOSE, 0), blank('b2')] } }) as never,
      ).ok,
    ).toBe(false);
  });

  it('refuses duplicate blank ids', () => {
    const result = validateFillInBlankPayload({ blanks: [blank('b1'), blank('b1')] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]?.code).toBe('duplicate');
  });

  it('refuses zero blanks', () => {
    expect(validateFillInBlankPayload({ blanks: [] }).ok).toBe(false);
  });

  it('refuses marks of zero', () => {
    expect(validateFillInBlankDefinition(definition({ defaultMarks: 0 }) as never).ok).toBe(false);
  });
});

/* ---------------------------------------------------------------------------
 * The candidate view
 * ------------------------------------------------------------------------- */

describe('toFillInBlankCandidatePayload', () => {
  const version = { id: 'v1', ...definition() };

  it('carries the stem with its markers, and the blanks', () => {
    const result = toFillInBlankCandidatePayload(version as never);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.stemRich).toBe(STEM);
    expect(result.value.payload.blanks.map((b) => b.id)).toEqual(['b1', 'b2']);
  });

  it('carries the normalisation, which is guidance and not a secret', () => {
    const result = toFillInBlankCandidatePayload(version as never);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.blanks[0]?.normalization).toEqual(LOOSE);
  });

  it('never carries an accepted answer', () => {
    const result = toFillInBlankCandidatePayload(version as never);
    if (!result.ok) throw new Error('expected ok');
    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('Paris');
    expect(serialised).not.toContain('accepted');
    expect(serialised).not.toContain('answerKey');
  });
});

/* ---------------------------------------------------------------------------
 * Response validation
 * ------------------------------------------------------------------------- */

describe('validateFillInBlankResponse', () => {
  it('reads null and undefined as unanswered', () => {
    expect(validateFillInBlankResponse(null)).toEqual({ ok: true, value: null });
    expect(validateFillInBlankResponse(undefined)).toEqual({ ok: true, value: null });
  });

  it('reads an all-empty set of blanks as unanswered', () => {
    expect(validateFillInBlankResponse({ blanks: { b1: '', b2: '  ' } })).toEqual({
      ok: true,
      value: null,
    });
  });

  it('keeps a partially filled answer', () => {
    const result = validateFillInBlankResponse({ blanks: { b1: 'Paris', b2: '' } });
    expect(result).toEqual({ ok: true, value: { blanks: { b1: 'Paris', b2: '' } } });
  });

  it('refuses a non-string answer', () => {
    expect(validateFillInBlankResponse({ blanks: { b1: 42 } }).ok).toBe(false);
  });

  it('refuses an array', () => {
    expect(validateFillInBlankResponse([]).ok).toBe(false);
  });

  it('refuses an over-long answer', () => {
    const long = 'a'.repeat(MAX_BLANK_RESPONSE + 1);
    expect(validateFillInBlankResponse({ blanks: { b1: long } }).ok).toBe(false);
  });

  it('accepts an answer exactly at the limit', () => {
    const atLimit = 'a'.repeat(MAX_BLANK_RESPONSE);
    expect(validateFillInBlankResponse({ blanks: { b1: atLimit } }).ok).toBe(true);
  });
});

/* ---------------------------------------------------------------------------
 * Scoring
 * ------------------------------------------------------------------------- */

describe('gradeFillInBlank', () => {
  it('scores 0 for an unanswered item, never a penalty', () => {
    for (const mode of ['none', 'partial', 'partial_with_penalty'] as const) {
      expect(gradeFillInBlank(null, KEY, policy(mode), PAYLOAD)).toBe(0);
      expect(score({ b1: '', b2: '' }, mode)).toBe(0);
      expect(score({ b1: '   ', b2: '\t' }, mode)).toBe(0);
    }
  });

  it('awards full marks when every blank is right', () => {
    expect(score({ b1: 'Paris', b2: 'euro' }, 'none')).toBe(4);
    expect(score({ b1: 'Paris', b2: 'euro' }, 'partial')).toBe(4);
    expect(score({ b1: 'Paris', b2: 'euro' }, 'partial_with_penalty')).toBe(4);
  });

  it('awards full marks through normalisation', () => {
    expect(score({ b1: '  pArIs  ', b2: 'EUR' }, 'partial')).toBe(4);
  });

  describe('all-or-nothing', () => {
    it('penalises a half-right answer', () => {
      expect(score({ b1: 'Paris', b2: 'dollar' }, 'none')).toBe(-1);
    });

    it('penalises a half-ANSWERED answer', () => {
      // One blank right, one left empty: not every blank is right, so under
      // all-or-nothing this is wrong — but the candidate did answer, so it is
      // the penalty rather than the unanswered 0.
      expect(score({ b1: 'Paris', b2: '' }, 'none')).toBe(-1);
    });
  });

  describe('partial', () => {
    it('gives the fraction of blanks correct', () => {
      expect(score({ b1: 'Paris', b2: 'dollar' }, 'partial')).toBe(2);
      expect(score({ b1: 'Paris', b2: '' }, 'partial')).toBe(2);
      expect(score({ b1: 'London', b2: 'dollar' }, 'partial')).toBe(0);
    });

    it('never penalises, however wrong', () => {
      expect(score({ b1: 'London', b2: 'dollar' }, 'partial')).toBeGreaterThanOrEqual(0);
    });

    it('respects per-blank weights', () => {
      const weighted: FillInBlankPayload = { blanks: [blank('b1', LOOSE, 3), blank('b2', LOOSE, 1)] };
      // b1 is three quarters of the item.
      expect(score({ b1: 'Paris', b2: 'dollar' }, 'partial', weighted)).toBe(3);
      expect(score({ b1: 'London', b2: 'euro' }, 'partial', weighted)).toBe(1);
    });
  });

  describe('partial_with_penalty', () => {
    it('credits the right blanks and penalises the wrong ones', () => {
      // half right, half wrong: 4 × 0.5 − 1 × 0.5
      expect(score({ b1: 'Paris', b2: 'dollar' }, 'partial_with_penalty')).toBe(1.5);
    });

    it('does not penalise a blank left empty', () => {
      // half right, nothing wrong: 4 × 0.5 − 0
      expect(score({ b1: 'Paris', b2: '' }, 'partial_with_penalty')).toBe(2);
    });

    it('scores exactly −negativeMarks when everything is wrong', () => {
      expect(score({ b1: 'London', b2: 'dollar' }, 'partial_with_penalty')).toBe(-1);
    });
  });

  it('scores 0 when the payload has no blanks, rather than awarding marks', () => {
    const value = validateFillInBlankResponse({ blanks: { b1: 'Paris' } });
    if (!value.ok) throw new Error('expected ok');
    expect(gradeFillInBlank(value.value, KEY, policy('partial'), { blanks: [] })).toBe(0);
  });

  it('marks a blank wrong when the key has no entry for it', () => {
    const value = validateFillInBlankResponse({ blanks: { b1: 'Paris', b2: 'euro' } });
    if (!value.ok) throw new Error('expected ok');
    const score = gradeFillInBlank(
      value.value,
      { blanks: [{ id: 'b1', accepted: ['Paris'] }] },
      policy('partial'),
      PAYLOAD,
    );
    expect(score).toBe(2);
  });

  it('ignores an answer for a blank the item does not have', () => {
    expect(score({ b1: 'Paris', b2: 'euro', ghost: 'anything' }, 'partial')).toBe(4);
  });

  it('grades a regex alternative', () => {
    const key: FillInBlankKey = {
      blanks: [
        { id: 'b1', accepted: ['Paris'] },
        { id: 'b2', accepted: ['euro'], pattern: 'eur[o0]s?' },
      ],
    };
    expect(score({ b1: 'Paris', b2: 'euros' }, 'partial', PAYLOAD, key)).toBe(4);
    expect(score({ b1: 'Paris', b2: 'pounds' }, 'partial', PAYLOAD, key)).toBe(2);
  });

  it('rounds to three decimals, like every other score in the engine', () => {
    const three: FillInBlankPayload = { blanks: [blank('b1'), blank('b2'), blank('b3')] };
    const key: FillInBlankKey = {
      blanks: [
        { id: 'b1', accepted: ['a'] },
        { id: 'b2', accepted: ['b'] },
        { id: 'b3', accepted: ['c'] },
      ],
    };
    // 1 of 3 correct × 1 mark = 0.333…
    const value = validateFillInBlankResponse({ blanks: { b1: 'a', b2: 'x', b3: 'y' } });
    if (!value.ok) throw new Error('expected ok');
    expect(gradeFillInBlank(value.value, key, policy('partial', 1, 0), three)).toBe(0.333);
  });
});

/* ---------------------------------------------------------------------------
 * The handler
 * ------------------------------------------------------------------------- */

describe('fillInBlankHandler', () => {
  it('is auto-marked', () => {
    expect(fillInBlankHandler.manual).toBe(false);
    expect(fillInBlankHandler.key).toBe('fill_in_blank');
  });

  it('grades through the handler with the payload supplied', () => {
    const version = { id: 'v1', ...definition() };
    const value = fillInBlankHandler.validateResponse({ blanks: { b1: 'paris', b2: 'eur' } });
    if (!value.ok) throw new Error('expected ok');
    expect(
      fillInBlankHandler.grade(value.value, KEY, policy('partial'), version.payload),
    ).toBe(4);
  });

  it('exposes the default normalisation an authoring form should start from', () => {
    expect(DEFAULT_NORMALIZATION).toEqual({
      trim: true,
      caseSensitive: false,
      collapseSpaces: true,
    });
  });
});

/* ---------------------------------------------------------------------------
 * QTI export
 * ------------------------------------------------------------------------- */

describe('fill_in_blank QTI export', () => {
  it('exports a single-blank item as a text entry with a mapping', () => {
    const version = {
      id: 'v1',
      type: 'fill_in_blank' as const,
      stemRich: 'The capital of France is [[1]].',
      payload: { blanks: [blank('b1')] },
      answerKey: { blanks: [{ id: 'b1', accepted: ['Paris', 'PARIS'] }] },
      defaultMarks: 4,
      negativeMarks: 0,
    };
    const result = fillInBlankHandler.toQtiExport?.(version as never);
    expect(result?.ok).toBe(true);
    if (!result?.ok) return;

    expect(result.value.interaction.kind).toBe('textEntry');
    // 'string', not 'float' — this is what tells a re-import it is text.
    expect(result.value.baseType).toBe('string');
    expect(result.value.responseProcessing).toBe('map_response');
    // Both spellings normalise to "paris": one mapEntry, not two.
    expect(result.value.mapping?.entries).toEqual([{ mapKey: 'paris', mappedValue: 4 }]);
  });

  it('REFUSES a multi-blank item, with the format’s reason', () => {
    const version = { id: 'v1', ...definition() };
    const result = fillInBlankHandler.toQtiExport?.(version as never);
    expect(result?.ok).toBe(false);
    if (result?.ok !== false) return;
    expect(result.errors[0]?.message).toContain('inline text-entry');
  });

  it('says in `lossy` that the pattern alternative is not carried', () => {
    const version = {
      id: 'v1',
      type: 'fill_in_blank' as const,
      stemRich: 'Spell it: [[1]].',
      payload: { blanks: [blank('b1')] },
      answerKey: { blanks: [{ id: 'b1', accepted: ['colour'], pattern: 'colou?r' }] },
      defaultMarks: 1,
      negativeMarks: 0,
    };
    const result = fillInBlankHandler.toQtiExport?.(version as never);
    if (result?.ok !== true) throw new Error('expected ok');
    expect(result.value.lossy.join(' ')).toContain('regular-expression');
  });

  it('refuses an item whose only answer is a pattern', () => {
    const version = {
      id: 'v1',
      type: 'fill_in_blank' as const,
      stemRich: 'A four-digit year: [[1]].',
      payload: { blanks: [blank('b1')] },
      answerKey: { blanks: [{ id: 'b1', accepted: [], pattern: '[0-9]{4}' }] },
      defaultMarks: 1,
      negativeMarks: 0,
    };
    const result = fillInBlankHandler.toQtiExport?.(version as never);
    expect(result?.ok).toBe(false);
  });
});
