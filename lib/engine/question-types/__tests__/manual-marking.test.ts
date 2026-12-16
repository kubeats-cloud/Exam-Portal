import { describe, expect, it } from 'vitest';
import { QUESTION_TYPES, isManualQuestionType, manualQuestionTypes } from '../index';
import {
  countWords,
  essayHandler,
  validateEssayDefinition,
  validateEssayResponse,
  type EssayDefinition,
} from '../essay';
import {
  fileUploadHandler,
  photoUploadHandler,
  validateFileUploadDefinition,
  validateFileUploadResponse,
  validatePhotoUploadDefinition,
  validatePhotoUploadResponse,
  type FileUploadDefinition,
  type PhotoUploadDefinition,
} from '../artifact-answers';
import { NEEDS_MANUAL, QUESTION_TYPE_KEYS, isNeedsManual } from '../../types';
import type { ScoringPolicy } from '../../types';

/**
 * The three manually marked types (Pass 8 — §15.2).
 *
 * The claim this file exists to keep true: **a manually marked type never
 * produces a number.** Not for a good answer, not for a blank one, not for a
 * malformed one. A machine deciding that an empty essay is worth nothing sounds
 * harmless until the blank was a photograph that failed to upload.
 */

const policy = (maxMarks = 10): ScoringPolicy => ({
  maxMarks,
  negativeMarks: 0,
  partialCredit: 'none',
});

/* ---------------------------------------------------------------------------
 * The registry-wide guarantee
 * ------------------------------------------------------------------------- */

describe('manual marking, across the whole registry', () => {
  it('lists exactly the three manual types', () => {
    expect(manualQuestionTypes().sort()).toEqual(['essay', 'file_upload', 'photo_upload']);
  });

  /**
   * The consistency guard.
   *
   * `manual: true` and "`grade()` returns NEEDS_MANUAL" are two statements of
   * one fact, and a handler that said one without the other would be a question
   * either marked twice or marked never. `gradeItem()` refuses such a handler at
   * runtime; this makes it impossible to ship one.
   */
  it.each([...QUESTION_TYPE_KEYS])(
    '%s: `manual` and what grade() returns agree',
    (key) => {
      const handler = QUESTION_TYPES[key];

      /**
       * Each input goes through the handler's OWN `validateResponse` first,
       * because that is how the system calls `grade()` — `gradeResponse()` and
       * `gradeItem()` both refuse to score a response its type rejects. Feeding
       * raw input straight to `grade()` would be testing a contract nothing
       * relies on, and the auto handlers correctly assume a validated value.
       */
      const inputs = [
        null,
        {},
        { text: 'an answer' },
        { artifactIds: ['x'] },
        { selectedOptionId: 'a' },
        { selectedOptionIds: ['a'] },
        { value: 7 },
        { pairs: [{ promptId: 'p1', targetId: 't1' }] },
        { order: ['a', 'b'] },
      ];

      for (const input of inputs) {
        const validated = handler.validateResponse(input);
        if (!validated.ok) continue;

        const score = handler.grade(
          validated.value as never,
          // A key shaped for whichever type this is. The auto handlers read it;
          // the manual ones must ignore it entirely.
          {
            correctOptionId: 'a',
            correctOptionIds: ['a'],
            expected: 7,
            pairs: [{ promptId: 'p1', targetId: 't1' }],
            order: ['a', 'b'],
          } as never,
          policy(),
          { tolerance: { mode: 'absolute', value: 0 } } as never,
        );

        expect(
          isNeedsManual(score),
          `${key}.grade() returned ${String(score)} for ${JSON.stringify(input)}`,
        ).toBe(handler.manual);
      }
    },
  );

  it.each(['essay', 'file_upload', 'photo_upload'])('%s is manual', (key) => {
    expect(isManualQuestionType(key)).toBe(true);
  });

  it.each(['mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering'])(
    '%s is not manual',
    (key) => {
      expect(isManualQuestionType(key)).toBe(false);
    },
  );

  it('does not treat an unknown type as manual', () => {
    expect(isManualQuestionType('not_a_type')).toBe(false);
    expect(isManualQuestionType(null)).toBe(false);
  });
});

/* ---------------------------------------------------------------------------
 * essay
 * ------------------------------------------------------------------------- */

function essay(overrides: Partial<EssayDefinition> = {}): EssayDefinition {
  return {
    type: 'essay',
    stemRich: 'Discuss the causes of inflation.',
    payload: { wordLimit: 500 },
    answerKey: {},
    defaultMarks: 10,
    negativeMarks: 0,
    ...overrides,
  } as EssayDefinition;
}

