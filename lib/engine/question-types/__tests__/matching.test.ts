import { describe, expect, it } from 'vitest';
import {
  gradeMatching,
  matchingHandler,
  toMatchingCandidatePayload,
  validateMatchingDefinition,
  validateMatchingResponse,
  type MatchingDefinition,
  type MatchingVersion,
} from '../matching';
import type { MatchingValue, PartialCreditPolicy, ScoringPolicy } from '../../types';

/**
 * matching — the specification, as a table.
 *
 * Four prompts (capital cities), five targets (one unused distractor), 4 marks,
 * 2 negative unless a row says otherwise.
 */

const PROMPTS = [
  { id: 'p1', text: 'India' },
  { id: 'p2', text: 'Japan' },
  { id: 'p3', text: 'Kenya' },
  { id: 'p4', text: 'Peru' },
];

const TARGETS = [
  { id: 't1', text: 'New Delhi' },
  { id: 't2', text: 'Tokyo' },
  { id: 't3', text: 'Nairobi' },
  { id: 't4', text: 'Lima' },
  { id: 't5', text: 'Bogotá' },
];

const KEY = {
  pairs: [
    { promptId: 'p1', targetId: 't1' },
    { promptId: 'p2', targetId: 't2' },
    { promptId: 'p3', targetId: 't3' },
    { promptId: 'p4', targetId: 't4' },
  ],
};

function definition(overrides: Partial<MatchingDefinition> = {}): MatchingDefinition {
  return {
    type: 'matching',
    stemRich: 'Match each country to its capital.',
    payload: { prompts: PROMPTS, targets: TARGETS },
    answerKey: KEY,
    defaultMarks: 4,
    negativeMarks: 2,
    ...overrides,
  };
}

function version(overrides: Partial<MatchingVersion> = {}): MatchingVersion {
  return { id: 'qv-matching', ...definition(), ...overrides };
}

const policy = (
  partialCredit: PartialCreditPolicy,
  maxMarks = 4,
  negativeMarks = 2,
): ScoringPolicy => ({ maxMarks, negativeMarks, partialCredit });

/** `paired('p1:t1', 'p2:t3')` → a response value. */
const paired = (...pairs: string[]): MatchingValue => ({
  pairs: pairs.map((pair) => {
    const [promptId = '', targetId = ''] = pair.split(':');
    return { promptId, targetId };
  }),
});

describe('matching · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validateMatchingDefinition(definition()).ok).toBe(true);
  });

  it('accepts one target answering two prompts', () => {
    const result = validateMatchingDefinition(
      definition({
        answerKey: {
          pairs: [
            { promptId: 'p1', targetId: 't1' },
            { promptId: 'p2', targetId: 't1' },
            { promptId: 'p3', targetId: 't3' },
            { promptId: 'p4', targetId: 't4' },
          ],
        },
      }),
    );
    expect(result.ok).toBe(true);
  });

  it('accepts a stem image with alt text', () => {
    const result = validateMatchingDefinition(
      definition({
        payload: {
          prompts: PROMPTS,
          targets: TARGETS,
          media: {
            stem: { assetId: '11111111-2222-3333-4444-555555555555', alt: 'A political map.' },
          },
        },
      }),
    );
    expect(result.ok).toBe(true);
  });

  const invalid: Array<[string, Partial<MatchingDefinition>, string]> = [
    ['no stem', { stemRich: '  ' }, 'stemRich'],
    ['zero marks', { defaultMarks: 0 }, 'defaultMarks'],
    [
      'one prompt',
      { payload: { prompts: [PROMPTS[0]!], targets: TARGETS } },
      'payload.prompts',
    ],
    [
      'one target',
      { payload: { prompts: PROMPTS, targets: [TARGETS[0]!] } },
      'payload.targets',
    ],
    [
      'fewer targets than prompts',
      { payload: { prompts: PROMPTS, targets: TARGETS.slice(0, 3) } },
      'payload.targets',
    ],
    [
      'a duplicated prompt id',
      {
        payload: {
          prompts: [...PROMPTS.slice(0, 3), { id: 'p1', text: 'Nepal' }],
          targets: TARGETS,
        },
      },
      'payload.prompts.3.id',
    ],
    [
      'an id used on both sides',
      {
        payload: {
          prompts: PROMPTS,
          targets: [...TARGETS.slice(0, 4), { id: 'p1', text: 'Bogotá' }],
        },
      },
      'payload.targets',
    ],
    [
      'a blank prompt text',
      {
        payload: {
          prompts: [{ id: 'p1', text: '' }, ...PROMPTS.slice(1)],
          targets: TARGETS,
        },
      },
      'payload.prompts.0.text',
    ],
    ['a key that is not an array', { answerKey: { pairs: 'p1:t1' } as never }, 'answerKey.pairs'],
    [
      'a prompt with no answer',
      { answerKey: { pairs: KEY.pairs.slice(0, 3) } },
      'answerKey.pairs',
    ],
    [
      'a prompt answered twice',
      { answerKey: { pairs: [...KEY.pairs, { promptId: 'p1', targetId: 't5' }] } },
      'answerKey.pairs.4.promptId',
    ],
    [
      'an answer naming an unknown target',
      {
        answerKey: {
          pairs: [{ promptId: 'p1', targetId: 'tZ' }, ...KEY.pairs.slice(1)],
        },
      },
      'answerKey.pairs.0.targetId',
    ],
    [
      'an answer naming an unknown prompt',
      {
        answerKey: { pairs: [{ promptId: 'pZ', targetId: 't1' }, ...KEY.pairs.slice(1)] },
      },
      'answerKey.pairs.0.promptId',
    ],
    [
      'an image with no alt text',
      {
        payload: {
          prompts: PROMPTS,
          targets: TARGETS,
          media: { stem: { assetId: '11111111-2222-3333-4444-555555555555', alt: '' } },
        },
      },
      'payload.media.stem.alt',
    ],
    [
      'an image pinned to something the question does not contain',
      {
        payload: {
          prompts: PROMPTS,
          targets: TARGETS,
          media: {
            parts: {
              nope: { assetId: '11111111-2222-3333-4444-555555555555', alt: 'A flag.' },
            },
          },
        },
      },
      'payload.media.parts.nope',
    ],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, expectedPath) => {
    const result = validateMatchingDefinition(definition(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(expectedPath);
  });
});

