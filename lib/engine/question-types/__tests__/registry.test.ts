import { describe, expect, it } from 'vitest';
import {
  QUESTION_TYPES,
  getHandler,
  gradeResponse,
  isQuestionTypeKey,
  policyFor,
  resolveHandler,
  toCandidatePayload,
  validateDefinition,
} from '../index';
import { QUESTION_TYPE_KEYS, type QuestionTypeKey, type QuestionVersionLike } from '../../types';
import { trueFalsePayload } from '../true-false';

const OPTIONS = [
  { id: 'a', text: 'A' },
  { id: 'b', text: 'B' },
  { id: 'c', text: 'C' },
];

/** One valid version per type, used to exercise the dispatching helpers. */
const VERSIONS: Record<QuestionTypeKey, QuestionVersionLike<never, never>> = {
  mcq_single: {
    id: 'v-single',
    type: 'mcq_single',
    stemRich: 'Pick one',
    payload: { options: OPTIONS },
    answerKey: { correctOptionId: 'a' },
    defaultMarks: 4,
    negativeMarks: 1,
  } as never,
  mcq_multi: {
    id: 'v-multi',
    type: 'mcq_multi',
    stemRich: 'Pick several',
    payload: { options: OPTIONS },
    answerKey: { correctOptionIds: ['a', 'b'] },
    defaultMarks: 4,
    negativeMarks: 2,
  } as never,
  true_false: {
    id: 'v-tf',
    type: 'true_false',
    stemRich: 'True or false',
    payload: trueFalsePayload(),
    answerKey: { correctOptionId: 'true' },
    defaultMarks: 1,
    negativeMarks: 0,
  } as never,
  numeric: {
    id: 'v-num',
    type: 'numeric',
    stemRich: 'Enter a number',
    payload: { tolerance: { mode: 'absolute', value: 0.5 } },
    answerKey: { expected: 42 },
    defaultMarks: 4,
    negativeMarks: 1,
  } as never,
  matching: {
    id: 'v-match',
    type: 'matching',
    stemRich: 'Match each country to its capital',
    payload: {
      prompts: [
        { id: 'p1', text: 'India' },
        { id: 'p2', text: 'Japan' },
      ],
      targets: [
        { id: 't1', text: 'New Delhi' },
        { id: 't2', text: 'Tokyo' },
        { id: 't3', text: 'Lima' },
      ],
    },
    answerKey: {
      pairs: [
        { promptId: 'p1', targetId: 't1' },
        { promptId: 'p2', targetId: 't2' },
      ],
    },
    defaultMarks: 4,
    negativeMarks: 2,
  } as never,
  ordering: {
    id: 'v-order',
    type: 'ordering',
    stemRich: 'Put these into order',
    payload: {
      items: [
        { id: 'i1', text: 'First' },
        { id: 'i2', text: 'Second' },
        { id: 'i3', text: 'Third' },
      ],
    },
    answerKey: { order: ['i1', 'i2', 'i3'] },
    defaultMarks: 3,
    negativeMarks: 1,
  } as never,
  // Pass 8 — manually marked. No answer key, and no negative marking.
  essay: {
    id: 'v-essay',
    type: 'essay',
    stemRich: 'Discuss the causes of inflation.',
    payload: { wordLimit: 500 },
    answerKey: {},
    defaultMarks: 10,
    negativeMarks: 0,
  } as never,
  file_upload: {
    id: 'v-file',
    type: 'file_upload',
    stemRich: 'Upload your spreadsheet.',
    payload: { accept: ['.pdf'], maxFiles: 1 },
    answerKey: {},
    defaultMarks: 8,
    negativeMarks: 0,
  } as never,
  photo_upload: {
    id: 'v-photo',
    type: 'photo_upload',
    stemRich: 'Photograph your working.',
    payload: { maxImages: 3 },
    answerKey: {},
    defaultMarks: 6,
    negativeMarks: 0,
  } as never,
};

describe('registry', () => {
  it('registers every MVP question type', () => {
    expect(Object.keys(QUESTION_TYPES).sort()).toEqual([...QUESTION_TYPE_KEYS].sort());
  });

  it.each([...QUESTION_TYPE_KEYS])('%s handler reports its own key', (key) => {
    expect(getHandler(key).key).toBe(key);
  });

  it.each([...QUESTION_TYPE_KEYS])('%s implements the whole interface', (key) => {
    const handler = getHandler(key);
    expect(typeof handler.validateDefinition).toBe('function');
    expect(typeof handler.toCandidatePayload).toBe('function');
    expect(typeof handler.validateResponse).toBe('function');
    expect(typeof handler.grade).toBe('function');
  });

  it('is frozen, so a handler cannot be swapped at runtime', () => {
    expect(Object.isFrozen(QUESTION_TYPES)).toBe(true);
  });

  /**
   * `essay` used to be the example of an unknown type here. Pass 8 made it a
   * real one, which is why this list now uses a type nothing will ever add:
   * an exhaustive registry means every plausible name eventually becomes valid,
   * and a placeholder that can be overtaken is a test that quietly stops
   * testing.
   */
  it.each(['not_a_type', 'MCQ_SINGLE', '', null, undefined, 7])(
    'rejects %p as a type key',
    (key) => {
      expect(isQuestionTypeKey(key)).toBe(false);
      expect(resolveHandler(key).ok).toBe(false);
    },
  );
});

