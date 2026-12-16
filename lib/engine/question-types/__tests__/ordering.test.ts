import { describe, expect, it } from 'vitest';
import {
  gradeOrdering,
  orderingConcordance,
  orderingHandler,
  toOrderingCandidatePayload,
  validateOrderingDefinition,
  validateOrderingResponse,
  type OrderingDefinition,
  type OrderingVersion,
} from '../ordering';
import type { OrderingValue, PartialCreditPolicy, ScoringPolicy } from '../../types';

/**
 * ordering — the specification, as a table.
 *
 * Four items (stages of mitosis), correct order i1 → i2 → i3 → i4, so there are
 * 4 × 3 / 2 = 6 pairs. Each pair is worth a sixth of the item.
 */

const ITEMS = [
  { id: 'i1', text: 'Prophase' },
  { id: 'i2', text: 'Metaphase' },
  { id: 'i3', text: 'Anaphase' },
  { id: 'i4', text: 'Telophase' },
];

const KEY = { order: ['i1', 'i2', 'i3', 'i4'] };

function definition(overrides: Partial<OrderingDefinition> = {}): OrderingDefinition {
  return {
    type: 'ordering',
    stemRich: 'Put the stages of mitosis into order.',
    payload: { items: ITEMS },
    answerKey: KEY,
    defaultMarks: 6,
    negativeMarks: 3,
    ...overrides,
  };
}

function version(overrides: Partial<OrderingVersion> = {}): OrderingVersion {
  return { id: 'qv-ordering', ...definition(), ...overrides };
}

const policy = (
  partialCredit: PartialCreditPolicy,
  maxMarks = 6,
  negativeMarks = 3,
): ScoringPolicy => ({ maxMarks, negativeMarks, partialCredit });

const ordered = (...ids: string[]): OrderingValue => ({ order: ids });

describe('ordering · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validateOrderingDefinition(definition()).ok).toBe(true);
  });

  it('accepts the minimum of two items', () => {
    const result = validateOrderingDefinition(
      definition({
        payload: { items: ITEMS.slice(0, 2) },
        answerKey: { order: ['i1', 'i2'] },
      }),
    );
    expect(result.ok).toBe(true);
  });

  const invalid: Array<[string, Partial<OrderingDefinition>, string]> = [
    ['no stem', { stemRich: '' }, 'stemRich'],
    ['zero marks', { defaultMarks: 0 }, 'defaultMarks'],
    ['a negative penalty', { negativeMarks: -1 }, 'negativeMarks'],
    [
      'one item',
      { payload: { items: [ITEMS[0]!] }, answerKey: { order: ['i1'] } },
      'payload.items',
    ],
    [
      'a duplicated item id',
      {
        payload: { items: [...ITEMS.slice(0, 3), { id: 'i1', text: 'Interphase' }] },
      },
      'payload.items.3.id',
    ],
    ['no key', { answerKey: {} as never }, 'answerKey.order'],
    ['a key that is not an array', { answerKey: { order: 'i1,i2' } as never }, 'answerKey.order'],
    ['an incomplete key', { answerKey: { order: ['i1', 'i2', 'i3'] } }, 'answerKey.order'],
    [
      'a key naming an unknown item',
      { answerKey: { order: ['i1', 'i2', 'i3', 'iZ'] } },
      'answerKey.order.3',
    ],
    [
      'a key repeating an item',
      { answerKey: { order: ['i1', 'i2', 'i3', 'i3'] } },
      'answerKey.order.3',
    ],
    [
      'an image with no alt text',
      {
        payload: {
          items: ITEMS,
          media: { stem: { assetId: '11111111-2222-3333-4444-555555555555', alt: ' ' } },
        },
      },
      'payload.media.stem.alt',
    ],
    [
      'an image with a malformed asset id',
      {
        payload: {
          items: ITEMS,
          media: { stem: { assetId: 'not-a-uuid', alt: 'A micrograph.' } },
        },
      },
      'payload.media.stem.assetId',
    ],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, expectedPath) => {
    const result = validateOrderingDefinition(definition(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(expectedPath);
  });
});

