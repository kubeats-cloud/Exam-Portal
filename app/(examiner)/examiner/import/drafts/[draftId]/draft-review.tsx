'use client';

import { useCallback, useMemo, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  DRAFT_FLAG_LABELS,
  isManualType,
  QUESTION_TYPE_LABELS,
  type DraftFlag,
  type DraftQuestionRow,
  type ImportDraftView,
  type ImportIssue,
  type QuestionType,
} from '@/lib/contracts';
import { blankMarkersIn } from '@/lib/engine';
import { QuestionView } from '@/app/_components/question-view';
import {
  changeType,
  draftProblems,
  gapAnswers,
  takesOptions,
  withGapAnswer,
} from './draft-rules';

/**
 * The review and edit screen (docs/BUILD-SPEC.md §8 path 2).
 *
 * Three things it has to be, in order of importance:
 *
 *   1. **Mandatory.** There is no other way into the question bank. The confirm
 *      button is the only caller of the commit endpoint, and it is disabled
 *      until every question validates.
 *   2. **Honest about what the parser did and did not find.** A flagged question
 *      says what is wrong with it in the reviewer's language, and a missing
 *      answer key is an empty field with a warning rather than a plausible
 *      guess sitting there waiting to be approved by someone in a hurry.
 *   3. **Showing the student's view.** Each question is rendered with
 *      `QuestionView` — the very component the exam runner uses — so "as the
 *      student would see it" is a shared component rather than a second
 *      renderer that drifts.
 *
 * Presentation only. Every error shown here was computed on the server by the
 * same pipeline the commit runs; this component decides nothing about whether a
 * question is valid.
 */