describe('validateDefinition dispatch', () => {
  it.each([...QUESTION_TYPE_KEYS])('accepts a valid %s definition', (key) => {
    const { id: _id, ...definition } = VERSIONS[key];
    expect(validateDefinition(definition).ok).toBe(true);
  });

  it('rejects an unknown type with a helpful message', () => {
    const result = validateDefinition({
      type: 'not_a_type',
      stemRich: 'Discuss',
      payload: {},
      answerKey: {},
      defaultMarks: 10,
      negativeMarks: 0,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors[0]?.message).toContain('unknown question type');
      expect(result.errors[0]?.message).toContain('mcq_single');
    }
  });
});

describe('toCandidatePayload dispatch', () => {
  it.each([...QUESTION_TYPE_KEYS])('%s candidate view carries no answer key', (key) => {
    const result = toCandidatePayload(VERSIONS[key]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    const serialised = JSON.stringify(result.value);
    for (const leak of [
      'answerKey',
      'correctOptionId',
      'correctOptionIds',
      'expected',
      // matching's key is a list of pairs; ordering's is a list called "order".
      'pairs',
      '"order"',
    ]) {
      expect(serialised).not.toContain(leak);
    }
    expect(result.value.questionVersionId).toBe(VERSIONS[key].id);
  });
});

describe('gradeResponse dispatch', () => {
  it('grades a correct single-choice answer', () => {
    const result = gradeResponse(VERSIONS.mcq_single, { selectedOptionId: 'a' });
    expect(result).toEqual({ ok: true, value: { score: 4, maxMarks: 4 } });
  });

  it('grades a wrong single-choice answer', () => {
    const result = gradeResponse(VERSIONS.mcq_single, { selectedOptionId: 'b' });
    if (!result.ok) throw new Error('expected ok');
    expect(result.value.score).toBe(-1);
  });

  it('honours the partial-credit policy for multi-choice', () => {
    expect(gradeResponse(VERSIONS.mcq_multi, { selectedOptionIds: ['a'] }, 'none')).toMatchObject({
      value: { score: -2 },
    });
    expect(gradeResponse(VERSIONS.mcq_multi, { selectedOptionIds: ['a'] }, 'partial')).toMatchObject(
      { value: { score: 2 } },
    );
    expect(
      gradeResponse(VERSIONS.mcq_multi, { selectedOptionIds: ['a', 'c'] }, 'partial_with_penalty'),
    ).toMatchObject({ value: { score: -2 } });
  });

  it('passes the payload tolerance through for numeric items', () => {
    expect(gradeResponse(VERSIONS.numeric, { value: 42.4 })).toMatchObject({ value: { score: 4 } });
    expect(gradeResponse(VERSIONS.numeric, { value: 43 })).toMatchObject({ value: { score: -1 } });
  });

  /**
   * Pass 8 splits this in two, and the split is the point.
   *
   * An unanswered AUTO item scores 0. An unanswered MANUAL item scores
   * `needs_manual` — a machine deciding that a blank essay is worth nothing
   * sounds harmless until the blank was a photograph that failed to upload.
   */
  it.each([...QUESTION_TYPE_KEYS].filter((key) => !QUESTION_TYPES[key].manual))(
    'scores an unanswered %s item as zero',
    (key) => {
      const result = gradeResponse(VERSIONS[key], null);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.score).toBe(0);
    },
  );

  it.each([...QUESTION_TYPE_KEYS].filter((key) => QUESTION_TYPES[key].manual))(
    'sends an unanswered %s item to a human rather than scoring it',
    (key) => {
      const result = gradeResponse(VERSIONS[key], null);
      if (!result.ok) throw new Error('expected ok');
      expect(result.value.score).toBe('needs_manual');
    },
  );

  it('refuses to score a malformed response rather than guessing', () => {
    const result = gradeResponse(VERSIONS.mcq_single, { selectedOptionId: 42 });
    expect(result.ok).toBe(false);
  });

  it('refuses an unknown question type', () => {
    const broken = { ...VERSIONS.mcq_single, type: 'not_a_type' } as never;
    expect(gradeResponse(broken, null).ok).toBe(false);
  });
});

describe('policyFor', () => {
  it('derives the policy from the version marks', () => {
    expect(policyFor(VERSIONS.mcq_single)).toEqual({
      maxMarks: 4,
      negativeMarks: 1,
      partialCredit: 'none',
    });
  });

  it('accepts a partial-credit override', () => {
    expect(policyFor(VERSIONS.mcq_multi, 'partial_with_penalty').partialCredit).toBe(
      'partial_with_penalty',
    );
  });
});