describe('ordering · toCandidatePayload', () => {
  it('never includes the answer key', () => {
    const result = toOrderingCandidatePayload(version(), { seed: '42', shuffle: true });
    if (!result.ok) throw new Error('expected ok');
    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('answerKey');
    expect(serialised).not.toContain('"order"');
  });

  it('keeps the authored order when no presentation is given', () => {
    const result = toOrderingCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.items.map((i) => i.id)).toEqual(['i1', 'i2', 'i3', 'i4']);
  });

  it('shuffles the presented order from the attempt seed', () => {
    const result = toOrderingCandidatePayload(version(), { seed: '123456789', shuffle: true });
    if (!result.ok) throw new Error('expected ok');
    const ids = result.value.payload.items.map((i) => i.id);
    expect([...ids].sort()).toEqual(['i1', 'i2', 'i3', 'i4']);
    expect(ids.join()).not.toBe('i1,i2,i3,i4');
  });

  it('is reproducible from the seed alone', () => {
    const a = toOrderingCandidatePayload(version(), { seed: '9', shuffle: true });
    const b = toOrderingCandidatePayload(version(), { seed: '9', shuffle: true });
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(JSON.stringify(a.value)).toBe(JSON.stringify(b.value));
  });

  it('gives a different question on the same paper a different order', () => {
    const a = toOrderingCandidatePayload(version({ id: 'qv-a' }), { seed: '9', shuffle: true });
    const b = toOrderingCandidatePayload(version({ id: 'qv-b' }), { seed: '9', shuffle: true });
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.value.payload.items.map((i) => i.id)).not.toEqual(
      b.value.payload.items.map((i) => i.id),
    );
  });

  it('refuses a payload it cannot read', () => {
    expect(toOrderingCandidatePayload(version({ payload: {} as never })).ok).toBe(false);
  });
});

describe('ordering · validateResponse', () => {
  const cases: Array<[string, unknown, OrderingValue | 'invalid']> = [
    ['null', null, null],
    ['an empty order as unanswered', { order: [] }, null],
    ['a cleared order as unanswered', { order: null }, null],
    ['a full sequence', { order: ['i2', 'i1', 'i4', 'i3'] }, ordered('i2', 'i1', 'i4', 'i3')],
    ['a partial sequence', { order: ['i2', 'i1'] }, ordered('i2', 'i1')],
    ['a non-array', { order: 'i1,i2' }, 'invalid'],
    ['a numeric entry', { order: ['i1', 2] }, 'invalid'],
    ['a repeated item', { order: ['i1', 'i1'] }, 'invalid'],
    ['a blank entry', { order: ['i1', ' '] }, 'invalid'],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    const result = validateOrderingResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });
});

/**
 * The metric, on its own.
 *
 * This is the part of the scheme an examiner has to be able to defend, so its
 * edges are tested directly rather than only through the marks they produce.
 */