describe('matching · toCandidatePayload', () => {
  it('never includes the answer key', () => {
    const result = toMatchingCandidatePayload(version(), { seed: '42', shuffle: true });
    if (!result.ok) throw new Error('expected ok');
    const serialised = JSON.stringify(result.value);
    expect(serialised).not.toContain('answerKey');
    expect(serialised).not.toContain('pairs');
  });

  it('keeps the authored order when no presentation is given', () => {
    const result = toMatchingCandidatePayload(version());
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.prompts.map((p) => p.id)).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect(result.value.payload.targets.map((t) => t.id)).toEqual([
      't1',
      't2',
      't3',
      't4',
      't5',
    ]);
  });

  it('keeps the authored order when shuffling is switched off for the exam', () => {
    const result = toMatchingCandidatePayload(version(), { seed: '42', shuffle: false });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.targets.map((t) => t.id)).toEqual([
      't1',
      't2',
      't3',
      't4',
      't5',
    ]);
  });

  it('shuffles both columns from the attempt seed', () => {
    const result = toMatchingCandidatePayload(version(), { seed: '987654321', shuffle: true });
    if (!result.ok) throw new Error('expected ok');

    const prompts = result.value.payload.prompts.map((p) => p.id);
    const targets = result.value.payload.targets.map((t) => t.id);

    // A permutation: every entry exactly once, nothing invented or lost.
    expect([...prompts].sort()).toEqual(['p1', 'p2', 'p3', 'p4']);
    expect([...targets].sort()).toEqual(['t1', 't2', 't3', 't4', 't5']);
    expect(prompts.join()).not.toBe('p1,p2,p3,p4');
    expect(targets.join()).not.toBe('t1,t2,t3,t4,t5');
  });

  it('is reproducible from the seed alone', () => {
    const a = toMatchingCandidatePayload(version(), { seed: '555', shuffle: true });
    const b = toMatchingCandidatePayload(version(), { seed: '555', shuffle: true });
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(JSON.stringify(a.value)).toBe(JSON.stringify(b.value));
  });

  it('gives different candidates different orders', () => {
    const a = toMatchingCandidatePayload(version(), { seed: '1', shuffle: true });
    const b = toMatchingCandidatePayload(version(), { seed: '2', shuffle: true });
    if (!a.ok || !b.ok) throw new Error('expected ok');
    expect(a.value.payload.targets.map((t) => t.id)).not.toEqual(
      b.value.payload.targets.map((t) => t.id),
    );
  });

  it('shuffles prompts and targets independently', () => {
    // Same list of ids on both sides would collide if one stream served both.
    const square = version({
      id: 'qv-square',
      payload: {
        prompts: [
          { id: 'x1', text: 'one' },
          { id: 'x2', text: 'two' },
          { id: 'x3', text: 'three' },
          { id: 'x4', text: 'four' },
          { id: 'x5', text: 'five' },
          { id: 'x6', text: 'six' },
        ],
        targets: [
          { id: 'y1', text: 'ichi' },
          { id: 'y2', text: 'ni' },
          { id: 'y3', text: 'san' },
          { id: 'y4', text: 'shi' },
          { id: 'y5', text: 'go' },
          { id: 'y6', text: 'roku' },
        ],
      },
      answerKey: {
        pairs: [1, 2, 3, 4, 5, 6].map((n) => ({ promptId: `x${n}`, targetId: `y${n}` })),
      },
    });

    const result = toMatchingCandidatePayload(square, { seed: '7', shuffle: true });
    if (!result.ok) throw new Error('expected ok');
    const prompts = result.value.payload.prompts.map((p) => p.id.slice(1));
    const targets = result.value.payload.targets.map((t) => t.id.slice(1));
    expect(prompts).not.toEqual(targets);
  });

  it('carries media through to the candidate', () => {
    const withImage = version({
      payload: {
        prompts: PROMPTS,
        targets: TARGETS,
        media: {
          stem: { assetId: '11111111-2222-3333-4444-555555555555', alt: 'A political map.' },
        },
      },
    });
    const result = toMatchingCandidatePayload(withImage);
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.payload.media?.stem?.alt).toBe('A political map.');
  });

  it('refuses a payload it cannot read', () => {
    expect(toMatchingCandidatePayload(version({ payload: {} as never })).ok).toBe(false);
  });
});

