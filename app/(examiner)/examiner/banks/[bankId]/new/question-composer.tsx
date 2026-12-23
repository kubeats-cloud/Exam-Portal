'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  isManualType,
  QUESTION_TYPE_LABELS,
  QuestionType,
  type CandidateQuestion,
  type MediaRef,
  type QuestionType as QuestionTypeKey,
  type RubricCriterion,
} from '@/lib/contracts';
import { blankMarkersIn, normaliseBlankText, screenBlankPattern } from '@/lib/engine';
import { QuestionView } from '@/app/_components/question-view';
import { completeOrder, nextGap, removeGapMarker } from './compose-rules';
import { ImageField as ImageFieldFor } from './image-field';

/**
 * The authoring form (Pass 7).
 *
 * Three things it is, in order of importance:
 *
 *   1. **Not a validator.** It assembles a `QuestionDefinitionInput` and POSTs
 *      it. Whether the result is a valid question is decided by Zod and then by
 *      `lib/engine` on the server — the same two layers every import row goes
 *      through — and the errors shown below are the ones the server returned.
 *      A second, friendlier copy of those rules in here is how a form starts
 *      accepting things the bank will not.
 *   2. **Showing the candidate's view.** The preview is `QuestionView`, the
 *      component the exam runner renders, for the Pass 6 reason: "as the student
 *      will see it" has to be a shared component rather than a second renderer
 *      that drifts.
 *   3. **Explicit about what cannot be previewed.** The preview shows the
 *      AUTHORED order. A real candidate sees matching columns and an ordering
 *      sequence shuffled from their own attempt seed, and saying so is more
 *      honest than inventing a shuffle here that no candidate will ever see.
 *
 * Option / prompt / target / item ids are the letters A, B, C… and P1, P2… —
 * exactly what the XLSX template produces — so a question typed here and the
 * same question imported from a sheet are the same rows.
 */

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;

interface Entry {
  id: string;
  text: string;
}

/** A rubric row as typed. Points stay TEXT, or "1." becomes 1 and 1.5 becomes 15. */
type CriterionDraft = Omit<RubricCriterion, 'maxPoints'> & { maxPoints: string };

const blankEntries = (count: number): Entry[] =>
  LETTERS.slice(0, count).map((id) => ({ id, text: '' }));

/**
 * `true_false` is an mcq_single constrained to exactly two options, so the form
 * supplies the canonical pair rather than letting an author type four and be
 * refused by the engine for a rule the screen never mentioned.
 *
 * Ids 'true' / 'false' match `trueFalsePayload()` in lib/engine, which is what
 * the XLSX import synthesises — so a true/false question typed here and one
 * imported from a sheet are the same rows.
 */
const TRUE_FALSE_ENTRIES: Entry[] = [
  { id: 'true', text: 'True' },
  { id: 'false', text: 'False' },
];

