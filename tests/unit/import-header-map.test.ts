import { describe, expect, it } from 'vitest';
import { buildColumnMap, cellText, normaliseHeader } from '@/lib/services/imports/header-map';

/**
 * Header-based detection (docs/BUILD-SPEC.md §8). The whole point is that column
 * POSITION never matters, so most of these cases are the same sheet shuffled.
 */

describe('normaliseHeader', () => {
  it.each([
    ['type', 'type'],
    ['Type', 'type'],
    ['  TYPE  ', 'type'],
    ['Option A', 'optiona'],
    ['Negative-Marks', 'negativemarks'],
    ['Question_Text', 'questiontext'],
    ['Sr. No.', 'srno'],
    ['', ''],
  ])('%s → %s', (input, expected) => {
    expect(normaliseHeader(input)).toBe(expected);
  });
});

describe('buildColumnMap', () => {
  it('maps the canonical template headers', () => {
    const map = buildColumnMap([
      'type',
      'stem',
      'optionA',
      'optionB',
      'optionC',
      'optionD',
      'correct',
      'marks',
      'negative',
    ]);

    expect(map.issues).toEqual([]);
    expect(map.fields.type).toBe(0);
    expect(map.fields.stem).toBe(1);
    expect(map.fields.correct).toBe(6);
    expect(map.fields.marks).toBe(7);
    expect(map.options).toEqual({ A: 2, B: 3, C: 4, D: 5 });
  });

  it('finds the same fields when the columns are reordered', () => {
    const map = buildColumnMap([
      'marks',
      'correct',
      'optionB',
      'stem',
      'optionA',
      'type',
    ]);

    expect(map.issues).toEqual([]);
    expect(map.fields).toMatchObject({ marks: 0, correct: 1, stem: 3, type: 5 });
    expect(map.options).toEqual({ A: 4, B: 2 });
  });

  it('accepts header aliases', () => {
    const map = buildColumnMap([
      'Question Type',
      'Question Text',
      'Answer Key',
      'Positive Marks',
      'Penalty',
      'Choice A',
      'Choice B',
    ]);

    expect(map.issues).toEqual([]);
    expect(map.fields).toMatchObject({
      type: 0,
      stem: 1,
      correct: 2,
      marks: 3,
      negative: 4,
    });
    expect(map.options).toEqual({ A: 5, B: 6 });
  });

  it('accepts bare letter headers for options', () => {
    const map = buildColumnMap(['type', 'stem', 'correct', 'A', 'B', 'C']);
    expect(map.issues).toEqual([]);
    expect(map.options).toEqual({ A: 3, B: 4, C: 5 });
  });

  it('ignores unknown extra columns', () => {
    const map = buildColumnMap([
      'Sr. No.',
      'type',
      'stem',
      'correct',
      'optionA',
      'optionB',
      'Reviewed By',
      'Internal Notes',
    ]);
    expect(map.issues).toEqual([]);
    expect(map.display).not.toHaveProperty('Reviewed By');
  });

  it('reports a missing required column', () => {
    const map = buildColumnMap(['type', 'stem', 'optionA', 'optionB', 'marks']);
    expect(map.issues.some((i) => i.column === 'correct')).toBe(true);
    expect(map.issues.find((i) => i.column === 'correct')?.message).toContain('accepted headers');
  });

  it('reports every missing required column at once', () => {
    const map = buildColumnMap(['optionA', 'optionB']);
    const columns = map.issues.map((i) => i.column);
    expect(columns).toEqual(expect.arrayContaining(['type', 'stem', 'correct']));
  });

  it('refuses a duplicated header rather than picking one', () => {
    const map = buildColumnMap(['type', 'stem', 'correct', 'marks', 'score', 'optionA', 'optionB']);
    const issue = map.issues.find((i) => i.column === 'marks');
    expect(issue).toBeDefined();
    expect(issue?.message).toContain('duplicate');
    expect(map.fields.marks).toBeUndefined();
  });

  it('refuses duplicated option columns', () => {
    const map = buildColumnMap(['type', 'stem', 'correct', 'optionA', 'choiceA', 'optionB']);
    expect(map.issues.some((i) => i.column === 'optionA')).toBe(true);
  });

  it('complains when there are no option columns at all', () => {
    const map = buildColumnMap(['type', 'stem', 'correct', 'marks']);
    expect(map.issues.some((i) => i.message.includes('no option columns'))).toBe(true);
  });

  it('records how each header was mapped, for the preview', () => {
    const map = buildColumnMap(['Question Type', 'Question Text', 'Answer', 'Option A', 'Option B']);
    expect(map.display).toEqual({
      'Question Type': 'type',
      'Question Text': 'stem',
      Answer: 'correct',
      'Option A': 'optionA',
      'Option B': 'optionB',
    });
  });
});

describe('cellText', () => {
  it.each([
    ['a string', ['hello'], 'hello'],
    ['a padded string', ['  hello  '], 'hello'],
    ['an integer', [42], '42'],
    ['a decimal', [9.8], '9.8'],
    ['a float with binary noise', [0.1 + 0.2], '0.3'],
    ['true', [true], 'TRUE'],
    ['false', [false], 'FALSE'],
    ['null', [null], ''],
    ['undefined', [undefined], ''],
    ['an empty string', [''], ''],
  ])('reads %s', (_label, row, expected) => {
    expect(cellText(row, 0)).toBe(expected);
  });

  it('returns empty for an unmapped column', () => {
    expect(cellText(['a', 'b'], undefined)).toBe('');
  });

  it('returns empty for an index past the end of the row', () => {
    expect(cellText(['a'], 5)).toBe('');
  });
});