describe('matching · validateResponse', () => {
  const cases: Array<[string, unknown, MatchingValue | 'invalid']> = [
    ['null', null, null],
    ['an empty pairing as unanswered', { pairs: [] }, null],
    ['a cleared pairing as unanswered', { pairs: null }, null],
    ['one pair', { pairs: [{ promptId: 'p1', targetId: 't1' }] }, paired('p1:t1')],
    [
      'a cleared row as no answer for that prompt',
      { pairs: [{ promptId: 'p1', targetId: '' }, { promptId: 'p2', targetId: 't2' }] },
      paired('p2:t2'),
    ],
    ['every row cleared as unanswered', { pairs: [{ promptId: 'p1', targetId: null }] }, null],
    ['a non-array', { pairs: 'p1:t1' }, 'invalid'],
    ['a pair that is not an object', { pairs: ['p1:t1'] }, 'invalid'],
    ['a missing promptId', { pairs: [{ targetId: 't1' }] }, 'invalid'],
    [
      'a prompt paired twice',
      {
        pairs: [
          { promptId: 'p1', targetId: 't1' },
          { promptId: 'p1', targetId: 't2' },
        ],
      },
      'invalid',
    ],
    ['a numeric targetId', { pairs: [{ promptId: 'p1', targetId: 7 }] }, 'invalid'],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    const result = validateMatchingResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });
});

/**
 * The grading table. Key is p1→t1, p2→t2, p3→t3, p4→t4; maxMarks 4,
 * negativeMarks 2. Four prompts, so each correct pair is worth 1 mark under the
 * partial policies and each wrong pair costs 0.5 under the penalty one.
 */