export function QuestionComposer({ bankId, bankName }: { bankId: string; bankName: string }) {
  const router = useRouter();

  const [type, setType] = useState<QuestionTypeKey>('mcq_single');
  const [stem, setStem] = useState('');
  const [marks, setMarks] = useState('1');
  const [negative, setNegative] = useState('0');
  const [tags, setTags] = useState('');
  const [difficulty, setDifficulty] = useState('');
  const [externalRef, setExternalRef] = useState('');

  // Choice types, and matching's targets / ordering's items — all one list.
  const [options, setOptions] = useState<Entry[]>(blankEntries(4));
  const [correctOne, setCorrectOne] = useState('A');
  const [correctMany, setCorrectMany] = useState<string[]>([]);

  // matching
  const [prompts, setPrompts] = useState<Entry[]>([
    { id: 'P1', text: '' },
    { id: 'P2', text: '' },
  ]);
  const [pairing, setPairing] = useState<Record<string, string>>({});

  // ordering — the correct sequence, as ids
  const [sequence, setSequence] = useState<string[]>(['A', 'B', 'C', 'D']);

  // Pass 8 — the manually marked types
  const [wordLimit, setWordLimit] = useState('');
  const [minWords, setMinWords] = useState('');
  const [accept, setAccept] = useState('.pdf');
  const [maxFiles, setMaxFiles] = useState('1');
  const [maxImages, setMaxImages] = useState('3');
  const [criteria, setCriteria] = useState<CriterionDraft[]>([
    { id: 'c1', label: '', maxPoints: '1' },
  ]);
  const [rubricNotes, setRubricNotes] = useState('');

  // numeric
  const [expected, setExpected] = useState('');
  const [tolerance, setTolerance] = useState('0');
  const [toleranceMode, setToleranceMode] = useState<'absolute' | 'relative'>('absolute');
  const [unit, setUnit] = useState('');

  // Pass 15 — fill in the blank.
  const [fibBlanks, setFibBlanks] = useState<BlankDraft[]>([newBlankDraft(0)]);

  const [stemImage, setStemImage] = useState<MediaRef | null>(null);
  const [partImages, setPartImages] = useState<Record<string, MediaRef>>({});
  const [imageTarget, setImageTarget] = useState<string>('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<Array<{ path: string; message: string }>>([]);

  const filledOptions = options.filter((option) => option.text.trim() !== '');
  const filledPrompts = prompts.filter((prompt) => prompt.text.trim() !== '');

  /* The answer as SHOWN is the answer that is sent: an option that has been
     removed or emptied drops out of all of these. */
  const filledIds = filledOptions.map((option) => option.id);
  const shownCorrectOne = filledIds.includes(correctOne) ? correctOne : '';
  const shownOrder = completeOrder(sequence, filledIds);
  const shownPair = (promptId: string) => {
    const target = pairing[promptId] ?? '';
    return filledIds.includes(target) ? target : '';
  };

  /** Everything an image can be pinned to, for the attach-to picker. */
  const attachTargets = (() => {
    if (type === 'matching') {
      return [
        ...filledPrompts.map((p) => ({ id: p.id, label: `Prompt ${p.id}: ${p.text}` })),
        ...filledOptions.map((o) => ({ id: o.id, label: `Target ${o.id}: ${o.text}` })),
      ];
    }
    if (isManualType(type) || type === 'numeric' || type === 'fill_in_blank') return [];
    const noun = type === 'ordering' ? 'Item' : 'Option';
    return filledOptions.map((o) => ({ id: o.id, label: `${noun} ${o.id}: ${o.text}` }));
  })();

  /** The payload and key, in the shape the API and the engine expect. */
  function buildDefinition() {
    const parts = Object.fromEntries(
      Object.entries(partImages).filter(([id]) => attachTargets.some((target) => target.id === id)),
    );
    const media = {
      ...(stemImage ? { stem: stemImage } : {}),
      ...(Object.keys(parts).length > 0 ? { parts } : {}),
    };
    const mediaField = Object.keys(media).length > 0 ? { media } : {};

    const base = {
      stemRich: stem.trim(),
      defaultMarks: Number(marks),
      negativeMarks: Number(negative),
    };

    switch (type) {
      /**
       * Pass 8. All three carry an EMPTY answer key, and that is a real rule
       * rather than a formality: marking guidance belongs in the rubric, which
       * has its own column, its own grant and its own reader. A model answer
       * hidden in `answer_key_jsonb` would be readable only by
       * `get_answer_key()` — which the marking screen does not call.
       */
      case 'essay':
        return {
          ...base,
          type,
          payload: {
            ...(wordLimit.trim() === '' ? {} : { wordLimit: Number(wordLimit) }),
            ...(minWords.trim() === '' ? {} : { minWords: Number(minWords) }),
            ...mediaField,
          },
          answerKey: {},
          negativeMarks: 0,
        };
      case 'file_upload':
        return {
          ...base,
          type,
          payload: {
            accept: accept
              .split(/[,\s]+/)
              .map((entry) => entry.trim().toLowerCase())
              .filter((entry) => entry !== ''),
            ...(maxFiles.trim() === '' ? {} : { maxFiles: Number(maxFiles) }),
            ...mediaField,
          },
          answerKey: {},
          negativeMarks: 0,
        };
      case 'photo_upload':
        return {
          ...base,
          type,
          payload: {
            ...(maxImages.trim() === '' ? {} : { maxImages: Number(maxImages) }),
            ...mediaField,
          },
          answerKey: {},
          negativeMarks: 0,
        };
      case 'fill_in_blank':
        return {
          ...base,
          type,
          payload: {
            blanks: fibBlanks.map((blank, index) => ({
              id: `B${index + 1}`,
              ...(blank.label.trim() === '' ? {} : { label: blank.label.trim() }),
              weight: Number(blank.weight),
              normalization: {
                trim: blank.trim,
                caseSensitive: blank.caseSensitive,
                collapseSpaces: blank.collapseSpaces,
              },
            })),
            ...mediaField,
          },
          answerKey: {
            blanks: fibBlanks.map((blank, index) => ({
              id: `B${index + 1}`,
              accepted: acceptedList(blank.accepted),
              ...(blank.pattern.trim() === '' ? {} : { pattern: blank.pattern.trim() }),
            })),
          },
        };
      case 'numeric':
        return {
          ...base,
          type,
          payload: {
            tolerance: { mode: toleranceMode, value: Number(tolerance) },
            ...(unit.trim() === '' ? {} : { unit: unit.trim() }),
            ...mediaField,
          },
          answerKey: { expected: Number(expected) },
        };
      case 'matching':
        return {
          ...base,
          type,
          payload: { prompts: filledPrompts, targets: filledOptions, ...mediaField },
          answerKey: {
            pairs: filledPrompts.map((prompt) => ({
              promptId: prompt.id,
              targetId: shownPair(prompt.id),
            })),
          },
        };
      case 'ordering':
        return {
          ...base,
          type,
          payload: { items: filledOptions, ...mediaField },
          answerKey: { order: shownOrder },
        };
      case 'mcq_multi':
        return {
          ...base,
          type,
          payload: { options: filledOptions, ...mediaField },
          answerKey: { correctOptionIds: correctMany.filter((id) => filledIds.includes(id)) },
        };
      default:
        return {
          ...base,
          type,
          payload: { options: filledOptions, ...mediaField },
          answerKey: { correctOptionId: shownCorrectOne },
        };
    }
  }

  /** The candidate's view, in the AUTHORED order. See the header note. */
  const preview: CandidateQuestion = (() => {
    const definition = buildDefinition();
    const { media, ...rest } = definition.payload as { media?: unknown };
    return {
      attemptItemId: 'preview',
      position: 1,
      sectionId: null,
      type: definition.type,
      stemRich: definition.stemRich || 'Your question will appear here.',
      payload: { ...rest, ...(media ? { media } : {}) },
      maxMarks: Number.isFinite(definition.defaultMarks) ? definition.defaultMarks : 0,
      negativeMarks: Number.isFinite(definition.negativeMarks) ? definition.negativeMarks : 0,
    };
  })();

  async function save() {
    setError(null);
    setDetails([]);

    /* Two blanks the server cannot see: an empty number would arrive as 0, a
       valid answer nobody typed, and an unchosen option as an unnamed id. */
    if (type === 'numeric' && expected.trim() === '') {
      setError('Enter the correct value.');
      return;
    }
    if ((type === 'mcq_single' || type === 'true_false') && shownCorrectOne === '') {
      setError('Choose the correct option.');
      return;
    }

    setBusy(true);

    try {
      const response = await fetch(`/api/v1/banks/${bankId}/questions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          definition: buildDefinition(),
          meta: {
            tags: tags
              .split(/[,;|]/)
              .map((tag) => tag.trim())
              .filter((tag) => tag.length > 0),
            difficulty: difficulty === '' ? null : Number(difficulty),
            section: null,
            externalRef: externalRef.trim() === '' ? null : externalRef.trim(),
          },
          /**
           * Pass 8. Sent only for a manually marked type, and refused by the
           * database for any other: a rubric on an auto-marked question is
           * guidance nobody will ever be shown.
           */
          ...(isManualType(type) && criteria.some((c) => c.label.trim() !== '')
            ? {
                rubric: {
                  criteria: criteria
                    .filter((c) => c.label.trim() !== '')
                    .map((c) => ({
                      id: c.id,
                      label: c.label.trim(),
                      maxPoints: Number(c.maxPoints),
                      ...(c.guidance && c.guidance.trim() !== ''
                        ? { guidance: c.guidance.trim() }
                        : {}),
                    })),
                  ...(rubricNotes.trim() === '' ? {} : { notes: rubricNotes.trim() }),
                },
              }
            : {}),
        }),
      });

      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        const body = payload as {
          error?: string;
          details?: Array<{ path?: string; message: string }> | null;
        };
        setError(body.error ?? 'The question could not be saved');
        setDetails((body.details ?? []).map((d) => ({ path: d.path ?? '', message: d.message })));
        return;
      }

      router.push(`/examiner/banks/${bankId}`);
      router.refresh();
    } catch {
      setError('Network error. Nothing was saved.');
    } finally {
      setBusy(false);
    }
  }

  /**
   * Writes the first missing marker into the stem, adding a gap if none is missing.
   *
   * Appended at the end, because the textarea's caret position is not something
   * a controlled component tracks and guessing it wrong would drop `[[2]]` into
   * the middle of a word. An author moves it; the inline check below tells them
   * if they forget.
   */
  function insertBlank() {
    const next = nextGap(stem, fibBlanks.length);
    if (next > fibBlanks.length) {
      /* The id is only a React key, so it must be one no gap has: the payload
         numbers the gaps by position. */
      const used = Math.max(0, ...fibBlanks.map((blank) => Number(blank.id.slice(1))));
      setFibBlanks([...fibBlanks, newBlankDraft(used)]);
    }
    setStem((current) => `${current.trimEnd()} [[${next}]]`.trim());
  }

  function setEntry(list: Entry[], setList: (next: Entry[]) => void, id: string, text: string) {
    setList(list.map((entry) => (entry.id === id ? { ...entry, text } : entry)));
  }

  const listNoun = type === 'matching' ? 'Target' : type === 'ordering' ? 'Item' : 'Option';

  return (
    <>
      <form
        className="panel"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2>New question in {bankName}</h2>

        {error ? (
          <div className="alert" role="alert" data-testid="compose-error">
            <p style={{ margin: 0 }}>{error}</p>
            {details.length > 0 ? (
              <ul>
                {details.map((detail, index) => (
                  <li key={index}>
                    {detail.path ? <code>{detail.path}</code> : null} {detail.message}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        <label className="field" htmlFor="type">
          <span>Question type</span>
          <select
            id="type"
            value={type}
            data-testid="question-type"
            onChange={(event) => {
              const next = QuestionType.parse(event.target.value);

              /**
               * Switching INTO or OUT OF true_false rebuilds the list.
               *
               * true_false is exactly two options with fixed ids, so the form
               * supplies them; every other choice type starts from four blanks.
               * Without this an author would type four options, pick one, and be
               * told by the engine that true/false takes two — a rule the screen
               * had never mentioned.
               */
              if (next === 'true_false' && type !== 'true_false') {
                setOptions(TRUE_FALSE_ENTRIES);
                setCorrectOne('true');
                setSequence(TRUE_FALSE_ENTRIES.map((entry) => entry.id));
              } else if (next !== 'true_false' && type === 'true_false') {
                const blanks = blankEntries(4);
                setOptions(blanks);
                setCorrectOne('A');
                setSequence(blanks.map((entry) => entry.id));
              }

              setType(next);
              // An image pinned to an option of a different type's list would be
              // an id the new payload does not contain, which the engine refuses.
              setPartImages({});
              setImageTarget('');
              // Pass 8: a rubric belongs to a manually marked type and nowhere
              // else — a CHECK constraint says so — so leaving one behind would
              // be refused at the database with a confusing message.
              if (!isManualType(next)) {
                setCriteria([{ id: 'c1', label: '', maxPoints: '1' }]);
                setRubricNotes('');
              }
            }}
          >
            {QuestionType.options.map((option) => (
              <option key={option} value={option}>
                {QUESTION_TYPE_LABELS[option]}
              </option>
            ))}
          </select>
        </label>

        <label className="field" htmlFor="stem">
          <span>Question stem</span>
          <textarea
            id="stem"
            rows={3}
            value={stem}
            maxLength={10_000}
            data-testid="question-stem-input"
            onChange={(event) => setStem(event.target.value)}
          />
        </label>

        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <label className="field" htmlFor="marks" style={{ flex: '1 1 8rem' }}>
            <span>Marks</span>
            <input
              id="marks"
              type="text"
              inputMode="decimal"
              value={marks}
              data-testid="marks"
              onChange={(event) => setMarks(event.target.value)}
            />
          </label>
          <label className="field" htmlFor="negative" style={{ flex: '1 1 8rem' }}>
            <span>Negative marks</span>
            <input
              id="negative"
              type="text"
              inputMode="decimal"
              value={isManualType(type) ? '0' : negative}
              /*
               * Pass 8: a marker awards out of the item's total, and there is no
               * wrong-answer event for a penalty to attach to. The engine and
               * the Zod contract both refuse a non-zero value, so offering the
               * field would be the inert-control mistake Pass 6 named.
               */
              disabled={isManualType(type)}
              data-testid="negative"
              onChange={(event) => setNegative(event.target.value)}
            />
          </label>
          <label className="field" htmlFor="difficulty" style={{ flex: '1 1 8rem' }}>
            <span>Difficulty (1–5)</span>
            <input
              id="difficulty"
              type="text"
              inputMode="numeric"
              value={difficulty}
              onChange={(event) => setDifficulty(event.target.value)}
            />
          </label>
        </div>

        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <label className="field" htmlFor="tags" style={{ flex: '1 1 14rem' }}>
            <span>Tags (comma separated)</span>
            <input
              id="tags"
              type="text"
              value={tags}
              onChange={(event) => setTags(event.target.value)}
            />
          </label>
          <label className="field" htmlFor="externalRef" style={{ flex: '1 1 10rem' }}>
            <span>Reference</span>
            <input
              id="externalRef"
              type="text"
              value={externalRef}
              onChange={(event) => setExternalRef(event.target.value)}
            />
          </label>
        </div>

        {/* --- the type-specific part ------------------------------------- */}

        {isManualType(type) ? (
          <>
            {type === 'essay' ? (
              <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                <label className="field" htmlFor="wordLimit" style={{ flex: '1 1 10rem' }}>
                  <span>Suggested word limit</span>
                  <input
                    id="wordLimit"
                    type="text"
                    inputMode="numeric"
                    value={wordLimit}
                    data-testid="word-limit"
                    onChange={(event) => setWordLimit(event.target.value)}
                  />
                </label>
                <label className="field" htmlFor="minWords" style={{ flex: '1 1 10rem' }}>
                  <span>At least</span>
                  <input
                    id="minWords"
                    type="text"
                    inputMode="numeric"
                    value={minWords}
                    onChange={(event) => setMinWords(event.target.value)}
                  />
                </label>
              </div>
            ) : null}

            {type === 'essay' ? (
              <p className="muted">
                Candidates see this limit, but longer answers are still accepted.
              </p>
            ) : null}

            {type === 'file_upload' ? (
              <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                <label className="field" htmlFor="accept" style={{ flex: '1 1 14rem' }}>
                  <span>Accepted file types</span>
                  <input
                    id="accept"
                    type="text"
                    value={accept}
                    placeholder=".pdf, .docx"
                    data-testid="accept"
                    onChange={(event) => setAccept(event.target.value)}
                  />
                </label>
                <label className="field" htmlFor="maxFiles" style={{ flex: '1 1 8rem' }}>
                  <span>How many files</span>
                  <input
                    id="maxFiles"
                    type="text"
                    inputMode="numeric"
                    value={maxFiles}
                    onChange={(event) => setMaxFiles(event.target.value)}
                  />
                </label>
              </div>
            ) : null}

            {type === 'photo_upload' ? (
              <>
                <label className="field" htmlFor="maxImages" style={{ maxWidth: '10rem' }}>
                  <span>How many photos</span>
                  <input
                    id="maxImages"
                    type="text"
                    inputMode="numeric"
                    value={maxImages}
                    data-testid="max-images"
                    onChange={(event) => setMaxImages(event.target.value)}
                  />
                </label>
                <p className="muted">
                  Candidates can upload a file, use this computer&rsquo;s camera, or use their
                  phone.
                </p>
              </>
            ) : null}

            <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
              <legend>
                <strong>Marking rubric</strong>
              </legend>
              <p className="muted">
                Only markers see this. Leave it empty to give a single overall mark.
              </p>

              {criteria.map((criterion, index) => (
                <div
                  key={criterion.id}
                  style={{
                    border: '1px solid var(--border)',
                    borderRadius: 'var(--radius)',
                    padding: '0.6rem 0.9rem',
                    marginBottom: '0.6rem',
                  }}
                >
                  <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                    <label
                      className="field"
                      htmlFor={`criterion-label-${criterion.id}`}
                      style={{ flex: '1 1 16rem' }}
                    >
                      <span>Criterion {index + 1}</span>
                      <input
                        id={`criterion-label-${criterion.id}`}
                        type="text"
                        value={criterion.label}
                        placeholder="e.g. States the law correctly"
                        data-testid={`criterion-label-${criterion.id}`}
                        onChange={(event) =>
                          setCriteria(
                            criteria.map((c) =>
                              c.id === criterion.id ? { ...c, label: event.target.value } : c,
                            ),
                          )
                        }
                      />
                    </label>
                    <label
                      className="field"
                      htmlFor={`criterion-points-${criterion.id}`}
                      style={{ flex: '0 1 8rem' }}
                    >
                      <span>Points</span>
                      <input
                        id={`criterion-points-${criterion.id}`}
                        type="text"
                        inputMode="decimal"
                        value={criterion.maxPoints}
                        data-testid={`criterion-points-${criterion.id}`}
                        onChange={(event) =>
                          setCriteria(
                            criteria.map((c) =>
                              c.id === criterion.id
                                ? { ...c, maxPoints: event.target.value }
                                : c,
                            ),
                          )
                        }
                      />
                    </label>
                  </div>
                  <label className="field" htmlFor={`criterion-guidance-${criterion.id}`}>
                    <span>Guidance for the marker (optional)</span>
                    <input
                      id={`criterion-guidance-${criterion.id}`}
                      type="text"
                      value={criterion.guidance ?? ''}
                      onChange={(event) =>
                        setCriteria(
                          criteria.map((c) =>
                            c.id === criterion.id ? { ...c, guidance: event.target.value } : c,
                          ),
                        )
                      }
                    />
                  </label>
                </div>
              ))}

              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button
                  className="btn outline btn-small"
                  type="button"
                  disabled={criteria.length >= 20}
                  data-testid="add-criterion"
                  onClick={() =>
                    setCriteria([
                      ...criteria,
                      { id: `c${criteria.length + 1}`, label: '', maxPoints: '1' },
                    ])
                  }
                >
                  Add a criterion
                </button>
                <button
                  className="btn outline btn-small"
                  type="button"
                  disabled={criteria.length <= 1}
                  onClick={() => setCriteria(criteria.slice(0, -1))}
                >
                  Remove the last
                </button>
              </div>

              <label className="field" htmlFor="rubric-notes" style={{ marginTop: '0.75rem' }}>
                <span>Notes about the question as a whole (optional)</span>
                <textarea
                  id="rubric-notes"
                  rows={2}
                  value={rubricNotes}
                  onChange={(event) => setRubricNotes(event.target.value)}
                  style={{ width: '100%', font: 'inherit', padding: '0.5rem' }}
                />
              </label>
            </fieldset>
          </>
        ) : type === 'numeric' ? (
          <>
            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <label className="field" htmlFor="expected" style={{ flex: '1 1 10rem' }}>
                <span>Correct value</span>
                <input
                  id="expected"
                  type="text"
                  inputMode="decimal"
                  value={expected}
                  data-testid="expected"
                  onChange={(event) => setExpected(event.target.value)}
                />
              </label>
              <label className="field" htmlFor="tolerance" style={{ flex: '1 1 8rem' }}>
                <span>Tolerance</span>
                <input
                  id="tolerance"
                  type="text"
                  inputMode="decimal"
                  value={tolerance}
                  onChange={(event) => setTolerance(event.target.value)}
                />
              </label>
              <label className="field" htmlFor="toleranceMode" style={{ flex: '1 1 8rem' }}>
                <span>Tolerance mode</span>
                <select
                  id="toleranceMode"
                  value={toleranceMode}
                  onChange={(event) =>
                    setToleranceMode(event.target.value === 'relative' ? 'relative' : 'absolute')
                  }
                >
                  <option value="absolute">absolute</option>
                  <option value="relative">relative</option>
                </select>
              </label>
              <label className="field" htmlFor="unit" style={{ flex: '1 1 8rem' }}>
                <span>Unit</span>
                <input
                  id="unit"
                  type="text"
                  value={unit}
                  onChange={(event) => setUnit(event.target.value)}
                />
              </label>
            </div>
          </>
        ) : type === 'fill_in_blank' ? (
          <FillInBlankFields
            stem={stem}
            blanks={fibBlanks}
            onInsert={insertBlank}
            onStemChange={setStem}
            onChange={setFibBlanks}
          />
        ) : (
          <>
            {type === 'matching' ? (
              <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
                <legend>
                  <strong>Prompts</strong> — the left-hand column
                </legend>
                {prompts.map((prompt) => (
                  <label className="field" key={prompt.id} htmlFor={`prompt-${prompt.id}`}>
                    <span>Prompt {prompt.id}</span>
                    <input
                      id={`prompt-${prompt.id}`}
                      type="text"
                      value={prompt.text}
                      data-testid={`prompt-${prompt.id}`}
                      onChange={(event) =>
                        setEntry(prompts, setPrompts, prompt.id, event.target.value)
                      }
                    />
                  </label>
                ))}
                <div style={{ display: 'flex', gap: '0.5rem' }}>
                  <button
                    className="btn outline btn-small"
                    type="button"
                    disabled={prompts.length >= 20}
                    data-testid="add-prompt"
                    onClick={() =>
                      setPrompts([...prompts, { id: `P${prompts.length + 1}`, text: '' }])
                    }
                  >
                    Add a prompt
                  </button>
                  <button
                    className="btn outline btn-small"
                    type="button"
                    disabled={prompts.length <= 2}
                    onClick={() => {
                      const removed = prompts[prompts.length - 1];
                      setPrompts(prompts.slice(0, -1));
                      if (removed) {
                        const { [removed.id]: _dropped, ...rest } = pairing;
                        setPairing(rest);
                      }
                    }}
                  >
                    Remove the last
                  </button>
                </div>
              </fieldset>
            ) : null}

            <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
              <legend>
                <strong>
                  {listNoun}s
                  {type === 'matching' ? ' — the right-hand column' : ''}
                </strong>
              </legend>
              {options.map((option) => (
                <label className="field" key={option.id} htmlFor={`option-${option.id}`}>
                  <span>
                    {listNoun} {option.id}
                  </span>
                  <input
                    id={`option-${option.id}`}
                    type="text"
                    value={option.text}
                    data-testid={`option-input-${option.id}`}
                    onChange={(event) => {
                      setEntry(options, setOptions, option.id, event.target.value);
                    }}
                  />
                </label>
              ))}
              <div style={{ display: 'flex', gap: '0.5rem' }}>
                <button
                  className="btn outline btn-small"
                  type="button"
                  disabled={options.length >= LETTERS.length || type === 'true_false'}
                  data-testid="add-option"
                  onClick={() => {
                    const next = [...options, ...blankEntries(options.length + 1).slice(-1)];
                    setOptions(next);
                    setSequence(completeOrder(sequence, next.map((entry) => entry.id)));
                  }}
                >
                  Add {listNoun.toLowerCase()}
                </button>
                <button
                  className="btn outline btn-small"
                  type="button"
                  disabled={options.length <= 2 || type === 'true_false'}
                  onClick={() => {
                    const next = options.slice(0, -1);
                    const removed = options[options.length - 1];
                    setOptions(next);
                    setSequence(completeOrder(sequence, next.map((entry) => entry.id)));
                    if (removed) {
                      const { [removed.id]: _dropped, ...rest } = partImages;
                      setPartImages(rest);
                      setCorrectMany(correctMany.filter((id) => id !== removed.id));
                    }
                  }}
                >
                  Remove the last
                </button>
              </div>
            </fieldset>

            {/* --- the answer key ----------------------------------------- */}

            {type === 'mcq_multi' ? (
              <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
                <legend>
                  <strong>Correct options</strong>
                </legend>
                {filledOptions.map((option) => (
                  <label className="option" key={option.id} style={{ marginBottom: '0.4rem' }}>
                    <input
                      type="checkbox"
                      checked={correctMany.includes(option.id)}
                      data-testid={`correct-${option.id}`}
                      onChange={() =>
                        setCorrectMany(
                          correctMany.includes(option.id)
                            ? correctMany.filter((id) => id !== option.id)
                            : [...correctMany, option.id],
                        )
                      }
                    />
                    <span>
                      {option.id}. {option.text}
                    </span>
                  </label>
                ))}
              </fieldset>
            ) : null}

            {type === 'mcq_single' || type === 'true_false' ? (
              <label className="field" htmlFor="correct-one">
                <span>Correct option</span>
                <select
                  id="correct-one"
                  value={shownCorrectOne}
                  data-testid="correct-one"
                  onChange={(event) => setCorrectOne(event.target.value)}
                >
                  {shownCorrectOne === '' ? <option value="">— choose —</option> : null}
                  {filledOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.id}. {option.text}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}

            {type === 'matching' ? (
              <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
                <legend>
                  <strong>The correct pairing</strong>
                </legend>
                {filledPrompts.map((prompt) => (
                  <label className="field" key={prompt.id} htmlFor={`pair-${prompt.id}`}>
                    <span>{prompt.text}</span>
                    <select
                      id={`pair-${prompt.id}`}
                      value={shownPair(prompt.id)}
                      data-testid={`pair-${prompt.id}`}
                      onChange={(event) =>
                        setPairing({ ...pairing, [prompt.id]: event.target.value })
                      }
                    >
                      <option value="">— choose a target —</option>
                      {filledOptions.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.id}. {option.text}
                        </option>
                      ))}
                    </select>
                  </label>
                ))}
                <p className="muted">
                  Give each prompt one answer. Targets can be reused or left as distractors.
                </p>
              </fieldset>
            ) : null}

            {type === 'ordering' ? (
              <fieldset style={{ border: 0, padding: 0, margin: '0 0 1rem' }}>
                <legend>
                  <strong>The correct order</strong>
                </legend>
                <ol className="ordering">
                  {shownOrder
                    .map((id) => filledOptions.find((option) => option.id === id))
                    .filter((entry): entry is Entry => entry !== undefined)
                    .map((entry, index, list) => (
                      <li key={entry.id} className="ordering-row">
                        <span className="ordering-index" aria-hidden="true">
                          {index + 1}
                        </span>
                        <span className="ordering-text">
                          {entry.id}. {entry.text}
                        </span>
                        <span className="ordering-controls">
                          <button
                            className="btn outline btn-small"
                            type="button"
                            disabled={index === 0}
                            aria-label={`Move ${entry.text} up`}
                            data-testid={`key-up-${entry.id}`}
                            onClick={() => {
                              const ids = list.map((item) => item.id);
                              const swap = ids[index - 1];
                              if (swap === undefined) return;
                              ids[index - 1] = entry.id;
                              ids[index] = swap;
                              setSequence(ids);
                            }}
                          >
                            Up
                          </button>
                          <button
                            className="btn outline btn-small"
                            type="button"
                            disabled={index === list.length - 1}
                            aria-label={`Move ${entry.text} down`}
                            data-testid={`key-down-${entry.id}`}
                            onClick={() => {
                              const ids = list.map((item) => item.id);
                              const swap = ids[index + 1];
                              if (swap === undefined) return;
                              ids[index + 1] = entry.id;
                              ids[index] = swap;
                              setSequence(ids);
                            }}
                          >
                            Down
                          </button>
                        </span>
                      </li>
                    ))}
                </ol>
                <p className="muted">
                  Put the items in the correct order. Candidates see them shuffled.
                </p>
              </fieldset>
            ) : null}
          </>
        )}

        <button className="btn primary" type="submit" disabled={busy} data-testid="save-question">
          {busy ? 'Saving…' : 'Save question'}
        </button>
      </form>

      {/* --- images -------------------------------------------------------- */}

      <section className="panel">
        <h2>Images</h2>
        <p className="muted">
          Every image needs a short description for candidates who cannot see it.
        </p>

        <ImageFieldFor
          bankId={bankId}
          label="A figure for the question"
          value={stemImage}
          onChange={setStemImage}
        />

        {attachTargets.length > 0 ? (
          <>
            <label className="field" htmlFor="image-target">
              <span>Attach an image to one of the answers</span>
              <select
                id="image-target"
                value={imageTarget}
                data-testid="image-target"
                onChange={(event) => setImageTarget(event.target.value)}
              >
                <option value="">— choose —</option>
                {attachTargets.map((target) => (
                  <option key={target.id} value={target.id}>
                    {target.label}
                  </option>
                ))}
              </select>
            </label>

            {imageTarget !== '' ? (
              <ImageFieldFor
                key={imageTarget}
                bankId={bankId}
                label={`Image for ${imageTarget}`}
                value={partImages[imageTarget] ?? null}
                onChange={(ref) => {
                  if (ref === null) {
                    const { [imageTarget]: _dropped, ...rest } = partImages;
                    setPartImages(rest);
                    return;
                  }
                  setPartImages({ ...partImages, [imageTarget]: ref });
                }}
              />
            ) : null}
          </>
        ) : null}
      </section>

      {/* --- the candidate's view ------------------------------------------ */}

      <section className="panel">
        <h2>As the candidate will see it</h2>
        <p className="muted">Shown in the order you wrote it. Candidates may see it shuffled.</p>
        <QuestionView
          question={preview}
          answer={undefined}
          disabled
          onAnswer={() => undefined}
          mediaSrc={(assetId) => `/api/v1/media/${assetId}/file`}
        />
      </section>

      <p>
        <Link href={`/examiner/banks/${bankId}`}>← Back to the bank</Link>
      </p>
    </>
  );
}

/* ---------------------------------------------------------------------------
 * Fill in the blank (Pass 15)
 * ------------------------------------------------------------------------- */

/** One blank as the authoring form holds it: everything about one gap, flat. */
export interface BlankDraft {
  /** Stable for the life of the row (its React key). Never sent: see buildDefinition. */
  id: string;
  label: string;
  weight: string;
  /** One accepted answer per line — the shape an author types fastest. */
  accepted: string;
  pattern: string;
  trim: boolean;
  caseSensitive: boolean;
  collapseSpaces: boolean;
}

export function newBlankDraft(index: number): BlankDraft {
  return {
    id: `B${index + 1}`,
    label: '',
    weight: '1',
    accepted: '',
    pattern: '',
    // The engine's DEFAULT_NORMALIZATION, restated here because this is a FORM
    // default rather than a grading rule — and because a form that starts
    // case-sensitive would cost a cohort marks before anyone noticed.
    trim: true,
    caseSensitive: false,
    collapseSpaces: true,
  };
}

/** Accepted answers, one per line, trimmed and emptied-out. */
export function acceptedList(raw: string): string[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

/**
 * The gap editor.
 *
 * ## Why the stem is edited above this, not here
 *
 * The stem textarea is shared by every type and the markers are plain text in
 * it, so an author can type `[[1]]` by hand, paste a sentence that already has
 * them, or press "Insert a gap". A bespoke rich editor for this one type would
 * be a second way to write a stem, and the first one already works.
 *
 * ## Inline validation
 *
 * Everything shown here is derived from the ENGINE's own `blankMarkersIn()`, so
 * the form's idea of how many gaps a sentence has cannot drift from the
 * validator's. The messages are advisory and the Save button is not blocked by
 * them: the three real layers (Zod, the engine, the database) still run on
 * save, and a form that refuses to submit on its own reading of a rule is a
 * fourth place for that rule to be subtly different.
 */
export function FillInBlankFields({
  stem,
  blanks,
  onInsert,
  onStemChange,
  onChange,
}: {
  stem: string;
  blanks: BlankDraft[];
  onInsert: () => void;
  onStemChange: (stem: string) => void;
  onChange: (next: BlankDraft[]) => void;
}) {
  const markers = blankMarkersIn(stem);
  const counts = new Map<number, number>();
  for (const marker of markers) counts.set(marker, (counts.get(marker) ?? 0) + 1);

  const missing: number[] = [];
  for (let index = 1; index <= blanks.length; index += 1) {
    if (!counts.has(index)) missing.push(index);
  }
  const extra = [...counts.keys()].filter((marker) => marker > blanks.length || marker < 1);
  const repeated = [...counts.entries()].filter(([, count]) => count > 1).map(([marker]) => marker);

  function patch(index: number, change: Partial<BlankDraft>) {
    onChange(blanks.map((blank, position) => (position === index ? { ...blank, ...change } : blank)));
  }

  /**
   * Removing a gap RENUMBERS the rest and rewrites the sentence's markers,
   * because the marker index is the gap's position and leaving `[[3]]` behind
   * after deleting the second gap is a question that cannot validate and whose
   * author cannot see why.
   */
  function remove(index: number) {
    onChange(blanks.filter((_blank, position) => position !== index));
    onStemChange(removeGapMarker(stem, index + 1));
  }

  return (
    <fieldset
      style={{ border: 0, padding: 0, margin: '0 0 1rem' }}
      data-testid="fib-fields"
    >
      <legend>
        <strong>Gaps</strong> — write <code>[[1]]</code>, <code>[[2]]</code> … in the stem where
        each answer goes
      </legend>

      <div className="row wrap spaced" style={{ marginBottom: '0.75rem' }}>
        <button
          className="btn outline btn-small"
          type="button"
          onClick={onInsert}
          data-testid="add-blank"
        >
          Insert a gap
        </button>
        <span className="muted">
          {blanks.length} gap{blanks.length === 1 ? '' : 's'} · {markers.length} marker
          {markers.length === 1 ? '' : 's'} in the stem
        </span>
      </div>

      {missing.length > 0 ? (
        <p className="alert alert-warn" role="status" data-testid="fib-missing-marker">
          The stem does not contain {missing.map((index) => `[[${index}]]`).join(', ')}. Add the
          marker where that answer belongs, or remove the gap below.
        </p>
      ) : null}

      {extra.length > 0 ? (
        <p className="alert alert-warn" role="status" data-testid="fib-extra-marker">
          The stem contains {extra.map((index) => `[[${index}]]`).join(', ')}, which this question
          has no gap for. Add a gap, or delete the marker.
        </p>
      ) : null}

      {repeated.length > 0 ? (
        <p className="alert alert-warn" role="status" data-testid="fib-repeated-marker">
          {repeated.map((index) => `[[${index}]]`).join(', ')} appears more than once. Each gap may
          appear in the sentence exactly once.
        </p>
      ) : null}

      {blanks.map((blank, index) => {
        const accepted = acceptedList(blank.accepted);
        const screened = blank.pattern.trim() === '' ? null : screenBlankPattern(blank.pattern.trim());

        return (
          <div className="rubric-row" key={blank.id} data-testid={`blank-row-${index + 1}`}>
            <div
              style={{
                display: 'flex',
                alignItems: 'baseline',
                justifyContent: 'space-between',
                gap: '0.75rem',
              }}
            >
              <strong>
                Gap <code>[[{index + 1}]]</code>
              </strong>
              {blanks.length > 1 ? (
                <button
                  className="btn outline btn-small"
                  type="button"
                  onClick={() => remove(index)}
                  data-testid={`remove-blank-${index + 1}`}
                >
                  Remove
                </button>
              ) : null}
            </div>

            <label className="field" htmlFor={`accepted-${index}`}>
              <span>Accepted answers — one per line</span>
              <textarea
                id={`accepted-${index}`}
                rows={3}
                value={blank.accepted}
                data-testid={`accepted-${index + 1}`}
                onChange={(event) => patch(index, { accepted: event.target.value })}
                style={{ width: '100%', font: 'inherit', padding: '0.5rem' }}
              />
              <span className="field-hint">
                {accepted.length === 0
                  ? 'Give at least one answer, or a pattern below.'
                  : `${accepted.length} accepted answer${accepted.length === 1 ? '' : 's'}.`}
              </span>
            </label>

            <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
              <label className="field" htmlFor={`label-${index}`} style={{ flex: '1 1 12rem' }}>
                <span>Label for screen readers</span>
                <input
                  id={`label-${index}`}
                  type="text"
                  value={blank.label}
                  maxLength={120}
                  placeholder={`Blank ${index + 1} of ${blanks.length}`}
                  data-testid={`blank-label-${index + 1}`}
                  onChange={(event) => patch(index, { label: event.target.value })}
                />
                <span className="field-hint">
                  Optional. Without one the gap is announced as its position.
                </span>
              </label>

              <label className="field" htmlFor={`weight-${index}`} style={{ flex: '0 1 8rem' }}>
                <span>Weight</span>
                <input
                  id={`weight-${index}`}
                  type="text"
                  inputMode="decimal"
                  value={blank.weight}
                  data-testid={`blank-weight-${index + 1}`}
                  onChange={(event) => patch(index, { weight: event.target.value })}
                />
                <span className="field-hint">Share of the marks. 1 means equal.</span>
              </label>
            </div>

            <label className="field" htmlFor={`pattern-${index}`}>
              <span>Pattern alternative</span>
              <input
                id={`pattern-${index}`}
                type="text"
                value={blank.pattern}
                maxLength={200}
                placeholder="colou?r"
                data-testid={`blank-pattern-${index + 1}`}
                onChange={(event) => patch(index, { pattern: event.target.value })}
              />
              <span className="field-hint">
                Optional regular expression, accepted as well as the list above. It must match the
                whole answer.
              </span>
            </label>

            {screened !== null && !screened.ok ? (
              <p className="alert" role="alert" data-testid={`blank-pattern-error-${index + 1}`}>
                {screened.errors[0]?.message}
              </p>
            ) : null}

            <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap' }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <input
                  type="checkbox"
                  checked={blank.caseSensitive}
                  data-testid={`blank-case-${index + 1}`}
                  onChange={(event) => patch(index, { caseSensitive: event.target.checked })}
                  style={{ width: 'auto', minHeight: 'auto' }}
                />
                Capitalisation must match
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <input
                  type="checkbox"
                  checked={blank.trim}
                  data-testid={`blank-trim-${index + 1}`}
                  onChange={(event) => patch(index, { trim: event.target.checked })}
                  style={{ width: 'auto', minHeight: 'auto' }}
                />
                Ignore spaces at the start and end
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
                <input
                  type="checkbox"
                  checked={blank.collapseSpaces}
                  data-testid={`blank-spaces-${index + 1}`}
                  onChange={(event) => patch(index, { collapseSpaces: event.target.checked })}
                  style={{ width: 'auto', minHeight: 'auto' }}
                />
                Ignore repeated spaces inside
              </label>
            </div>

            {/*
              The author's own answers, shown as a candidate's would be judged.
              Two entries that normalise to the same thing are not a grading
              error, but they do mean the author believed this gap was
              case-sensitive when it is not — so it is said here, where it can
              still be fixed, as well as being refused on save.
            */}
            {(() => {
              const rules = {
                trim: blank.trim,
                caseSensitive: blank.caseSensitive,
                collapseSpaces: blank.collapseSpaces,
              };
              const seen = new Set<string>();
              const clashes: string[] = [];
              for (const answer of accepted) {
                const form = normaliseBlankText(answer, rules);
                if (seen.has(form)) clashes.push(answer);
                seen.add(form);
              }
              return clashes.length > 0 ? (
                <p
                  className="alert alert-warn"
                  role="status"
                  data-testid={`blank-clash-${index + 1}`}
                >
                  {clashes.map((value) => `"${value}"`).join(', ')} already matches another answer.
                  Remove it, or turn on “capitalisation must match”.
                </p>
              ) : null;
            })()}
          </div>
        );
      })}
    </fieldset>
  );
}
