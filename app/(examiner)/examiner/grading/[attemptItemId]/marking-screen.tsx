'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { CriterionAward, GradingItemView, RecordMarkResult } from '@/lib/contracts';
import { plural } from '@/app/_components/result-format';

/** `Number('')` is 0, and a blank box is not a mark of zero. */
const isNumber = (text: string): boolean => text.trim() !== '' && Number.isFinite(Number(text));

/**
 * The marking screen (Pass 8).
 *
 * Presentation only, in the strict sense this project uses: it collects a
 * marker's judgement and posts it. What the judgement is WORTH is
 * `lib/engine`'s `scoreFromRubric()`; what a set of marks MEANS is
 * `reconcileMarks()`; who may record one is `app.can_record_mark()`. Every
 * error shown below came back from the server, including the arithmetic ones —
 * a second, friendlier copy of the rubric sum in here is how a form starts
 * accepting marks the database will not.
 *
 * ## What a marker is not shown
 *
 * Who wrote it. Not a name, not an id, not an email, and not by accident: the
 * queue row has no candidate column and `attempts` is unreadable to the grader
 * role. `candidateName` is non-null only when the exam has deliberately turned
 * blind marking off, and even then it is the only thing about them that appears.
 *
 * A peer's MARK is also withheld — its existence is shown so the screen can say
 * "a second mark is needed", its value is not. Two independent marks are only
 * independent if the second marker cannot read the first. A senior marker
 * resolving a disagreement does see both, because that is the job.
 *
 * ## The claim
 *
 * Opening this screen announces "I have this one open" and leaving it gives the
 * item back. Pass 8 built the endpoint, the column and the `in_review` status
 * and nothing ever called it, so the queue's "being marked" badge was a state no
 * row could reach and two markers working the same backlog had no way to see
 * each other.
 *
 * ADVISORY, and that is load-bearing rather than a caveat: nothing checks the
 * claim before accepting a mark, any marker may take over, and the release on
 * unmount is best-effort. A grader who closes their laptop must not strand an
 * item — which is why a failed claim is not shown as an error. It changes
 * nothing about what this person may do.
 */
