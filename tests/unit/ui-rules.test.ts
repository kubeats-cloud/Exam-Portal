import { describe, expect, it } from 'vitest';
import { DraftQuestionRow } from '@/lib/contracts';
import { INTEGRITY_EVENT_TYPES } from '@/lib/engine';
import { validateDraftRows } from '@/lib/services/imports/drafts';
import {
  completeOrder,
  nextGap,
  removeGapMarker,
} from '@/app/(examiner)/examiner/banks/[bankId]/new/compose-rules';
import {
  changeType,
  draftProblems,
  gapAnswers,
  withGapAnswer,
} from '@/app/(examiner)/examiner/import/drafts/[draftId]/draft-rules';
import {
  eventLabel,
  everyInterval,
  submittedCount,
  timeLeft,
  wholeMinutes,
} from '@/app/(invigilator)/invigilator/board-format';
import { canOpen, openLabel } from '@/app/(student)/student/open-label';
import { writtenAnswer } from '@/app/(student)/student/results/[attemptId]/written-answer';

describe('authoring gaps', () => {
  it('inserts the first missing marker, and a new gap only when none is missing', () => {
    expect(nextGap('', 1)).toBe(1);
    expect(nextGap('a [[1]] b', 1)).toBe(2);
    expect(nextGap('a [[1]] b [[3]]', 3)).toBe(2);
  });

  it('renumbers the sentence when a gap is removed', () => {
    expect(removeGapMarker('A [[1]] b [[2]] c [[3]].', 2)).toBe('A [[1]] b c [[2]].');
    expect(removeGapMarker('[[1]] is [[2]]', 1)).toBe('is [[1]]');
  });

  it('keeps the author’s order and adds the items it lacks', () => {
    expect(completeOrder(['C', 'A'], ['A', 'B', 'C'])).toEqual(['C', 'A', 'B']);
    expect(completeOrder(['C', 'A', 'B'], ['A', 'B'])).toEqual(['A', 'B']);
  });
});

describe('reviewing a draft', () => {
  const draft = (change: Partial<DraftQuestionRow>) =>
    DraftQuestionRow.parse({ ordinal: 1, stem: 'Question?', marks: '1', ...change });

  it('a fill-in-the-blank draft becomes importable once every gap is answered', () => {
    let row = draft({ type: 'fill_in_blank', stem: 'Capital [[1]], currency [[2]].' });
    expect(gapAnswers(row)).toEqual(['', '']);
    row = { ...row, correct: withGapAnswer(row, 0, 'Paris') };
    expect(draftProblems(row)).toEqual(['needs an answer for every gap']);
    row = { ...row, correct: withGapAnswer(row, 1, 'euro; EUR') };
    expect(draftProblems(row)).toEqual([]);
    expect(validateDraftRows([row]).allClean).toBe(true);
  });

  it('shows an answer whose gap has gone, and drops it once cleared', () => {
    const row = draft({ type: 'fill_in_blank', stem: 'Only [[1]].', correct: 'a|b' });
    expect(draftProblems(row)).toEqual(['has more answers than gaps']);
    expect(withGapAnswer(row, 1, '')).toBe('a');
    expect(withGapAnswer(draft({ ...row, correct: 'a' }), 0, '')).toBe('');
  });

  it('a change of type leaves nothing behind that blocks the import', () => {
    const row = draft({
      type: 'mcq_single',
      correct: 'B',
      flags: ['needs_options', 'needs_answer_key', 'short_stem'],
    });
    const essay = { ...row, ...changeType(row, 'essay') };
    expect(essay.correct).toBe('');
    expect(essay.flags).toEqual(['short_stem']);
    expect(validateDraftRows([essay]).allClean).toBe(true);
    expect(changeType(row, 'mcq_multi').correct).toBeUndefined();
  });

  it('asks for options to be cleared on a type that has none', () => {
    expect(draftProblems(draft({ type: 'numeric', correct: '4', options: ['x'] }))).toHaveLength(1);
  });
});

describe('the invigilator’s figures', () => {
  it('reads the time left in seconds', () => {
    expect(timeLeft(3_725)).toBe('01:02:05');
  });

  it('refuses a minutes box that holds no whole number of minutes', () => {
    expect(['', '0', '1.5', '-3', '241', 'x'].map((raw) => wholeMinutes(raw, 240))).toEqual(
      Array(6).fill(null),
    );
    expect(wholeMinutes('20', 240)).toBe(20);
  });

  it('counts a paper awaiting marking as submitted', () => {
    const rows = ['SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL', 'IN_PROGRESS', 'PRECREATED'];
    expect(submittedCount(rows.map((status) => ({ status })))).toBe(3);
  });

  it('names every event, and an unknown one readably', () => {
    for (const type of INTEGRITY_EVENT_TYPES) expect(eventLabel(type)).not.toMatch(/_/);
    expect(eventLabel('something_new')).toBe('Something new');
  });

  it('says an interval in words', () => {
    expect([30, 60, 300].map(everyInterval)).toEqual([
      'every 30 seconds',
      'every minute',
      'every 5 minutes',
    ]);
  });
});

describe('opening an exam', () => {
  it('does not call a closed exam "not open yet"', () => {
    expect(openLabel('before', false)).toBe('Not open yet');
    expect(openLabel('open', false)).toBe('Start readiness checks');
    expect(openLabel('after', false)).toBe('Closed');
    expect(canOpen('after', false)).toBe(false);
  });

  it('lets a started paper be resumed after the window closes', () => {
    expect(openLabel('after', true)).toBe('Resume examination');
    expect(canOpen('after', true)).toBe(true);
  });
});

describe('a written answer in the review', () => {
  it('reads text, code and files, and nothing from an empty response', () => {
    expect(writtenAnswer({ text: 'Hello' })).toEqual({ kind: 'text', text: 'Hello' });
    expect(writtenAnswer({ language: 'python3', source: 'x' })).toMatchObject({ kind: 'code' });
    expect(writtenAnswer({ artifactIds: ['a', 'b'] })).toEqual({ kind: 'files', count: 2 });
    for (const value of [null, {}, { text: '  ' }, { artifactIds: [] }]) {
      expect(writtenAnswer(value)).toBeNull();
    }
  });
});