describe('essay · countWords', () => {
  const cases: Array<[string, string, number]> = [
    ['nothing', '', 0],
    ['whitespace', '   \n\t ', 0],
    ['one word', 'inflation', 1],
    ['two words', 'cost push', 2],
    ['collapsed whitespace', '  cost   push  \n inflation ', 3],
    ['a hyphenated compound is one word', 'cost-push inflation', 2],
    ['punctuation alone is not a word', 'yes — no', 2],
    ['a number is a word', 'about 7 percent', 3],
    ['non-Latin script counts', 'मुद्रास्फीति बढ़ी', 2],
    ['a stray bullet is not a word', '• structure • evidence', 2],
  ];

  it.each(cases)('counts %s', (_label, text, expected) => {
    expect(countWords(text)).toBe(expected);
  });

  it('is total about non-strings', () => {
    expect(countWords(null as never)).toBe(0);
    expect(countWords(undefined as never)).toBe(0);
  });
});

describe('essay · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validateEssayDefinition(essay()).ok).toBe(true);
  });

  it('accepts one with no payload at all', () => {
    expect(validateEssayDefinition(essay({ payload: {} })).ok).toBe(true);
  });

  const invalid: Array<[string, Partial<EssayDefinition>, string]> = [
    ['no stem', { stemRich: '  ' }, 'stemRich'],
    ['zero marks', { defaultMarks: 0 }, 'defaultMarks'],
    [
      'negative marking, which does not apply to a human mark',
      { negativeMarks: 2 },
      'negativeMarks',
    ],
    [
      'an answer key, which belongs in the rubric',
      { answerKey: { model: 'because demand rose' } as never },
      'answerKey',
    ],
    ['a zero word limit', { payload: { wordLimit: 0 } }, 'payload.wordLimit'],
    ['a fractional word limit', { payload: { wordLimit: 4.5 } }, 'payload.wordLimit'],
    [
      'a minimum above the limit',
      { payload: { wordLimit: 100, minWords: 200 } },
      'payload.minWords',
    ],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, path) => {
    const result = validateEssayDefinition(essay(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(path);
  });
});

describe('essay · validateResponse', () => {
  const cases: Array<[string, unknown, { text: string } | null | 'invalid']> = [
    ['null', null, null],
    ['an empty box as unanswered', { text: '' }, null],
    ['whitespace as unanswered', { text: '   \n ' }, null],
    ['a cleared answer as unanswered', { text: null }, null],
    ['an answer', { text: 'Demand-pull inflation arises when…' }, { text: 'Demand-pull inflation arises when…' }],
    ['a non-object', 'an answer', 'invalid'],
    ['an array', [], 'invalid'],
    ['a numeric answer', { text: 42 }, 'invalid'],
    ['an answer past the character ceiling', { text: 'x'.repeat(50_001) }, 'invalid'],
  ];

  it.each(cases)('handles %s', (_label, input, expected) => {
    const result = validateEssayResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });

  /**
   * An over-long answer is ACCEPTED, and that is the point.
   *
   * The word limit is advisory: a hard cutoff at submission is the lost-answer
   * trap §10 exists to prevent, and length is a marking decision a rubric can
   * express. Only the absolute character ceiling — a storage limit, not a
   * marking one — refuses anything.
   */
  it('accepts an answer well past its word limit', () => {
    const long = { text: 'word '.repeat(2000) };
    expect(validateEssayResponse(long).ok).toBe(true);
    expect(countWords(long.text)).toBe(2000);
  });
});

describe('essay · grade', () => {
  it.each([
    ['an answer', { text: 'a well-argued essay' }],
    ['a blank', null],
    ['an empty box', { text: '' }],
    ['something malformed', { text: 42 }],
  ])('returns needs_manual for %s', (_label, value) => {
    expect(essayHandler.grade(value as never, {} as never, policy())).toBe(NEEDS_MANUAL);
  });
});

describe('essay · toCandidatePayload', () => {
  it('carries the limits and nothing resembling a rubric', () => {
    const result = essayHandler.toCandidatePayload({
      id: 'qv-essay',
      ...essay(),
    } as never);
    if (!result.ok) throw new Error('expected ok');

    const serialised = JSON.stringify(result.value);
    expect(serialised).toContain('wordLimit');
    expect(serialised).not.toContain('rubric');
    expect(serialised).not.toContain('criteria');
    expect(serialised).not.toContain('answerKey');
  });
});

/* ---------------------------------------------------------------------------
 * file_upload and photo_upload
 * ------------------------------------------------------------------------- */

function fileUpload(overrides: Partial<FileUploadDefinition> = {}): FileUploadDefinition {
  return {
    type: 'file_upload',
    stemRich: 'Upload your completed spreadsheet.',
    payload: { accept: ['.pdf'], maxFiles: 1 },
    answerKey: {},
    defaultMarks: 8,
    negativeMarks: 0,
    ...overrides,
  } as FileUploadDefinition;
}