describe('matching · grade', () => {
  const allOrNothing: Array<[string, MatchingValue, number]> = [
    ['unanswered → 0', null, 0],
    ['empty pairing → 0', { pairs: [] }, 0],
    ['every pair right → full marks', paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t4'), 4],
    [
      'every pair right, listed in any order → full marks',
      paired('p4:t4', 'p2:t2', 'p3:t3', 'p1:t1'),
      4,
    ],
    ['three of four right → penalty', paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t5'), -2],
    ['three answered, all right → penalty', paired('p1:t1', 'p2:t2', 'p3:t3'), -2],
    ['one right → penalty', paired('p1:t1', 'p2:t3', 'p3:t2', 'p4:t5'), -2],
    ['all wrong → penalty', paired('p1:t2', 'p2:t1', 'p3:t4', 'p4:t3'), -2],
  ];

  it.each(allOrNothing)('all-or-nothing: %s', (_label, value, expected) => {
    expect(gradeMatching(value, KEY, policy('none'))).toBe(expected);
  });

  const partial: Array<[string, MatchingValue, number]> = [
    ['unanswered → 0', null, 0],
    ['every pair right → full marks', paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t4'), 4],
    ['three right → 3 of 4', paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t5'), 3],
    ['two right → half marks', paired('p1:t1', 'p2:t2', 'p3:t4', 'p4:t3'), 2],
    ['one right → a quarter', paired('p1:t1', 'p2:t3', 'p3:t2', 'p4:t5'), 1],
    ['all wrong → 0, no penalty', paired('p1:t2', 'p2:t1', 'p3:t4', 'p4:t3'), 0],
    [
      'a wrong pair does not forfeit the right ones',
      paired('p1:t1', 'p2:t2', 'p3:t5'),
      2,
    ],
    ['only some prompts answered, all right → proportional', paired('p1:t1', 'p2:t2'), 2],
    ['an unknown prompt id is ignored', paired('p1:t1', 'pZ:t2'), 1],
  ];

  it.each(partial)('partial: %s', (_label, value, expected) => {
    expect(gradeMatching(value, KEY, policy('partial'))).toBe(expected);
  });

  const partialPenalty: Array<[string, MatchingValue, number]> = [
    ['unanswered → 0, never penalised', null, 0],
    ['every pair right → full marks', paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t4'), 4],
    // 4 × 3/4 − 2 × 1/4 = 3 − 0.5
    ['three right, one wrong → 2.5', paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t5'), 2.5],
    // 4 × 2/4 − 2 × 2/4 = 2 − 1
    ['two right, two wrong → 1', paired('p1:t1', 'p2:t2', 'p3:t4', 'p4:t3'), 1],
    // 4 × 0/4 − 2 × 4/4 = exactly the advertised penalty
    ['all four wrong → −2', paired('p1:t2', 'p2:t1', 'p3:t4', 'p4:t3'), -2],
    // 4 × 3/4 − 0 : an unanswered prompt costs credit, not marks
    ['three right, one left blank → 3', paired('p1:t1', 'p2:t2', 'p3:t3'), 3],
    // 4 × 0/4 − 2 × 1/4
    ['one wrong, the rest blank → −0.5', paired('p1:t2'), -0.5],
    ['an unknown prompt id costs nothing', paired('p1:t1', 'pZ:t9'), 1],
  ];

  it.each(partialPenalty)('partial-with-penalty: %s', (_label, value, expected) => {
    expect(gradeMatching(value, KEY, policy('partial_with_penalty'))).toBe(expected);
  });

  it('rounds a recurring fraction to three decimals', () => {
    const threePrompts = {
      pairs: [
        { promptId: 'p1', targetId: 't1' },
        { promptId: 'p2', targetId: 't2' },
        { promptId: 'p3', targetId: 't3' },
      ],
    };
    // 4 × 1/3 = 1.3333…
    expect(gradeMatching(paired('p1:t1'), threePrompts, policy('partial'))).toBe(1.333);
    expect(gradeMatching(paired('p1:t1', 'p2:t2'), threePrompts, policy('partial'))).toBe(2.667);
  });

  it('applies no penalty when negativeMarks is zero', () => {
    expect(gradeMatching(paired('p1:t2'), KEY, policy('none', 4, 0))).toBe(0);
    expect(gradeMatching(paired('p1:t2'), KEY, policy('partial_with_penalty', 4, 0))).toBe(0);
  });

  it('never exceeds full marks', () => {
    const score = gradeMatching(
      paired('p1:t1', 'p2:t2', 'p3:t3', 'p4:t4'),
      KEY,
      policy('partial_with_penalty'),
    );
    expect(score).toBe(4);
  });

  it('scores 0 against an empty key rather than dividing by zero', () => {
    expect(gradeMatching(paired('p1:t1'), { pairs: [] }, policy('partial'))).toBe(0);
  });

  it('does not mutate its inputs', () => {
    const value = paired('p1:t1', 'p2:t3');
    const keyCopy = { pairs: [...KEY.pairs] };
    gradeMatching(value, keyCopy, policy('partial'));
    expect(value).toEqual(paired('p1:t1', 'p2:t3'));
    expect(keyCopy.pairs).toHaveLength(4);
  });
});

describe('matching · handler', () => {
  it('registers under the right key', () => {
    expect(matchingHandler.key).toBe('matching');
  });
});
