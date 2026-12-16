import { describe, expect, it } from 'vitest';
import { buildColumnMap } from '@/lib/services/imports/header-map';
import { mapRow } from '@/lib/services/imports/row-mapper';
import { SAMPLE_HEADERS, sampleRow } from '@/tests/fixtures/workbooks';

/**
 * Row → definition mapping, including every way a row can be wrong. Each case
 * asserts the column the error is anchored to, because that column is what the
 * preview screen highlights for the author.
 */

const MAP = buildColumnMap(SAMPLE_HEADERS);

/** Builds a row in SAMPLE_HEADERS order from a partial record. */
const row = sampleRow;

describe('mapRow · valid rows', () => {
  it('maps a single-choice row', () => {
    const result = mapRow(2, row({}), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition).toEqual({
      type: 'mcq_single',
      stemRich: 'What is the capital of India?',
      payload: {
        options: [
          { id: 'A', text: 'Delhi' },
          { id: 'B', text: 'Mumbai' },
          { id: 'C', text: 'Kolkata' },
          { id: 'D', text: 'Chennai' },
        ],
      },
      answerKey: { correctOptionId: 'A' },
      defaultMarks: 4,
      negativeMarks: 1,
    });
  });

  it.each([
    ['mcq_single', 'mcq_single'],
    ['MCQ Single', 'mcq_single'],
    ['single', 'mcq_single'],
    ['radio', 'mcq_single'],
    ['mcq_multi', 'mcq_multi'],
    ['multi select', 'mcq_multi'],
    ['checkbox', 'mcq_multi'],
    ['true_false', 'true_false'],
    ['True/False', 'true_false'],
    ['TF', 'true_false'],
    ['numeric', 'numeric'],
    ['Number', 'numeric'],
  ])('accepts type spelled "%s"', (spelling, expected) => {
    const overrides: Record<string, string | number> =
      expected === 'numeric'
        ? { type: spelling, correct: 9.8, optionA: '', optionB: '', optionC: '', optionD: '' }
        : expected === 'true_false'
          ? { type: spelling, correct: 'TRUE', optionA: '', optionB: '', optionC: '', optionD: '' }
          : expected === 'mcq_multi'
            ? { type: spelling, correct: 'A,B' }
            : { type: spelling };

    const result = mapRow(2, row(overrides), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition?.type).toBe(expected);
  });

  it.each([
    ['A,C', ['A', 'C']],
    ['A, C', ['A', 'C']],
    ['A;C', ['A', 'C']],
    ['A C', ['A', 'C']],
    ['AC', ['A', 'C']],
    ['a,c', ['A', 'C']],
    ['B', ['B']],
  ])('parses multi-select answer "%s"', (correct, expected) => {
    const result = mapRow(2, row({ type: 'mcq_multi', correct }), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition?.answerKey).toEqual({ correctOptionIds: expected });
  });

  it.each([
    ['TRUE', 'true'],
    ['True', 'true'],
    ['T', 'true'],
    ['YES', 'true'],
    ['FALSE', 'false'],
    ['F', 'false'],
    ['NO', 'false'],
  ])('synthesises True/False options and maps answer "%s"', (correct, expectedId) => {
    const result = mapRow(
      2,
      row({ type: 'true_false', correct, optionA: '', optionB: '', optionC: '', optionD: '' }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    expect(result.definition?.answerKey).toEqual({ correctOptionId: expectedId });
    expect(result.definition?.payload).toEqual({
      options: [
        { id: 'true', text: 'True' },
        { id: 'false', text: 'False' },
      ],
    });
  });

  it('uses authored True/False labels when the sheet provides them', () => {
    const result = mapRow(
      2,
      row({ type: 'true_false', optionA: 'Yes', optionB: 'No', optionC: '', optionD: '', correct: 'A' }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    expect(result.definition?.payload).toEqual({
      options: [
        { id: 'A', text: 'Yes' },
        { id: 'B', text: 'No' },
      ],
    });
  });

  it('maps a numeric row with an absolute tolerance', () => {
    const result = mapRow(
      2,
      row({
        type: 'numeric',
        correct: 9.8,
        tolerance: 0.1,
        toleranceMode: 'absolute',
        unit: 'm/s²',
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
      }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    expect(result.definition).toMatchObject({
      type: 'numeric',
      payload: { tolerance: { mode: 'absolute', value: 0.1 }, unit: 'm/s²' },
      answerKey: { expected: 9.8 },
    });
    expect(result.answerSummary).toBe('9.8 ±0.1 m/s²');
  });

  it('maps a numeric row with a relative tolerance', () => {
    const result = mapRow(
      2,
      row({
        type: 'numeric',
        correct: 299792,
        tolerance: 0.01,
        toleranceMode: 'relative',
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
      }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    expect(result.definition?.payload).toEqual({ tolerance: { mode: 'relative', value: 0.01 } });
  });

  it('defaults marks to 1 and negative to 0', () => {
    const result = mapRow(2, row({ marks: '', negative: '' }), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition).toMatchObject({ defaultMarks: 1, negativeMarks: 0 });
  });

  it('parses tags and difficulty into metadata', () => {
    const result = mapRow(
      2,
      row({ tags: 'geography, capitals;  india ', difficulty: 3, section: 'GK', externalRef: 'GK-9' }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    expect(result.meta).toEqual({
      tags: ['geography', 'capitals', 'india'],
      difficulty: 3,
      section: 'GK',
      externalRef: 'GK-9',
    });
  });

  it('de-duplicates tags', () => {
    const result = mapRow(2, row({ tags: 'a,b,a,b' }), MAP);
    expect(result.meta?.tags).toEqual(['a', 'b']);
  });

  it('accepts fewer than four options', () => {
    const result = mapRow(2, row({ optionC: '', optionD: '' }), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition?.payload).toEqual({
      options: [
        { id: 'A', text: 'Delhi' },
        { id: 'B', text: 'Mumbai' },
      ],
    });
  });
});

/** Every row here must fail, anchored to the stated column. */
describe('mapRow · invalid rows', () => {
  const cases: Array<[string, Partial<Record<string, string | number>>, string | null]> = [
    ['an unknown type', { type: 'not_a_type' }, 'type'],
    ['a missing type', { type: '' }, 'type'],
    ['a missing stem', { stem: '' }, 'stem'],
    ['a blank stem', { stem: '   ' }, 'stem'],
    ['a missing answer', { correct: '' }, 'correct'],
    ['an answer not among the options', { correct: 'Z' }, 'correct'],
    ['two answers for a single-choice item', { correct: 'A,B' }, 'correct'],
    ['only one option', { optionB: '', optionC: '', optionD: '' }, 'optionA'],
    ['non-numeric marks', { marks: 'four' }, 'marks'],
    ['zero marks', { marks: 0 }, 'marks'],
    ['negative marks below zero', { marks: -4 }, 'marks'],
    ['a negative penalty', { negative: -2 }, 'negative'],
    ['non-numeric penalty', { negative: 'half' }, 'negative'],
    ['difficulty above 5', { difficulty: 9 }, 'difficulty'],
    ['difficulty below 1', { difficulty: 0 }, 'difficulty'],
    ['fractional difficulty', { difficulty: 2.5 }, 'difficulty'],
    ['a gap in the option columns', { optionB: '', optionC: 'Kolkata' }, 'optionB'],
    [
      'every option marked correct',
      { type: 'mcq_multi', correct: 'A,B,C,D' },
      'correct',
    ],
    [
      'a numeric answer that is not a number',
      { type: 'numeric', correct: 'fast', optionA: '', optionB: '', optionC: '', optionD: '' },
      'correct',
    ],
    [
      'a numeric row with options filled in',
      { type: 'numeric', correct: 9.8 },
      null,
    ],
    [
      'a negative tolerance',
      {
        type: 'numeric',
        correct: 9.8,
        tolerance: -1,
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
      },
      'tolerance',
    ],
    [
      'a non-numeric tolerance',
      {
        type: 'numeric',
        correct: 9.8,
        tolerance: 'loose',
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
      },
      'tolerance',
    ],
    [
      'an unknown tolerance mode',
      {
        type: 'numeric',
        correct: 9.8,
        tolerance: 0.1,
        toleranceMode: 'fuzzy',
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
      },
      'toleranceMode',
    ],
    [
      'a relative tolerance around zero',
      {
        type: 'numeric',
        correct: 0,
        tolerance: 0.1,
        toleranceMode: 'relative',
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
      },
      'tolerance',
    ],
  ];

  it.each(cases)('rejects %s', (_label, overrides, expectedColumn) => {
    const result = mapRow(2, row(overrides), MAP);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.definition).toBeNull();
    if (expectedColumn !== null) {
      expect(result.issues.map((i) => i.column)).toContain(expectedColumn);
    }
  });

  it('keeps the row number so the preview can point at the right line', () => {
    const result = mapRow(17, row({ type: 'not_a_type' }), MAP);
    expect(result.rowNumber).toBe(17);
  });

  it('reports several problems in one row at once', () => {
    const result = mapRow(2, row({ type: '', stem: '', marks: 'x' }), MAP);
    expect(result.issues.length).toBeGreaterThanOrEqual(3);
    expect(result.issues.map((i) => i.column)).toEqual(
      expect.arrayContaining(['type', 'stem', 'marks']),
    );
  });

  it('gives an actionable message for an unknown type', () => {
    const result = mapRow(2, row({ type: 'not_a_type' }), MAP);
    expect(result.issues[0]?.message).toContain('mcq_single');
  });
});

/* ---------------------------------------------------------------------------
 * Pass 7 — matching, ordering and the stem image
 * ------------------------------------------------------------------------- */

// A real v4 uuid: the Zod contract validates the variant, and a media asset id
// always comes from gen_random_uuid().
const ASSET = '11111111-2222-4333-8444-555555555555';
const SHA = 'a'.repeat(64);

/** What `resolveSheetMedia` hands down: reference → asset, or an error. */
const media = new Map<string, { assetId: string; alt: string } | { error: string }>([
  [ASSET, { assetId: ASSET, alt: 'A parallel circuit with two resistors.' }],
  [SHA, { assetId: ASSET, alt: 'A parallel circuit with two resistors.' }],
  ['b'.repeat(64), { error: 'no image in this organisation matches that reference' }],
]);

const matchingRow = (overrides: Partial<Record<string, string | number>> = {}) =>
  row({
    type: 'matching',
    stem: 'Match each country to its capital city.',
    optionA: 'New Delhi',
    optionB: 'Tokyo',
    optionC: 'Nairobi',
    optionD: 'Lima',
    correct: 'A,B,C',
    prompts: 'India|Japan|Kenya',
    marks: 3,
    negative: 0,
    ...overrides,
  });

const orderingRow = (overrides: Partial<Record<string, string | number>> = {}) =>
  row({
    type: 'ordering',
    stem: 'Put the stages of mitosis into order.',
    optionA: 'Anaphase',
    optionB: 'Metaphase',
    optionC: 'Telophase',
    optionD: 'Prophase',
    correct: 'D,B,A,C',
    marks: 4,
    negative: 0,
    ...overrides,
  });

describe('mapRow · matching', () => {
  it('maps the option columns to targets and the prompts cell to prompts', () => {
    const result = mapRow(2, matchingRow(), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition).toEqual({
      type: 'matching',
      stemRich: 'Match each country to its capital city.',
      payload: {
        prompts: [
          { id: 'P1', text: 'India' },
          { id: 'P2', text: 'Japan' },
          { id: 'P3', text: 'Kenya' },
        ],
        targets: [
          { id: 'A', text: 'New Delhi' },
          { id: 'B', text: 'Tokyo' },
          { id: 'C', text: 'Nairobi' },
          { id: 'D', text: 'Lima' },
        ],
      },
      answerKey: {
        pairs: [
          { promptId: 'P1', targetId: 'A' },
          { promptId: 'P2', targetId: 'B' },
          { promptId: 'P3', targetId: 'C' },
        ],
      },
      defaultMarks: 3,
      negativeMarks: 0,
    });
  });

  it('summarises the pairing for the preview', () => {
    expect(mapRow(2, matchingRow(), MAP).answerSummary).toBe('P1→A, P2→B, P3→C');
  });

  it('accepts prompts separated by line breaks', () => {
    const result = mapRow(2, matchingRow({ prompts: 'India\nJapan\nKenya' }), MAP);
    expect(result.issues).toEqual([]);
  });

  it('does NOT split a prompt on its commas', () => {
    const result = mapRow(
      2,
      matchingRow({ prompts: 'Which gas, at STP, is inert?|Japan|Kenya' }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as { prompts: Array<{ text: string }> };
    expect(payload.prompts[0]?.text).toBe('Which gas, at STP, is inert?');
  });

  it('lets one target answer two prompts', () => {
    const result = mapRow(2, matchingRow({ correct: 'A,A,C' }), MAP);
    expect(result.issues).toEqual([]);
  });

  it('accepts the contiguous form of the key', () => {
    const result = mapRow(2, matchingRow({ correct: 'ABC' }), MAP);
    expect(result.issues).toEqual([]);
  });

  const invalid: Array<[string, Partial<Record<string, string | number>>, string]> = [
    ['no prompts', { prompts: '' }, 'prompts'],
    ['one prompt', { prompts: 'India', correct: 'A' }, 'prompts'],
    ['too few answers', { correct: 'A,B' }, 'correct'],
    ['too many answers', { correct: 'A,B,C,D' }, 'correct'],
    ['no answers at all', { correct: '' }, 'correct'],
    ['an answer naming no target', { correct: 'A,B,Z' }, 'correct'],
    [
      'fewer targets than prompts',
      { optionC: '', optionD: '', prompts: 'India|Japan|Kenya', correct: 'A,B,A' },
      'optionA',
    ],
    ['only one target', { optionB: '', optionC: '', optionD: '' }, 'optionA'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, column) => {
    const result = mapRow(2, matchingRow(overrides), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.map((issue) => issue.column)).toContain(column);
  });
});

describe('mapRow · ordering', () => {
  it('maps the option columns to items and the key to a sequence', () => {
    const result = mapRow(2, orderingRow(), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition).toEqual({
      type: 'ordering',
      stemRich: 'Put the stages of mitosis into order.',
      payload: {
        items: [
          { id: 'A', text: 'Anaphase' },
          { id: 'B', text: 'Metaphase' },
          { id: 'C', text: 'Telophase' },
          { id: 'D', text: 'Prophase' },
        ],
      },
      answerKey: { order: ['D', 'B', 'A', 'C'] },
      defaultMarks: 4,
      negativeMarks: 0,
    });
  });

  it('summarises the sequence for the preview', () => {
    expect(mapRow(2, orderingRow(), MAP).answerSummary).toBe('D → B → A → C');
  });

  it('accepts the contiguous form of the key', () => {
    const result = mapRow(2, orderingRow({ correct: 'DBAC' }), MAP);
    expect(result.definition?.answerKey).toEqual({ order: ['D', 'B', 'A', 'C'] });
  });

  const invalid: Array<[string, Partial<Record<string, string | number>>, string]> = [
    ['a key that leaves an item out', { correct: 'D,B,A' }, 'correct'],
    ['a key that repeats an item', { correct: 'D,B,A,A' }, 'correct'],
    ['a key naming an unknown item', { correct: 'D,B,A,Z' }, 'correct'],
    ['no key', { correct: '' }, 'correct'],
    ['one item', { optionB: '', optionC: '', optionD: '', correct: 'A' }, 'optionA'],
    ['prompts filled in by mistake', { prompts: 'India|Japan' }, 'prompts'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, column) => {
    const result = mapRow(2, orderingRow(overrides), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.map((issue) => issue.column)).toContain(column);
  });
});

describe('mapRow · the stem image', () => {
  it('attaches a resolved image, with the description from the asset', () => {
    const result = mapRow(2, row({ stemImage: ASSET }), MAP, media);
    expect(result.issues).toEqual([]);
    expect((result.definition?.payload as { media?: unknown }).media).toEqual({
      stem: { assetId: ASSET, alt: 'A parallel circuit with two resistors.' },
    });
  });

  it('accepts a sha256 as well as an id', () => {
    const result = mapRow(2, row({ stemImage: SHA }), MAP, media);
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as { media?: { stem?: { assetId: string } } };
    expect(payload.media?.stem?.assetId).toBe(ASSET);
  });

  it('is case-insensitive about the reference', () => {
    const result = mapRow(2, row({ stemImage: ASSET.toUpperCase() }), MAP, media);
    expect(result.issues).toEqual([]);
  });

  it('attaches nothing when the cell is blank', () => {
    const result = mapRow(2, row({ stemImage: '' }), MAP, media);
    expect(result.issues).toEqual([]);
    expect((result.definition?.payload as { media?: unknown }).media).toBeUndefined();
  });

  it('reports a reference that resolved to nothing, on the stemImage column', () => {
    const result = mapRow(2, row({ stemImage: 'b'.repeat(64) }), MAP, media);
    expect(result.definition).toBeNull();
    expect(result.issues.map((issue) => issue.column)).toContain('stemImage');
  });

  it('reports a reference nobody resolved at all', () => {
    const result = mapRow(2, row({ stemImage: ASSET }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.map((issue) => issue.column)).toContain('stemImage');
  });

  it('attaches an image to a numeric question too', () => {
    const result = mapRow(
      2,
      row({
        type: 'numeric',
        optionA: '',
        optionB: '',
        optionC: '',
        optionD: '',
        correct: 9.8,
        stemImage: ASSET,
      }),
      MAP,
      media,
    );
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as { tolerance?: unknown; media?: unknown };
    expect(payload.tolerance).toBeDefined();
    expect(payload.media).toBeDefined();
  });

  it('attaches an image to a matching question too', () => {
    const result = mapRow(2, matchingRow({ stemImage: ASSET }), MAP, media);
    expect(result.issues).toEqual([]);
    expect((result.definition?.payload as { media?: unknown }).media).toBeDefined();
  });
});