describe('ordering · the concordance metric', () => {
  const correct = ['a', 'b', 'c', 'd'];

  it('counts the pairs of the correct sequence', () => {
    expect(orderingConcordance(correct, correct)).toEqual({
      concordant: 1,
      discordant: 0,
      pairs: 6,
    });
  });

  it('scores a fully reversed sequence at zero', () => {
    expect(orderingConcordance(['d', 'c', 'b', 'a'], correct)).toEqual({
      concordant: 0,
      discordant: 1,
      pairs: 6,
    });
  });

  it('costs exactly one pair for one adjacent swap, wherever it falls', () => {
    const first = orderingConcordance(['b', 'a', 'c', 'd'], correct);
    const last = orderingConcordance(['a', 'b', 'd', 'c'], correct);
    const middle = orderingConcordance(['a', 'c', 'b', 'd'], correct);
    expect(first.concordant).toBeCloseTo(5 / 6, 10);
    expect(last.concordant).toBeCloseTo(5 / 6, 10);
    expect(middle.concordant).toBeCloseTo(5 / 6, 10);
  });

  it('is generous to a correct sequence displaced as a whole', () => {
    // The candidate put the last item first; everything else keeps its order.
    // Absolute-position scoring would give this 0 of 4; it keeps 3 of 6 pairs.
    const moved = orderingConcordance(['d', 'a', 'b', 'c'], correct);
    expect(moved.concordant).toBeCloseTo(3 / 6, 10);
    expect(moved.discordant).toBeCloseTo(3 / 6, 10);
  });

  it('gives items the candidate never placed no credit and no penalty', () => {
    const half = orderingConcordance(['a', 'b'], correct);
    expect(half.concordant).toBeCloseTo(1 / 6, 10);
    expect(half.discordant).toBe(0);
    // Two of six pairs are decided; the remaining four are simply not answered.
    expect(half.concordant + half.discordant).toBeLessThan(1);
  });

  it('ignores ids the key does not contain', () => {
    expect(orderingConcordance(['a', 'zz', 'b'], correct).concordant).toBeCloseTo(1 / 6, 10);
  });

  it('has a single pair at two items, so there is no partial credit there', () => {
    expect(orderingConcordance(['x', 'y'], ['x', 'y'])).toEqual({
      concordant: 1,
      discordant: 0,
      pairs: 1,
    });
    expect(orderingConcordance(['y', 'x'], ['x', 'y'])).toEqual({
      concordant: 0,
      discordant: 1,
      pairs: 1,
    });
  });

  it('reports no pairs for a degenerate key', () => {
    expect(orderingConcordance(['x'], ['x'])).toEqual({ concordant: 0, discordant: 0, pairs: 0 });
  });
});

/**
 * The grading table. Correct order i1→i2→i3→i4, maxMarks 6, negativeMarks 3.
 * Six pairs, so each pair is worth exactly 1 mark under `partial` — which keeps
 * every row below a whole number and the scheme easy to check by hand.
 */