export function DraftReview({ draft }: { draft: ImportDraftView }) {
  const router = useRouter();

  const [rows, setRows] = useState<DraftQuestionRow[]>(draft.rows);
  const [issues, setIssues] = useState<Record<number, ImportIssue[]>>(draft.rowIssues);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<'save' | 'commit' | 'cancel' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  /**
   * The questions the "needs attention" filter was switched on for, or null when
   * it is off. Fixed until it is switched again: a card that left the list the
   * moment it became valid would take the field being typed in with it.
   */
  const [filtered, setFiltered] = useState<ReadonlySet<number> | null>(null);

  const update = useCallback((ordinal: number, patch: Partial<DraftQuestionRow>) => {
    setRows((current) =>
      current.map((row) => (row.ordinal === ordinal ? { ...row, ...patch } : row)),
    );

    /**
     * The server's findings for THIS row are now stale.
     *
     * They were a verdict on the row as it arrived — "no answer key was found" —
     * and the reviewer has just changed it. Keeping them would leave a question
     * blocked for a problem that has been fixed, with no way to clear it short of
     * a reload. Dropping them hands the row to the live checks below until the
     * commit, which re-validates everything server-side and is the only
     * authority that matters.
     */
    setIssues((current) => {
      if (!current[ordinal]) return current;
      const next = { ...current };
      delete next[ordinal];
      return next;
    });

    setDirty(true);
    setMessage(null);
  }, []);

  /**
   * The client's own view of what is outstanding.
   *
   * Deliberately only the BLOCKING conditions, and deliberately recomputed from
   * what is on screen: it exists so the confirm button reacts as the reviewer
   * types, not so the browser decides what is valid. The server re-validates
   * everything on commit and is the only authority — `issues` above holds its
   * findings, and this never overwrites them.
   */
  const outstanding = useMemo(() => {
    const out = new Map<number, string[]>();
    for (const row of rows) {
      // An excluded row is not coming in, so it has nothing outstanding. That is
      // the whole point of excluding it: an all-or-nothing import must have an
      // answer for "this one question cannot be represented".
      if (row.excluded) continue;

      const problems = draftProblems(row);
      const serverIssues = issues[row.ordinal] ?? [];
      if (problems.length > 0 || serverIssues.length > 0) {
        out.set(row.ordinal, [...problems, ...serverIssues.map((issue) => issue.message)]);
      }
    }
    return out;
  }, [rows, issues]);

  const flaggedCount = rows.filter(
    (row) => !row.excluded && (row.flags.length > 0 || outstanding.has(row.ordinal)),
  ).length;
  const excludedCount = rows.filter((row) => row.excluded).length;
  const incomingCount = rows.length - excludedCount;
  const blocked = outstanding.size > 0 || incomingCount === 0;

  const needsAttention = (row: DraftQuestionRow) =>
    row.flags.length > 0 || outstanding.has(row.ordinal);
  const visible = filtered
    ? rows.filter((row) => filtered.has(row.ordinal) || outstanding.has(row.ordinal))
    : rows;

  async function save() {
    setBusy('save');
    setError(null);
    try {
      const response = await fetch(`/api/v1/imports/drafts/${draft.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ rows }),
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? 'Could not save your changes');
        return;
      }
      setDirty(false);
      setMessage('Your changes are saved. Nothing has been added to the bank yet.');
    } catch {
      setError('Network error. Your changes were not saved.');
    } finally {
      setBusy(null);
    }
  }

  async function commit() {
    setBusy('commit');
    setError(null);
    setMessage(null);

    try {
      const response = await fetch(`/api/v1/imports/drafts/${draft.id}/commit`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ fingerprint: draft.fingerprint, rows }),
      });
      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        const body = payload as {
          error?: string;
          details?: Record<number, ImportIssue[]> | null;
        };
        setError(body.error ?? 'The import failed; nothing was written');
        // The server's findings replace the screen's, so the reviewer is looking
        // at what the commit actually objected to.
        if (body.details && typeof body.details === 'object' && !Array.isArray(body.details)) {
          setIssues(body.details);
        }
        setConfirming(false);
        return;
      }

      router.refresh();
    } catch {
      setError('Network error. Nothing was imported.');
    } finally {
      setBusy(null);
    }
  }

  async function cancel() {
    setBusy('cancel');
    setError(null);
    try {
      const response = await fetch(`/api/v1/imports/drafts/${draft.id}`, { method: 'DELETE' });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        setError(body.error ?? 'This import could not be discarded');
        return;
      }
      router.refresh();
    } catch {
      setError('Network error. The import was not cancelled.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <>
      {error ? (
        <p className="alert" role="alert" data-testid="review-error">
          {error}
        </p>
      ) : null}
      {message ? (
        <p className="alert" role="status" style={{ borderColor: 'var(--ok)' }}>
          {message}
        </p>
      ) : null}

      <section className="panel">
        <h2>Check every question</h2>

        <p>
          The document was read into <strong>{rows.length}</strong> draft question
          {rows.length === 1 ? '' : 's'}
          {excludedCount > 0 ? (
            <>
              , <strong data-testid="excluded-count">{excludedCount}</strong> of which you have
              excluded
            </>
          ) : null}
          .{' '}
          {flaggedCount > 0 ? (
            <>
              <strong data-testid="flagged-count">{flaggedCount}</strong> need
              {flaggedCount === 1 ? 's' : ''} your attention.
            </>
          ) : (
            'None of them is flagged — read them anyway.'
          )}
        </p>

        <p className="muted">
          Nothing is added to the question bank until you confirm below. Missing answers are left
          blank for you to fill in.
        </p>

        {draft.notes.issues.length > 0 ? (
          <ul data-testid="draft-notes">
            {draft.notes.issues.map((issue) => (
              <li key={issue.message} className="muted">
                {issue.message}
              </li>
            ))}
          </ul>
        ) : null}

        <div style={{ display: 'flex', gap: '1rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <label style={{ display: 'inline-flex', gap: '0.4rem', alignItems: 'center' }}>
            <input
              type="checkbox"
              checked={filtered !== null}
              onChange={(event) =>
                setFiltered(
                  event.target.checked
                    ? new Set(rows.filter(needsAttention).map((row) => row.ordinal))
                    : null,
                )
              }
              style={{ width: 'auto', minHeight: 'auto' }}
              data-testid="only-flagged"
            />
            Show only the questions that need attention
          </label>

          <button
            className="btn outline btn-small"
            type="button"
            onClick={() => void save()}
            disabled={busy !== null || !dirty}
            data-testid="save-draft"
          >
            {busy === 'save' ? 'Saving…' : dirty ? 'Save progress' : 'Saved'}
          </button>
        </div>
      </section>

      {visible.map((row) => (
        <DraftQuestionCard
          key={row.ordinal}
          row={row}
          problems={outstanding.get(row.ordinal) ?? []}
          onChange={(patch) => update(row.ordinal, patch)}
        />
      ))}

      <section className="panel" style={{ borderColor: blocked ? 'var(--warn)' : 'var(--ok)' }}>
        <h2>Confirm the import</h2>

        {blocked ? (
          <p className="alert" role="status" data-testid="commit-blocked">
            {incomingCount === 0 ? (
              <>All questions are left out. Bring at least one back to import.</>
            ) : (
              <>
                <strong>{outstanding.size}</strong> question{outstanding.size === 1 ? '' : 's'}{' '}
                still need{outstanding.size === 1 ? 's' : ''} attention. Complete or leave out each
                one to continue.
              </>
            )}
          </p>
        ) : (
          <p>
            <strong>{incomingCount}</strong> question{incomingCount === 1 ? ' is' : 's are'} ready
            to add to <strong>{draft.bankName ?? 'the bank'}</strong>.
          </p>
        )}

        {confirming && !blocked ? (
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: '1rem' }}>
            <p>
              <strong>
                Add {incomingCount} question{incomingCount === 1 ? '' : 's'} to{' '}
                {draft.bankName ?? 'the bank'}?
              </strong>{' '}
              Please make sure you have checked every answer.
            </p>
            <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
              <button
                className="btn outline"
                type="button"
                onClick={() => setConfirming(false)}
                disabled={busy !== null}
              >
                Back
              </button>
              <button
                className="btn primary"
                type="button"
                onClick={() => void commit()}
                disabled={busy !== null}
                data-testid="confirm-import"
              >
                {busy === 'commit' ? 'Importing…' : 'Yes, import them'}
              </button>
            </div>
          </div>
        ) : (
          <div style={{ display: 'flex', gap: '0.5rem', flexWrap: 'wrap' }}>
            <button
              className="btn primary"
              type="button"
              onClick={() => setConfirming(true)}
              disabled={blocked || busy !== null || rows.length === 0}
              data-testid="open-confirm"
            >
              Confirm and import
            </button>
            <button
              className="btn outline"
              type="button"
              onClick={() => void cancel()}
              disabled={busy !== null}
              data-testid="cancel-draft"
            >
              {busy === 'cancel' ? 'Cancelling…' : 'Discard this import'}
            </button>
          </div>
        )}
      </section>

      <p>
        <Link href="/examiner/import">← Import</Link>
      </p>
    </>
  );
}

/* ---------------------------------------------------------------------------
 * One draft question: the student's view, and the fields to fix it
 * ------------------------------------------------------------------------- */

const LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;

function DraftQuestionCard({
  row,
  problems,
  onChange,
}: {
  row: DraftQuestionRow;
  problems: string[];
  onChange: (patch: Partial<DraftQuestionRow>) => void;
}) {
  const [showSource, setShowSource] = useState(false);

  const filled = row.options
    .map((text, index) => ({ id: LETTERS[index] ?? String(index + 1), text }))
    .filter((option) => option.text.trim() !== '');

  /**
   * The draft, shaped as the runner's candidate view.
   *
   * Built here rather than on the server because it is a rendering concern and
   * it must follow the reviewer's keystrokes: the point of the preview is that
   * an edit shows up in the student's view immediately.
   */
  const promptList = row.prompts
    .split(/[|\r\n]+/)
    .map((text) => text.trim())
    .filter((text) => text !== '')
    .map((text, index) => ({ id: `P${index + 1}`, text }));

  const manual = isManualType(row.type);

  const preview = {
    attemptItemId: `draft-${row.ordinal}`,
    position: row.ordinal,
    sectionId: null,
    type: row.type,
    stemRich: row.stem || '(no question text)',
    payload: manual
      ? {}
      : row.type === 'numeric'
        ? {
            tolerance: {
              mode: row.toleranceMode === 'relative' ? 'relative' : 'absolute',
              value: Number(row.tolerance) > 0 ? Number(row.tolerance) : 0,
            },
            ...(row.unit === '' ? {} : { unit: row.unit }),
          }
        : row.type === 'fill_in_blank'
          ? {
              /*
                Pass 15. The gaps come from the STEM's markers, so the preview
                follows the reviewer's keystrokes: adding `[[2]]` to the
                sentence makes a second box appear immediately, which is how a
                reviewer checks that a QTI import put the gap in the right
                place. The normalisation shown is the import's default — the
                draft template carries no per-gap settings, and the question
                bank is where they are changed after importing.
              */
              blanks: blankMarkersIn(row.stem).map((index) => ({
                id: `B${index}`,
                weight: 1,
                normalization: { trim: true, caseSensitive: false, collapseSpaces: true },
              })),
            }
          : row.type === 'matching'
            ? { prompts: promptList, targets: filled }
            : row.type === 'ordering'
              ? { items: filled }
              : { options: filled },
    maxMarks: Number(row.marks) > 0 ? Number(row.marks) : 1,
    negativeMarks: Number(row.negative) > 0 ? Number(row.negative) : 0,
  };

  const selected = row.correct
    .split(/[,\s;]+/)
    .map((token) => token.trim().toUpperCase())
    .filter((token) => token !== '');

  return (
    <section
      className="panel"
      style={{
        borderColor: row.excluded ? undefined : problems.length > 0 ? 'var(--warn)' : undefined,
        opacity: row.excluded ? 0.55 : undefined,
      }}
      data-testid={`draft-row-${row.ordinal}`}
      data-flagged={problems.length > 0}
      data-excluded={row.excluded}
    >
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          gap: '1rem',
          flexWrap: 'wrap',
          alignItems: 'baseline',
        }}
      >
        <h2 style={{ marginBottom: 0 }}>
          Question {row.ordinal}
          {row.sourceNumber ? (
            <span className="muted" style={{ fontWeight: 400 }}>
              {' '}
              · printed as {row.sourceNumber}
            </span>
          ) : null}
          {row.sourcePage ? (
            <span className="muted" style={{ fontWeight: 400 }}>
              {' '}
              · page {row.sourcePage}
            </span>
          ) : null}
        </h2>

        <span
          className="flag-count"
          data-tone={problems.length > 0 ? 'warn' : 'clear'}
          title="How clearly this question was read. Check it either way."
          data-testid={`confidence-${row.ordinal}`}
        >
          {row.confidence}%
        </span>
      </div>

      {/*
        Pass 13. What the importer could and could not carry across, in
        sentences. A flag is a category ("unsupported interaction"); this is the
        fact ("this item is a hotspot question — the candidate clicks a region of
        an image"), which is what a reviewer can actually act on.
      */}
      {row.notes.length > 0 ? (
        <ul
          className="alert"
          style={{ listStyle: 'disc', paddingLeft: '2rem', borderColor: 'var(--border)' }}
          data-testid={`notes-${row.ordinal}`}
        >
          {row.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      ) : null}

      <label
        style={{
          display: 'inline-flex',
          gap: '0.4rem',
          alignItems: 'center',
          marginBottom: '0.75rem',
        }}
      >
        <input
          type="checkbox"
          checked={row.excluded}
          onChange={(event) => onChange({ excluded: event.target.checked })}
          style={{ width: 'auto', minHeight: 'auto' }}
          data-testid={`exclude-${row.ordinal}`}
        />
        Leave this question out of the import
      </label>

      {!row.excluded && problems.length > 0 ? (
        <ul className="alert" style={{ listStyle: 'disc', paddingLeft: '2rem' }} role="status">
          {problems.map((problem) => (
            <li key={problem}>{problem}</li>
          ))}
        </ul>
      ) : null}

      {row.flags.length > 0 ? (
        <p className="muted" data-testid={`flags-${row.ordinal}`}>
          {row.flags.map((flag: DraftFlag) => DRAFT_FLAG_LABELS[flag]).join(' · ')}
        </p>
      ) : null}

      {/* The student's view. The same component the exam runner renders. */}
      <div
        style={{
          border: '1px dashed var(--border)',
          borderRadius: 'var(--radius)',
          padding: '0.75rem',
          marginBottom: '1rem',
        }}
      >
        <p className="muted" style={{ marginTop: 0, fontSize: '0.85rem' }}>
          As the candidate will see it
        </p>
        <QuestionView
          question={preview}
          answer={undefined}
          disabled
          onAnswer={() => undefined}
          // The authoring-side image path: gated by RLS on media_assets, which
          // admits the authoring roles and a read-only reviewer.
          mediaSrc={(assetId) => `/api/v1/media/${assetId}/file`}
        />
      </div>

      <button
        className="btn outline btn-small"
        type="button"
        onClick={() => setShowSource((current) => !current)}
        data-testid={`toggle-edit-${row.ordinal}`}
      >
        {showSource ? 'Hide the fields' : 'Edit this question'}
      </button>

      {showSource ? (
        <div style={{ marginTop: '1rem' }}>
          <label className="field" htmlFor={`stem-${row.ordinal}`}>
            <span>Question text</span>
            <textarea
              id={`stem-${row.ordinal}`}
              rows={3}
              value={row.stem}
              onChange={(event) => onChange({ stem: event.target.value })}
              data-testid={`stem-${row.ordinal}`}
              style={{ width: '100%', font: 'inherit', padding: '0.5rem' }}
            />
          </label>

          <label className="field" htmlFor={`type-${row.ordinal}`}>
            <span>Type</span>
            <select
              id={`type-${row.ordinal}`}
              style={{ width: '100%', textAlign: 'left' }}
              value={row.type}
              onChange={(event) => onChange(changeType(row, event.target.value as QuestionType))}
              data-testid={`type-${row.ordinal}`}
            >
              {(Object.keys(QUESTION_TYPE_LABELS) as QuestionType[]).map((type) => (
                <option key={type} value={type}>
                  {QUESTION_TYPE_LABELS[type]}
                </option>
              ))}
            </select>
          </label>

          {/*
            Pass 7. Neither field is ever filled in by the parser: structuring a
            matching grid out of extracted text, or lifting a figure out of a
            PDF, is exactly the guesswork §8 forbids. They are here because a
            REVIEWER who recognises a "match the following" question, or who sees
            the "this page carries a figure" flag, can supply what the document
            could not be read for.
          */}
          {row.type === 'matching' ? (
            <label className="field" htmlFor={`prompts-${row.ordinal}`}>
              <span>Prompts — one per line (the options above become the targets)</span>
              <textarea
                id={`prompts-${row.ordinal}`}
                rows={3}
                value={row.prompts}
                onChange={(event) => onChange({ prompts: event.target.value })}
                data-testid={`prompts-${row.ordinal}`}
                style={{ width: '100%', font: 'inherit', padding: '0.5rem' }}
              />
            </label>
          ) : null}

          <label className="field" htmlFor={`stem-image-${row.ordinal}`}>
            <span>Figure (an uploaded image&rsquo;s id or sha256 — leave blank for none)</span>
            <input
              id={`stem-image-${row.ordinal}`}
              type="text"
              value={row.stemImage}
              onChange={(event) => onChange({ stemImage: event.target.value })}
              data-testid={`stem-image-${row.ordinal}`}
            />
          </label>

          {/* Left on screen while anything is in them, so they can be cleared. */}
          {takesOptions(row.type) || filled.length > 0
            ? LETTERS.slice(0, Math.max(4, row.options.length)).map((letter, index) => (
                <label className="field" key={letter} htmlFor={`option-${row.ordinal}-${letter}`}>
                  <span>
                    {row.type === 'matching'
                      ? 'Target'
                      : row.type === 'ordering'
                        ? 'Item'
                        : 'Option'}{' '}
                    {letter}
                  </span>
                  <input
                    id={`option-${row.ordinal}-${letter}`}
                    type="text"
                    value={row.options[index] ?? ''}
                    onChange={(event) => {
                      const next = [...row.options];
                      while (next.length <= index) next.push('');
                      next[index] = event.target.value;
                      onChange({ options: next });
                    }}
                    data-testid={`option-${row.ordinal}-${letter}`}
                  />
                </label>
              ))
            : null}

          {manual ? (
            <p className="muted">
              This question is marked by a person, so it needs no answer here.
            </p>
          ) : (
          <fieldset
            className="field"
            style={{ border: '1px solid var(--border)', borderRadius: 'var(--radius)', padding: '0.75rem' }}
          >
            <legend>
              Correct answer
              {row.flags.includes('needs_answer_key') ? (
                <span style={{ color: 'var(--danger)' }}> — not found in the document</span>
              ) : null}
            </legend>

            {row.type === 'fill_in_blank' ? (
              <div className="stack">
                {gapAnswers(row).length === 0 ? (
                  <span className="muted">
                    Write [[1]] in the question text where the answer goes.
                  </span>
                ) : (
                  <>
                    {gapAnswers(row).map((answer, index) => (
                      <label
                        className="field"
                        key={index}
                        htmlFor={`correct-${row.ordinal}-gap-${index + 1}`}
                      >
                        <span>Answer for gap {index + 1}</span>
                        <input
                          id={`correct-${row.ordinal}-gap-${index + 1}`}
                          type="text"
                          value={answer}
                          onChange={(event) =>
                            onChange({ correct: withGapAnswer(row, index, event.target.value) })
                          }
                          data-testid={`correct-${row.ordinal}-gap-${index + 1}`}
                        />
                      </label>
                    ))}
                    <p className="muted">Separate other accepted answers with a semicolon (;).</p>
                  </>
                )}
              </div>
            ) : row.type === 'matching' || row.type === 'ordering' ? (
              <>
                <input
                  type="text"
                  aria-label="Correct answer"
                  value={row.correct}
                  onChange={(event) => onChange({ correct: event.target.value })}
                  placeholder={row.type === 'matching' ? 'e.g. A,C,B' : 'e.g. C,A,D,B'}
                  data-testid={`correct-${row.ordinal}`}
                />
                <p className="muted" style={{ marginBottom: 0 }}>
                  {row.type === 'matching'
                    ? 'One target letter per prompt, in prompt order.'
                    : 'The item letters in the correct order; every item exactly once.'}
                </p>
              </>
            ) : row.type === 'numeric' ? (
              <input
                type="text"
                aria-label="Correct answer"
                value={row.correct}
                onChange={(event) => onChange({ correct: event.target.value })}
                placeholder="e.g. 9.8"
                data-testid={`correct-${row.ordinal}`}
              />
            ) : (
              <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
                {filled.map((option) => (
                  <label
                    key={option.id}
                    style={{ display: 'inline-flex', gap: '0.35rem', alignItems: 'center' }}
                  >
                    <input
                      type={row.type === 'mcq_multi' ? 'checkbox' : 'radio'}
                      name={`correct-${row.ordinal}`}
                      checked={selected.includes(option.id)}
                      style={{ width: 'auto', minHeight: 'auto' }}
                      data-testid={`correct-${row.ordinal}-${option.id}`}
                      onChange={() => {
                        if (row.type === 'mcq_multi') {
                          const next = selected.includes(option.id)
                            ? selected.filter((id) => id !== option.id)
                            : [...selected, option.id];
                          onChange({ correct: next.sort().join(',') });
                        } else {
                          onChange({ correct: option.id });
                        }
                      }}
                    />
                    {option.id}
                  </label>
                ))}
                {filled.length === 0 ? (
                  <span className="muted">Add options above, then choose the correct one.</span>
                ) : null}
              </div>
            )}
          </fieldset>
          )}

          {/*
            Pass 13. A QTI numeric item declares its tolerance explicitly, so the
            import carries one — and a reviewer has to be able to see and change
            it, or an imported question would silently mark to a precision nobody
            on this side had read.
          */}
          {row.type === 'numeric' ? (
            <div
              style={{
                display: 'grid',
                gap: '1rem',
                gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
              }}
            >
              <label className="field" htmlFor={`tolerance-${row.ordinal}`}>
                <span>Tolerance (± )</span>
                <input
                  id={`tolerance-${row.ordinal}`}
                  type="text"
                  inputMode="decimal"
                  value={row.tolerance}
                  placeholder="0"
                  onChange={(event) => onChange({ tolerance: event.target.value })}
                  data-testid={`tolerance-${row.ordinal}`}
                />
              </label>

              <label className="field" htmlFor={`tolerance-mode-${row.ordinal}`}>
                <span>Tolerance mode</span>
                <select
                  id={`tolerance-mode-${row.ordinal}`}
                  style={{ width: '100%', textAlign: 'left' }}
                  value={row.toleranceMode === 'relative' ? 'relative' : 'absolute'}
                  onChange={(event) => onChange({ toleranceMode: event.target.value })}
                  data-testid={`tolerance-mode-${row.ordinal}`}
                >
                  <option value="absolute">Absolute</option>
                  <option value="relative">Relative (fraction of the answer)</option>
                </select>
              </label>

              <label className="field" htmlFor={`unit-${row.ordinal}`}>
                <span>Unit (display only)</span>
                <input
                  id={`unit-${row.ordinal}`}
                  type="text"
                  value={row.unit}
                  placeholder="m/s2"
                  onChange={(event) => onChange({ unit: event.target.value })}
                  data-testid={`unit-${row.ordinal}`}
                />
              </label>
            </div>
          ) : null}

          <div
            style={{
              display: 'grid',
              gap: '1rem',
              gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))',
            }}
          >
            <label className="field" htmlFor={`marks-${row.ordinal}`}>
              <span>Marks</span>
              <input
                id={`marks-${row.ordinal}`}
                type="text"
                inputMode="decimal"
                value={row.marks}
                placeholder="1"
                onChange={(event) => onChange({ marks: event.target.value })}
                data-testid={`marks-${row.ordinal}`}
              />
            </label>

            <label className="field" htmlFor={`negative-${row.ordinal}`}>
              <span>Negative marks</span>
              <input
                id={`negative-${row.ordinal}`}
                type="text"
                inputMode="decimal"
                value={row.negative}
                placeholder="0"
                onChange={(event) => onChange({ negative: event.target.value })}
              />
            </label>

            <label className="field" htmlFor={`tags-${row.ordinal}`}>
              <span>Tags</span>
              <input
                id={`tags-${row.ordinal}`}
                type="text"
                value={row.tags}
                placeholder="mechanics, easy"
                onChange={(event) => onChange({ tags: event.target.value })}
              />
            </label>

            <label className="field" htmlFor={`difficulty-${row.ordinal}`}>
              <span>Difficulty (1–5)</span>
              <input
                id={`difficulty-${row.ordinal}`}
                type="text"
                inputMode="numeric"
                value={row.difficulty}
                onChange={(event) => onChange({ difficulty: event.target.value })}
              />
            </label>
          </div>
        </div>
      ) : null}
    </section>
  );
}
