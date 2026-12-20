import { describe, expect, it } from 'vitest';
import { isAnsweredValue } from '../answered';

/**
 * One row per question type, because the shapes are what this is about: the
 * version of this rule that lived in the runner's hook covered three of them and
 * answered `false` for the other five, so a matching grid, an ordering, an essay
 * and an uploaded file all showed as unanswered in the palette.
 *
 * It matters more from Pass 10 on: linear navigation closes a question once it
 * has been ANSWERED, so an under-reporting answer check would leave a question
 * editable that the paper says is finished.
 */
describe('isAnsweredValue', () => {
  const cases: Array<[string, unknown, boolean]> = [
    ['nothing stored', null, false],
    ['undefined', undefined, false],
    ['a primitive', 'A', false],
    ['an empty object', {}, false],

    ['mcq_single answered', { selectedOptionId: 'opt-2' }, true],
    ['mcq_single cleared', { selectedOptionId: null }, false],
    ['mcq_single blanked', { selectedOptionId: '   ' }, false],

    ['mcq_multi answered', { selectedOptionIds: ['a', 'b'] }, true],
    ['mcq_multi cleared', { selectedOptionIds: [] }, false],
    ['mcq_multi of blanks', { selectedOptionIds: ['', ' '] }, false],

    ['numeric answered', { value: 42 }, true],
    ['numeric answered zero', { value: 0 }, true],
    ['numeric as text', { value: '3.14' }, true],
    ['numeric cleared', { value: null }, false],
    ['numeric emptied', { value: '' }, false],
    ['numeric NaN', { value: Number.NaN }, false],

    ['matching with a pair', { pairs: [{ promptId: 'p1', targetId: 't2' }] }, true],
    ['matching all cleared', { pairs: [{ promptId: 'p1', targetId: null }] }, false],
    ['matching empty', { pairs: [] }, false],

    ['ordering answered', { order: ['c', 'a', 'b'] }, true],
    ['ordering cleared', { order: [] }, false],

    ['essay answered', { text: 'Because the mass is conserved.' }, true],
    ['essay whitespace only', { text: '   \n ' }, false],
    ['essay empty', { text: '' }, false],

    ['file answer attached', { artifactIds: ['6f1b0b2e-0000-4000-8000-000000000001'] }, true],
    ['file answer removed', { artifactIds: [] }, false],
  ];

  for (const [name, value, expected] of cases) {
    it(`${expected ? 'counts' : 'does not count'} ${name}`, () => {
      expect(isAnsweredValue(value)).toBe(expected);
    });
  }
});