describe('ordering · grade', () => {
  const allOrNothing: Array<[string, OrderingValue, number]> = [
    ['unanswered → 0', null, 0],
    ['empty order → 0', ordered(), 0],
    ['the exact sequence → full marks', ordered('i1', 'i2', 'i3', 'i4'), 6],
    ['one adjacent swap → penalty', ordered('i2', 'i1', 'i3', 'i4'), -3],
    ['reversed → penalty', ordered('i4', 'i3', 'i2', 'i1'), -3],
    ['correct but incomplete → penalty', ordered('i1', 'i2', 'i3'), -3],
  ];

  it.each(allOrNothing)('all-or-nothing: %s', (_label, value, expected) => {
    expect(gradeOrdering(value, KEY, policy('none'))).toBe(expected);
  });

  const partial: Array<[string, OrderingValue, number]> = [
    ['unanswered → 0', null, 0],
    ['the exact sequence → full marks', ordered('i1', 'i2', 'i3', 'i4'), 6],
    ['one adjacent swap → 5 of 6 pairs', ordered('i2', 'i1', 'i3', 'i4'), 5],
    ['a swap at the far end → also 5', ordered('i1', 'i2', 'i4', 'i3'), 5],
    ['first item moved to the back → 3 of 6', ordered('i2', 'i3', 'i4', 'i1'), 3],
    ['last item moved to the front → 3 of 6', ordered('i4', 'i1', 'i2', 'i3'), 3],
    ['the ends exchanged → 1 of 6', ordered('i4', 'i2', 'i3', 'i1'), 1],
    ['reversed → 0, no penalty', ordered('i4', 'i3', 'i2', 'i1'), 0],
    ['correct but only the first two placed → 1 of 6', ordered('i1', 'i2'), 1],
    ['the first two placed the wrong way round → 0', ordered('i2', 'i1'), 0],
    ['a single item placed → 0 pairs decided → 0', ordered('i1'), 0],
  ];

  it.each(partial)('partial: %s', (_label, value, expected) => {
    expect(gradeOrdering(value, KEY, policy('partial'))).toBe(expected);
  });

  const partialPenalty: Array<[string, OrderingValue, number]> = [
    ['unanswered → 0, never penalised', null, 0],
    ['the exact sequence → full marks', ordered('i1', 'i2', 'i3', 'i4'), 6],
    // 6 × 5/6 − 3 × 1/6 = 5 − 0.5
    ['one adjacent swap → 4.5', ordered('i2', 'i1', 'i3', 'i4'), 4.5],
    // 6 × 3/6 − 3 × 3/6 = 3 − 1.5
    ['last item moved to the front → 1.5', ordered('i4', 'i1', 'i2', 'i3'), 1.5],
    // 6 × 0 − 3 × 1 = exactly the advertised penalty
    ['reversed → −3', ordered('i4', 'i3', 'i2', 'i1'), -3],
    // 6 × 1/6 − 0 : the four undecided pairs cost no marks
    ['correct but only the first two placed → 1', ordered('i1', 'i2'), 1],
    // 6 × 0 − 3 × 1/6
    ['the first two the wrong way round → −0.5', ordered('i2', 'i1'), -0.5],
  ];

  it.each(partialPenalty)('partial-with-penalty: %s', (_label, value, expected) => {
    expect(gradeOrdering(value, KEY, policy('partial_with_penalty'))).toBe(expected);
  });

  describe('the documented properties of the metric', () => {
    it('collapses to all-or-nothing at two items', () => {
      const two = { order: ['i1', 'i2'] };
      expect(gradeOrdering(ordered('i1', 'i2'), two, policy('partial', 4, 2))).toBe(4);
      expect(gradeOrdering(ordered('i2', 'i1'), two, policy('partial', 4, 2))).toBe(0);
    });

    it('awards about half marks to a middling permutation under partial', () => {
      // 'd a b c' keeps 3 of 6 pairs — the expected value of a random shuffle.
      expect(gradeOrdering(ordered('i4', 'i1', 'i2', 'i3'), KEY, policy('partial', 6, 3))).toBe(3);
    });

    it('cuts that in half again under partial-with-penalty', () => {
      expect(
        gradeOrdering(ordered('i4', 'i1', 'i2', 'i3'), KEY, policy('partial_with_penalty', 6, 3)),
      ).toBe(1.5);
    });

    it('rounds a recurring fraction to three decimals', () => {
      // 4 × 5/6 = 3.3333…
      expect(gradeOrdering(ordered('i2', 'i1', 'i3', 'i4'), KEY, policy('partial', 4, 1))).toBe(
        3.333,
      );
    });
  });

  it('awards full marks only for the exact sequence', () => {
    // Five items, one adjacent swap: 9 of 10 pairs, which must not round to full.
    const five = { order: ['a', 'b', 'c', 'd', 'e'] };
    const score = gradeOrdering(ordered('b', 'a', 'c', 'd', 'e'), five, policy('partial', 10, 5));
    expect(score).toBe(9);
    expect(score).toBeLessThan(10);
  });

  it('applies no penalty when negativeMarks is zero', () => {
    expect(gradeOrdering(ordered('i4', 'i3', 'i2', 'i1'), KEY, policy('none', 6, 0))).toBe(0);
    expect(
      gradeOrdering(ordered('i4', 'i3', 'i2', 'i1'), KEY, policy('partial_with_penalty', 6, 0)),
    ).toBe(0);
  });

  it('scores 0 against a degenerate key rather than dividing by zero', () => {
    expect(gradeOrdering(ordered('i1'), { order: ['i1'] }, policy('partial'))).toBe(0);
    expect(gradeOrdering(ordered('i1'), { order: [] }, policy('none'))).toBe(0);
  });

  it('does not mutate its inputs', () => {
    const value = ordered('i2', 'i1', 'i3', 'i4');
    const keyCopy = { order: [...KEY.order] };
    gradeOrdering(value, keyCopy, policy('partial'));
    expect(value).toEqual(ordered('i2', 'i1', 'i3', 'i4'));
    expect(keyCopy.order).toEqual(['i1', 'i2', 'i3', 'i4']);
  });
});

describe('ordering · handler', () => {
  it('registers under the right key', () => {
    expect(orderingHandler.key).toBe('ordering');
  });
});