function photoUpload(overrides: Partial<PhotoUploadDefinition> = {}): PhotoUploadDefinition {
  return {
    type: 'photo_upload',
    stemRich: 'Photograph your working.',
    payload: { maxImages: 3 },
    answerKey: {},
    defaultMarks: 6,
    negativeMarks: 0,
    ...overrides,
  } as PhotoUploadDefinition;
}

describe('file_upload · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validateFileUploadDefinition(fileUpload()).ok).toBe(true);
  });

  it('normalises extensions to lower case', () => {
    const result = validateFileUploadDefinition(
      fileUpload({ payload: { accept: ['.PDF', '.DocX'] } }),
    );
    expect(result.ok).toBe(true);
  });

  const invalid: Array<[string, Partial<FileUploadDefinition>, string]> = [
    ['no stem', { stemRich: '' }, 'stemRich'],
    ['negative marking', { negativeMarks: 1 }, 'negativeMarks'],
    ['an answer key', { answerKey: { expected: 'x' } as never }, 'answerKey'],
    ['an extension with no dot', { payload: { accept: ['pdf'] } }, 'payload.accept.0'],
    ['a mime type where an extension belongs', { payload: { accept: ['application/pdf'] } }, 'payload.accept.0'],
    ['a duplicated extension', { payload: { accept: ['.pdf', '.pdf'] } }, 'payload.accept.1'],
    ['zero files', { payload: { maxFiles: 0 } }, 'payload.maxFiles'],
    ['an absurd file ceiling', { payload: { maxBytes: 999_999_999 } }, 'payload.maxBytes'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, path) => {
    const result = validateFileUploadDefinition(fileUpload(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(path);
  });
});

describe('photo_upload · validateDefinition', () => {
  it('accepts a well-formed definition', () => {
    expect(validatePhotoUploadDefinition(photoUpload()).ok).toBe(true);
  });

  const invalid: Array<[string, Partial<PhotoUploadDefinition>, string]> = [
    ['no stem', { stemRich: '' }, 'stemRich'],
    ['negative marking', { negativeMarks: 1 }, 'negativeMarks'],
    ['zero images', { payload: { maxImages: 0 } }, 'payload.maxImages'],
    ['more images than the ceiling', { payload: { maxImages: 99 } }, 'payload.maxImages'],
    ['a minimum above the maximum', { payload: { maxImages: 2, minImages: 5 } }, 'payload.minImages'],
  ];

  it.each(invalid)('rejects %s', (_label, overrides, path) => {
    const result = validatePhotoUploadDefinition(photoUpload(overrides));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((e) => e.path)).toContain(path);
  });
});

describe('the artifact response shape', () => {
  const cases: Array<[string, unknown, { artifactIds: string[] } | null | 'invalid']> = [
    ['null', null, null],
    ['an empty list as unanswered', { artifactIds: [] }, null],
    ['a cleared list as unanswered', { artifactIds: null }, null],
    ['one file', { artifactIds: ['a'] }, { artifactIds: ['a'] }],
    ['several', { artifactIds: ['a', 'b'] }, { artifactIds: ['a', 'b'] }],
    ['a non-array', { artifactIds: 'a' }, 'invalid'],
    ['a numeric id', { artifactIds: [7] }, 'invalid'],
    ['a duplicated id', { artifactIds: ['a', 'a'] }, 'invalid'],
    ['a blank id', { artifactIds: [' '] }, 'invalid'],
    ['a non-object', 'a', 'invalid'],
  ];

  it.each(cases)('file_upload handles %s', (_label, input, expected) => {
    const result = validateFileUploadResponse(input);
    if (expected === 'invalid') {
      expect(result.ok).toBe(false);
      return;
    }
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toEqual(expected);
  });

  it('photo_upload caps the list at the photo ceiling', () => {
    const tooMany = { artifactIds: Array.from({ length: 9 }, (_, i) => `a${i}`) };
    expect(validatePhotoUploadResponse(tooMany).ok).toBe(false);
    const enough = { artifactIds: Array.from({ length: 8 }, (_, i) => `a${i}`) };
    expect(validatePhotoUploadResponse(enough).ok).toBe(true);
  });
});

describe('file and photo answers · grade', () => {
  it.each([
    ['an attached file', { artifactIds: ['a'] }],
    ['nothing attached', null],
    ['an empty list', { artifactIds: [] }],
  ])('file_upload returns needs_manual for %s', (_label, value) => {
    expect(fileUploadHandler.grade(value as never, {} as never, policy())).toBe(NEEDS_MANUAL);
  });

  it.each([
    ['attached photos', { artifactIds: ['a', 'b'] }],
    ['nothing attached', null],
  ])('photo_upload returns needs_manual for %s', (_label, value) => {
    expect(photoUploadHandler.grade(value as never, {} as never, policy())).toBe(NEEDS_MANUAL);
  });
});
