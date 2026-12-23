import { isManualType, type DraftQuestionRow, type QuestionType } from '@/lib/contracts';
import { blankMarkersIn } from '@/lib/engine';

/**
 * What the review screen can tell about a draft before the server is asked.
 *
 * Only what would stop the import. The server re-validates every row on commit
 * and is the authority; these exist so the screen reacts as the reviewer types.
 */

const CHOICE_TYPES: readonly QuestionType[] = ['mcq_single', 'mcq_multi', 'true_false'];

/** Whether the option columns belong to this type. The importer refuses them on the rest. */
export function takesOptions(type: QuestionType): boolean {
  return !isManualType(type) && type !== 'numeric' && type !== 'fill_in_blank';
}

/**
 * The accepted answers per gap, from the `correct` cell: gaps are separated by
 * `|`, alternatives within a gap by `;`. An answer left over from a gap that is
 * no longer in the sentence is still returned, so that it can be seen and cleared.
 */
export function gapAnswers(row: Pick<DraftQuestionRow, 'stem' | 'correct'>): string[] {
  const parts = row.correct.trim() === '' ? [] : row.correct.split(/[|\r\n]/);
  const count = Math.max(blankMarkersIn(row.stem).length, parts.length);
  return Array.from({ length: count }, (_unused, index) => (parts[index] ?? '').trimStart());
}

/** The `correct` cell with one gap's answers replaced. */
export function withGapAnswer(
  row: Pick<DraftQuestionRow, 'stem' | 'correct'>,
  index: number,
  value: string,
): string {
  const answers = gapAnswers(row);
  // The separator between gaps cannot be part of an answer.
  answers[index] = value.replace(/[|\r\n]/g, '');

  const gaps = blankMarkersIn(row.stem).length;
  while (answers.length > gaps && answers[answers.length - 1]?.trim() === '') answers.pop();

  return answers.every((answer) => answer.trim() === '') ? '' : answers.join('|');
}

/** Changes the type, dropping what the new type cannot carry. */
export function changeType(row: DraftQuestionRow, type: QuestionType): Partial<DraftQuestionRow> {
  const sameAnswer = CHOICE_TYPES.includes(row.type) && CHOICE_TYPES.includes(type);
  return {
    type,
    // "B" is an option letter; as a numeric or gap answer it would be a wrong key.
    ...(sameAnswer ? {} : { correct: '' }),
    // These two block the import, and only make sense for a type that has the field.
    flags: row.flags.filter(
      (flag) =>
        !(flag === 'needs_options' && !takesOptions(type)) &&
        !(flag === 'needs_answer_key' && isManualType(type)),
    ),
  };
}

/** What still stops this question being imported. */
export function draftProblems(row: DraftQuestionRow): string[] {
  const problems: string[] = [];
  if (row.stem.trim() === '') problems.push('the question text is empty');

  const filled = row.options.filter((option) => option.trim() !== '').length;
  if (takesOptions(row.type)) {
    if (filled < 2) problems.push('needs at least two options');
  } else if (filled > 0) {
    problems.push('this type has no options, so clear them');
  }

  // A person marks these, so there is no answer to give.
  if (isManualType(row.type)) return problems;

  if (row.type === 'fill_in_blank') {
    const gaps = blankMarkersIn(row.stem).length;
    const answers = gapAnswers(row);
    if (gaps === 0) problems.push('write [[1]] in the question text where the answer goes');
    else if (answers.length > gaps) problems.push('has more answers than gaps');
    else if (answers.some((answer) => answer.replace(/;/g, '').trim() === '')) {
      problems.push('needs an answer for every gap');
    }
  } else if (row.correct.trim() === '') {
    problems.push('needs an answer');
  }
  return problems;
}
