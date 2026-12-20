import { describe, expect, it } from 'vitest';
import { buildColumnMap } from '@/lib/services/imports/header-map';
import { mapRow } from '@/lib/services/imports/row-mapper';
import { SAMPLE_HEADERS, sampleRow } from '@/tests/fixtures/workbooks';

/**
 * The XLSX path for `fill_in_blank` (Pass 15).
 *
 * A separate file from `import-row-mapper.test.ts` because this type brings six
 * template columns of its own and every one of them has a "what if the author
 * writes it wrong" case; folding them into the general suite would bury the ten
 * types that were already there.
 *
 * The format under test:
 *
 *     stem     The capital of France is [[1]] and its currency is the [[2]].
 *     correct  Paris | euro; EUR
 *
 * `|` between gaps, `;` between the alternatives for one gap — never a comma,
 * because an accepted answer routinely contains one ("Paris, France").
 */

const MAP = buildColumnMap(SAMPLE_HEADERS);
const row = sampleRow;

/** A fill-in-the-blank row: the gaps live in the stem, the answers in `correct`. */
function blankRow(overrides: Partial<Record<string, string | number>> = {}) {
  return row({
    type: 'fill_in_blank',
    stem: 'The capital of France is [[1]] and its currency is the [[2]].',
    optionA: '',
    optionB: '',
    optionC: '',
    optionD: '',
    correct: 'Paris | euro; EUR',
    marks: 4,
    negative: 1,
    ...overrides,
  });
}