export function MarkingScreen({ item }: { item: GradingItemView }) {
  const router = useRouter();

  const mine = item.marks.find((mark) => mark.byMe);
  const peers = item.marks.filter((mark) => !mark.byMe);

  const [score, setScore] = useState(mine ? String(mine.score) : '');
  const [awards, setAwards] = useState<Record<string, string>>(() =>
    Object.fromEntries((mine?.criteria ?? []).map((award) => [award.criterionId, String(award.points)])),
  );
  const [feedback, setFeedback] = useState(mine?.feedback ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [details, setDetails] = useState<string[]>([]);
  const [result, setResult] = useState<RecordMarkResult | null>(null);

  const reconciling = item.status === 'disputed';
  const usingRubric = item.rubric !== null;

  /*
    Somebody else had it open when the page was rendered. Shown, not enforced:
    the point of an advisory claim is that a marker can decide for themselves
    whether to go ahead. Read from the status the SERVER returned, before this
    screen's own claim lands — `item` does not change under us.
  */
  const [takenOver] = useState(item.status === 'in_review' && !mine);

  useEffect(() => {
    const claim = (release: boolean) =>
      fetch(`/api/v1/grading/items/${item.attemptItemId}/claim`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ release }),
        // The release fires during unload, where an ordinary fetch is cancelled.
        keepalive: release,
      }).catch(() => undefined);

    void claim(false);
    return () => {
      void claim(true);
    };
  }, [item.attemptItemId]);

  /** "Mark saved" describes what was saved, so any edit after it takes it away. */
  function edited() {
    setResult(null);
  }

  async function save() {
    setError(null);
    setDetails([]);
    setResult(null);

    const missing = usingRubric
      ? (item.rubric?.criteria ?? [])
          .filter((criterion) => !isNumber(awards[criterion.id] ?? ''))
          .map((criterion) => criterion.label)
      : isNumber(score)
        ? []
        : [`Mark out of ${item.maxMarks}`];
    if (missing.length > 0) {
      setError('Enter a number for each of these. Use 0 for no marks.');
      setDetails(missing);
      return;
    }

    setBusy(true);

    const criteria: CriterionAward[] | undefined = usingRubric
      ? (item.rubric?.criteria ?? []).map((criterion) => ({
          criterionId: criterion.id,
          points: Number(awards[criterion.id] ?? ''),
        }))
      : undefined;

    try {
      const response = await fetch(`/api/v1/grading/items/${item.attemptItemId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(usingRubric ? { criteria } : { score: Number(score) }),
          ...(feedback.trim() === '' ? {} : { feedback: feedback.trim() }),
          isReconciliation: reconciling,
        }),
      });

      const payload: unknown = await response.json().catch(() => ({}));

      if (!response.ok) {
        const body = payload as {
          error?: string;
          details?: Array<{ message: string }> | null;
        };
        setError(body.error ?? 'That mark could not be saved');
        setDetails((body.details ?? []).map((detail) => detail.message));
        return;
      }

      setResult(payload as RecordMarkResult);
      router.refresh();
    } catch {
      setError('Network error. Nothing was saved.');
    } finally {
      setBusy(false);
    }
  }

  /** The running total of the rubric awards, for the marker's own benefit. */
  const rubricTotal = usingRubric
    ? (item.rubric?.criteria ?? []).reduce(
        (total, criterion) => total + (Number(awards[criterion.id] ?? '') || 0),
        0,
      )
    : 0;
  const rubricPoints = usingRubric
    ? (item.rubric?.criteria ?? []).reduce((total, criterion) => total + criterion.maxPoints, 0)
    : 0;

  return (
    <>
      <p className="muted">
        {item.scheduleName || item.examTitle || 'Unnamed sitting'} · worth{' '}
        <strong>{item.maxMarks}</strong> {item.maxMarks === 1 ? 'mark' : 'marks'} ·{' '}
        {item.candidateName === null ? (
          <span data-testid="blind-marking">marked blind</span>
        ) : (
          <span data-testid="candidate-name">{item.candidateName}</span>
        )}
      </p>

      {result ? (
        <div className="alert" role="status" data-testid="mark-saved" style={{ borderColor: 'var(--ok)' }}>
          <p style={{ margin: 0 }}>
            Mark saved.{' '}
            {result.status === 'graded'
              ? `This item is resolved at ${result.score}.`
              : result.status === 'disputed'
                ? `The two marks differ by ${result.spread}; a senior marker must settle it.`
                : `${result.outstanding} more independent mark${
                    result.outstanding === 1 ? '' : 's'
                  } needed.`}
          </p>
          {result.attemptComplete ? (
            <p style={{ marginBottom: 0 }} data-testid="attempt-complete">
              That was the last item on this paper — its result is being computed now.
            </p>
          ) : null}
        </div>
      ) : null}

      {takenOver ? (
        <p className="alert" role="status" data-testid="claimed-elsewhere">
          Another marker also has this answer open. Check with them before you mark it.
        </p>
      ) : null}

      {reconciling ? (
        <p className="alert" role="alert" data-testid="disputed-banner">
          The two marks differ by more than this exam allows. Your mark will be the final one.
        </p>
      ) : null}

      {/* --- the question and the answer ---------------------------------- */}

      <section className="panel">
        <h2>The question</h2>
        <p className="question-stem">{item.stemRich}</p>
      </section>

      <section className="panel">
        <h2>The answer</h2>

        {item.responseText !== null ? (
          <>
            <p className="muted">
              {item.wordCount} {item.wordCount === 1 ? 'word' : 'words'}
            </p>
            <blockquote className="essay-response" data-testid="essay-response">
              {item.responseText}
            </blockquote>
          </>
        ) : null}

        {item.artifacts.length > 0 ? (
          <ul className="artifact-list" data-testid="marking-artifacts">
            {item.artifacts.map((artifact) => (
              <li key={artifact.id} className="artifact">
                {artifact.scanStatus === 'infected' ? (
                  <span className="alert" role="alert">
                    This file failed the safety check and cannot be opened. Refer it to the exam
                    office; do not mark it zero.
                  </span>
                ) : artifact.kind === 'image' ? (
                  <a
                    href={`/api/v1/grading/artifacts/${artifact.id}`}
                    target="_blank"
                    rel="noreferrer"
                    data-testid={`artifact-link-${artifact.id}`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- a
                        signed, short-lived cross-origin URL behind a redirect;
                        next/image cannot optimise it. */}
                    <img
                      className="artifact-thumb artifact-thumb-large"
                      src={`/api/v1/grading/artifacts/${artifact.id}`}
                      alt={`Candidate's answer, ${artifact.captureMethod} capture`}
                      loading="lazy"
                    />
                  </a>
                ) : (
                  <a
                    className="btn outline btn-small"
                    href={`/api/v1/grading/artifacts/${artifact.id}`}
                    target="_blank"
                    rel="noreferrer"
                    data-testid={`artifact-link-${artifact.id}`}
                  >
                    Open the file
                  </a>
                )}
                <span className="artifact-meta muted">
                  {(artifact.bytes / 1024).toFixed(0)} KB · {artifact.captureMethod} capture ·{' '}
                  {artifact.scanStatus}
                </span>
              </li>
            ))}
          </ul>
        ) : null}

        {item.responseText === null && item.artifacts.length === 0 ? (
          <p className="muted" data-testid="no-answer">
            No answer was given. You still need to record a mark, usually zero.
          </p>
        ) : null}
      </section>

      {/* --- the rubric and the mark -------------------------------------- */}

      <form
        className="panel"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        <h2>Your mark</h2>

        {error ? (
          <div className="alert" role="alert" data-testid="mark-error">
            <p style={{ margin: 0 }}>{error}</p>
            {details.length > 0 ? (
              <ul>
                {details.map((detail, index) => (
                  <li key={index}>{detail}</li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {peers.length > 0 ? (
          <p className="muted" data-testid="peer-marks">
            {peers.length} other independent mark{peers.length === 1 ? '' : 's'} recorded.
            {peers.some((peer) => peer.score > 0) || reconciling
              ? reconciling
                ? ` Their marks: ${peers.map((peer) => peer.score).join(', ')}.`
                : ''
              : ''}
            {reconciling ? '' : ' Their values are not shown — your mark must be independent.'}
          </p>
        ) : null}

        {usingRubric ? (
          <>
            {item.rubric?.notes ? <p className="muted">{item.rubric.notes}</p> : null}
            <ul className="rubric" data-testid="rubric">
              {(item.rubric?.criteria ?? []).map((criterion) => (
                <li key={criterion.id} className="rubric-row">
                  <label className="field" htmlFor={`criterion-${criterion.id}`}>
                    <span>
                      {criterion.label} <span className="muted">/ {criterion.maxPoints}</span>
                    </span>
                    <input
                      id={`criterion-${criterion.id}`}
                      type="text"
                      inputMode="decimal"
                      value={awards[criterion.id] ?? ''}
                      data-testid={`criterion-${criterion.id}`}
                      onChange={(event) => {
                        edited();
                        setAwards({ ...awards, [criterion.id]: event.target.value });
                      }}
                    />
                  </label>
                  {criterion.guidance ? <p className="muted">{criterion.guidance}</p> : null}
                </li>
              ))}
            </ul>
            <p className="muted" data-testid="rubric-total">
              {rubricTotal} of {rubricPoints} rubric points ·{' '}
              {rubricPoints > 0
                ? ((item.maxMarks * rubricTotal) / rubricPoints).toFixed(2)
                : '0'}{' '}
              of {plural(item.maxMarks, 'mark')}
            </p>
          </>
        ) : (
          <label className="field" htmlFor="mark-score">
            <span>Mark out of {item.maxMarks}</span>
            <input
              id="mark-score"
              type="text"
              inputMode="decimal"
              value={score}
              data-testid="mark-score"
              onChange={(event) => {
                edited();
                setScore(event.target.value);
              }}
            />
          </label>
        )}

        <label className="field" htmlFor="mark-feedback">
          <span>Feedback for the candidate (optional)</span>
          <textarea
            id="mark-feedback"
            rows={4}
            value={feedback}
            maxLength={4000}
            data-testid="mark-feedback"
            onChange={(event) => {
              edited();
              setFeedback(event.target.value);
            }}
          />
        </label>

        <button className="btn primary" type="submit" disabled={busy} data-testid="save-mark">
          {busy ? 'Saving…' : reconciling ? 'Settle this item' : mine ? 'Update my mark' : 'Record my mark'}
        </button>
      </form>

      <p>
        <Link href="/examiner/grading">← Back to the queue</Link>
      </p>
    </>
  );
}