describe('mapRow · fill_in_blank · a well-formed row', () => {
  it('maps a two-gap row to the definition the engine expects', () => {
    const result = mapRow(2, blankRow(), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition).toEqual({
      type: 'fill_in_blank',
      stemRich: 'The capital of France is [[1]] and its currency is the [[2]].',
      payload: {
        blanks: [
          {
            id: 'B1',
            weight: 1,
            normalization: { trim: true, caseSensitive: false, collapseSpaces: true },
          },
          {
            id: 'B2',
            weight: 1,
            normalization: { trim: true, caseSensitive: false, collapseSpaces: true },
          },
        ],
      },
      answerKey: {
        blanks: [
          { id: 'B1', accepted: ['Paris'] },
          { id: 'B2', accepted: ['euro', 'EUR'] },
        ],
      },
      defaultMarks: 4,
      negativeMarks: 1,
    });
  });

  it.each([
    'fill_in_blank',
    'Fill in the blank',
    'FIB',
    'cloze',
    'gap fill',
    'blanks',
  ])('accepts the type spelled "%s"', (spelling) => {
    const result = mapRow(2, blankRow({ type: spelling }), MAP);
    expect(result.issues).toEqual([]);
    expect(result.definition?.type).toBe('fill_in_blank');
  });

  it('reads the number of gaps from the STEM, not from a count column', () => {
    const result = mapRow(2, blankRow({ stem: 'Water is [[1]].', correct: 'H2O; water' }), MAP);
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as { blanks: unknown[] };
    expect(payload.blanks).toHaveLength(1);
  });

  it('splits alternatives on ";" so an answer may contain a comma', () => {
    const result = mapRow(
      2,
      blankRow({ stem: 'The capital of France is [[1]].', correct: 'Paris; Paris, France' }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    const key = result.definition?.answerKey as { blanks: Array<{ accepted: string[] }> };
    expect(key.blanks[0]?.accepted).toEqual(['Paris', 'Paris, France']);
  });

  it('summarises the answers for the preview screen', () => {
    const result = mapRow(2, blankRow(), MAP);
    expect(result.answerSummary).toContain('Paris');
    expect(result.answerSummary).toContain('euro / EUR');
  });
});

describe('mapRow · fill_in_blank · normalisation columns', () => {
  it('applies a SINGLE setting to every gap', () => {
    const result = mapRow(2, blankRow({ blankCase: 'yes' }), MAP);
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as {
      blanks: Array<{ normalization: { caseSensitive: boolean } }>;
    };
    expect(payload.blanks.map((b) => b.normalization.caseSensitive)).toEqual([true, true]);
  });

  it('applies per-gap settings in gap order', () => {
    const result = mapRow(2, blankRow({ blankCase: 'yes | no', blankSpaces: 'no | yes' }), MAP);
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as {
      blanks: Array<{ normalization: { caseSensitive: boolean; collapseSpaces: boolean } }>;
    };
    expect(payload.blanks.map((b) => b.normalization.caseSensitive)).toEqual([true, false]);
    expect(payload.blanks.map((b) => b.normalization.collapseSpaces)).toEqual([false, true]);
  });

  it.each(['yes', 'Y', 'TRUE', '1'])('reads "%s" as true', (cell) => {
    const result = mapRow(2, blankRow({ blankCase: cell }), MAP);
    const payload = result.definition?.payload as {
      blanks: Array<{ normalization: { caseSensitive: boolean } }>;
    };
    expect(payload.blanks[0]?.normalization.caseSensitive).toBe(true);
  });

  it.each(['no', 'N', 'FALSE', '0'])('reads "%s" as false', (cell) => {
    const result = mapRow(2, blankRow({ blankTrim: cell }), MAP);
    const payload = result.definition?.payload as {
      blanks: Array<{ normalization: { trim: boolean } }>;
    };
    expect(payload.blanks[0]?.normalization.trim).toBe(false);
  });

  it('refuses a normalisation cell that is neither yes nor no', () => {
    const result = mapRow(2, blankRow({ blankCase: 'maybe' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.some((i) => i.column === 'blankCase')).toBe(true);
  });

  it('defaults to trimmed, case-insensitive, spaces collapsed', () => {
    const result = mapRow(2, blankRow(), MAP);
    const payload = result.definition?.payload as {
      blanks: Array<{ normalization: Record<string, boolean> }>;
    };
    expect(payload.blanks[0]?.normalization).toEqual({
      trim: true,
      caseSensitive: false,
      collapseSpaces: true,
    });
  });
});

describe('mapRow · fill_in_blank · weights, labels and patterns', () => {
  it('carries per-gap weights and labels', () => {
    const result = mapRow(
      2,
      blankRow({ blankWeights: '3 | 1', blankLabels: 'the city | the currency' }),
      MAP,
    );
    expect(result.issues).toEqual([]);
    const payload = result.definition?.payload as {
      blanks: Array<{ weight: number; label?: string }>;
    };
    expect(payload.blanks.map((b) => b.weight)).toEqual([3, 1]);
    expect(payload.blanks.map((b) => b.label)).toEqual(['the city', 'the currency']);
  });

  it('refuses a weight that is not a positive number', () => {
    const result = mapRow(2, blankRow({ blankWeights: '0 | 1' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.some((i) => i.column === 'blankWeights')).toBe(true);
  });

  it('carries a regex alternative for one gap only', () => {
    const result = mapRow(2, blankRow({ blankPatterns: ' | eur[o0]s?' }), MAP);
    expect(result.issues).toEqual([]);
    const key = result.definition?.answerKey as { blanks: Array<{ pattern?: string }> };
    expect(key.blanks[0]?.pattern).toBeUndefined();
    expect(key.blanks[1]?.pattern).toBe('eur[o0]s?');
  });

  /**
   * The engine's pattern screen reaches the spreadsheet path too — it is the
   * same `validateDefinition()` the authoring form goes through, which is the
   * whole point of both sources sharing one pipeline (Pass 6).
   */
  it('refuses a catastrophic regex that arrived from a spreadsheet', () => {
    const result = mapRow(2, blankRow({ blankPatterns: ' | (a+)+' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.length).toBeGreaterThan(0);
  });
});

describe('mapRow · fill_in_blank · what it refuses', () => {
  it('refuses a stem with no gaps', () => {
    const result = mapRow(2, blankRow({ stem: 'No gaps here at all.' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.some((i) => i.column === 'stem')).toBe(true);
  });

  it('refuses a mismatch between gaps and answer groups', () => {
    const result = mapRow(2, blankRow({ correct: 'Paris' }), MAP);
    expect(result.definition).toBeNull();
    const issue = result.issues.find((i) => i.column === 'correct');
    expect(issue?.message).toContain('1 group');
    expect(issue?.message).toContain('2 gaps');
  });

  /**
   * "Paris || euro" must NOT quietly shift "euro" onto the second gap. It is
   * reported as a gap with no answer, because the alternative is a whole cohort
   * marked against the wrong key — the Pass 6 "flag, never guess" rule applied
   * to a delimiter.
   */
  it('refuses an empty answer group rather than shifting the next one into it', () => {
    const result = mapRow(2, blankRow({ correct: 'Paris || euro' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it('refuses a missing correct cell', () => {
    const result = mapRow(2, blankRow({ correct: '' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.some((i) => i.column === 'correct')).toBe(true);
  });

  it('refuses option columns on a fill-in-the-blank row', () => {
    const result = mapRow(2, blankRow({ optionA: 'Delhi', optionB: 'Mumbai' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.some((i) => i.column === 'optionA')).toBe(true);
  });

  it('refuses prompts on a fill-in-the-blank row', () => {
    const result = mapRow(2, blankRow({ prompts: 'a | b' }), MAP);
    expect(result.definition).toBeNull();
    expect(result.issues.some((i) => i.column === 'prompts')).toBe(true);
  });

  it('names fill_in_blank in the unknown-type message', () => {
    const result = mapRow(2, blankRow({ type: 'not_a_type' }), MAP);
    const issue = result.issues.find((i) => i.column === 'type');
    expect(issue?.message).toContain('fill_in_blank');
  });
});
