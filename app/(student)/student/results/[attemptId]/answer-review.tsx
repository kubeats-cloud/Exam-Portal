import type { AttemptReviewItem, MediaRef } from '@/lib/contracts';
import { blankIsCorrect, splitStemByBlanks } from '@/lib/engine';
import { formatMarks } from '@/app/_components/result-format';

/**
 * The answer review — the candidate's own paper with the correct answers beside
 * what they wrote.
 *
 * Presentational, and reached only when the server has already decided this
 * candidate may see it. Four gates stand in front of the data itself, all of
 * them inside `get_attempt_review()`: ownership, the result being released, the
 * exam opting in, and no sitting on the schedule still being open. By the time
 * an item reaches this component the key is permitted; this file's only job is
 * to lay it out legibly.
 */

interface Option {
  id: string;
  text: string;
}

/** A matching prompt/target or an orderable item. Same shape, named for its role. */
interface Entry {
  id: string;
  text: string;
}

/** Turns an answer value into the option ids it names. */
function selectedIds(value: unknown): string[] {
  if (value === null || typeof value !== 'object') return [];
  const single = (value as { selectedOptionId?: unknown }).selectedOptionId;
  if (typeof single === 'string') return [single];
  const multi = (value as { selectedOptionIds?: unknown }).selectedOptionIds;
  if (Array.isArray(multi)) return multi.filter((id): id is string => typeof id === 'string');
  return [];
}

/** Turns an answer key into the option ids it names. */
function correctIds(key: unknown): string[] {
  if (key === null || typeof key !== 'object') return [];
  const single = (key as { correctOptionId?: unknown }).correctOptionId;
  if (typeof single === 'string') return [single];
  const multi = (key as { correctOptionIds?: unknown }).correctOptionIds;
  if (Array.isArray(multi)) return multi.filter((id): id is string => typeof id === 'string');
  return [];
}

function numericOf(value: unknown): string | null {
  if (value === null || typeof value !== 'object') return null;
  const inner = (value as { value?: unknown; expected?: unknown });
  const candidate = inner.value ?? inner.expected;
  if (typeof candidate === 'number') return String(candidate);
  if (typeof candidate === 'string' && candidate.trim() !== '') return candidate;
  return null;
}

function Verdict({ item }: { item: AttemptReviewItem }) {
  if (!item.answered) {
    return (
      <span className="pill" style={{ color: 'var(--muted)' }}>
        Not answered
      </span>
    );
  }
  if (item.correct) {
    return (
      <span className="pill" style={{ color: 'var(--ok)' }}>
        Correct
      </span>
    );
  }
  return (
    <span className="pill" style={{ color: 'var(--danger)' }}>
      Incorrect
    </span>
  );
}

function ChoiceReview({ item }: { item: AttemptReviewItem }) {
  const options = ((item.payload as { options?: Option[] } | null)?.options ?? []) as Option[];
  const chosen = new Set(selectedIds(item.response));
  const correct = new Set(correctIds(item.correctAnswer));

  return (
    <ul className="options" style={{ marginTop: '0.5rem' }}>
      {options.map((option) => {
        const isCorrect = correct.has(option.id);
        const isChosen = chosen.has(option.id);
        const tone = isCorrect ? 'var(--ok)' : isChosen ? 'var(--danger)' : 'var(--border)';

        return (
          <li key={option.id}>
            <div
              className="option"
              style={{ borderColor: tone, cursor: 'default' }}
              data-correct={isCorrect ? 'true' : 'false'}
              data-chosen={isChosen ? 'true' : 'false'}
            >
              <span aria-hidden="true" style={{ width: '1.5rem', color: tone }}>
                {isCorrect ? '✓' : isChosen ? '✕' : ''}
              </span>
              <span>
                {option.text}
                {isChosen ? <strong className="muted"> — your answer</strong> : null}
                {isCorrect && !isChosen ? <strong className="muted"> — correct answer</strong> : null}
              </span>
            </div>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * matching — each prompt, what the candidate paired it with, and the answer.
 *
 * Row by row rather than as two lists, because a matching item is marked row by
 * row: the per-pair verdict is what explains the mark, and a candidate looking
 * at "2 of 3" needs to see WHICH one.
 */
function MatchingReview({ item }: { item: AttemptReviewItem }) {
  const payload = item.payload as { prompts?: Entry[]; targets?: Entry[] } | null;
  const prompts = payload?.prompts ?? [];
  const targets = payload?.targets ?? [];

  const label = (id: string | null | undefined) =>
    targets.find((target) => target.id === id)?.text ?? null;

  const chosen = new Map<string, string>();
  const given = (item.response as { pairs?: Array<{ promptId: string; targetId: string | null }> } | null)
    ?.pairs;
  for (const pair of given ?? []) {
    if (pair.targetId) chosen.set(pair.promptId, pair.targetId);
  }

  const key = new Map<string, string>();
  const expected = (item.correctAnswer as { pairs?: Array<{ promptId: string; targetId: string }> } | null)
    ?.pairs;
  for (const pair of expected ?? []) key.set(pair.promptId, pair.targetId);

  return (
    <table className="summary-table" style={{ marginTop: '0.5rem' }}>
      <thead>
        <tr>
          <th scope="col">Prompt</th>
          <th scope="col">Your answer</th>
          <th scope="col">Correct answer</th>
        </tr>
      </thead>
      <tbody>
        {prompts.map((prompt) => {
          const mine = chosen.get(prompt.id);
          const right = key.get(prompt.id);
          const isRight = mine !== undefined && mine === right;

          return (
            <tr key={prompt.id} data-correct={isRight ? 'true' : 'false'}>
              <th scope="row">{prompt.text}</th>
              <td style={{ color: mine === undefined ? 'var(--muted)' : isRight ? 'var(--ok)' : 'var(--danger)' }}>
                {label(mine) ?? '—'}
              </td>
              <td data-testid={`correct-pair-${prompt.id}`}>{label(right) ?? '—'}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * ordering — the candidate's sequence beside the correct one.
 *
 * The tick marks items in their correct ABSOLUTE position, which is not how the
 * item was marked (that is pairwise concordance — see
 * lib/engine/question-types/ordering.ts). Showing a per-row verdict here would
 * therefore be misleading, so the two sequences are shown side by side and the
 * mark is the mark: a candidate can see what they wrote and what was wanted
 * without being told a row was "wrong" when it cost them a fraction of a pair.
 */
function OrderingReview({ item }: { item: AttemptReviewItem }) {
  const items = (item.payload as { items?: Entry[] } | null)?.items ?? [];
  const text = (id: string) => items.find((entry) => entry.id === id)?.text ?? id;

  const mine = (item.response as { order?: string[] } | null)?.order ?? [];
  const right = (item.correctAnswer as { order?: string[] } | null)?.order ?? [];

  return (
    <table className="summary-table" style={{ marginTop: '0.5rem' }}>
      <thead>
        <tr>
          <th scope="col">#</th>
          <th scope="col">Your order</th>
          <th scope="col">Correct order</th>
        </tr>
      </thead>
      <tbody>
        {right.map((id, index) => (
          <tr key={id}>
            <th scope="row">{index + 1}</th>
            <td
              style={{
                color:
                  mine[index] === undefined
                    ? 'var(--muted)'
                    : mine[index] === id
                      ? 'var(--ok)'
                      : undefined,
              }}
            >
              {mine[index] === undefined ? '—' : text(mine[index] as string)}
            </td>
            <td data-testid={`correct-order-${index + 1}`}>{text(id)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function NumericReview({ item }: { item: AttemptReviewItem }) {
  const given = numericOf(item.response);
  const expected = numericOf(item.correctAnswer);

  return (
    <table className="summary-table" style={{ marginTop: '0.5rem' }}>
      <tbody>
        <tr>
          <th>Your answer</th>
          <td>{given ?? <span className="muted">—</span>}</td>
        </tr>
        <tr>
          <th>Correct answer</th>
          <td data-testid="correct-answer">{expected ?? <span className="muted">—</span>}</td>
        </tr>
      </tbody>
    </table>
  );
}

/**
 * The question's figure, in the review (Pass 7).
 *
 * Fetched through the SAME attempt-scoped endpoint the runner uses:
 * `attempt_media_asset()` asks only that the attempt is the caller's and has
 * started, both of which are true of a paper being reviewed. The authoring-side
 * media route is not an option here and should not be — a candidate has no reach
 * into `media_assets` at all.
 *
 * A question about a diagram, reviewed without the diagram, is not a review.
 */
function ReviewFigure({ attemptId, image }: { attemptId: string; image: MediaRef | undefined }) {
  if (!image) return null;

  return (
    <figure className="question-figure">
      {/* eslint-disable-next-line @next/next/no-img-element -- a signed,
          short-lived cross-origin URL behind a redirect; see question-view.tsx. */}
      <img src={`/api/v1/attempts/${attemptId}/media/${image.assetId}`} alt={image.alt} />
      <figcaption className="muted">{image.alt}</figcaption>
    </figure>
  );
}

export function AnswerReview({
  attemptId,
  items,
}: {
  attemptId: string;
  items: AttemptReviewItem[];
}) {
  return (
    <section className="card" data-testid="answer-review">
      <h2>Answer review</h2>
      <p className="muted">
        Your paper, with the correct answers. Options are shown in the order you saw them.
      </p>

      {items.map((item) => (
        <article
          key={item.attemptItemId}
          style={{
            borderTop: '1px solid var(--border)',
            paddingTop: '1rem',
            marginTop: '1rem',
          }}
          data-testid={`review-item-${item.position}`}
        >
          <header className="question-head">
            <h3 style={{ fontSize: '1rem', margin: 0 }}>
              Question {item.position}
              {item.sectionTitle ? (
                <span className="muted"> · {item.sectionTitle}</span>
              ) : null}
            </h3>
            <p className="muted" style={{ margin: 0 }}>
              <Verdict item={item} />{' '}
              <strong>
                {item.score === null ? '—' : formatMarks(item.score)} / {formatMarks(item.maxMarks)}
              </strong>
            </p>
          </header>

          {/*
            Pass 15. A fill-in-the-blank sentence is shown WITH the candidate's
            answers in the gaps, so its reviewer renders the stem and this
            paragraph stands down — the same split the runner makes.
          */}
          {item.type === 'fill_in_blank' ? null : (
            <p className="question-stem">{item.stemRich}</p>
          )}

          <ReviewFigure
            attemptId={attemptId}
            image={(item.payload as { media?: { stem?: MediaRef } } | null)?.media?.stem}
          />

          {item.type === 'fill_in_blank' ? (
            <FillInBlankReview item={item} />
          ) : item.type === 'numeric' ? (
            <NumericReview item={item} />
          ) : item.type === 'matching' ? (
            <MatchingReview item={item} />
          ) : item.type === 'ordering' ? (
            <OrderingReview item={item} />
          ) : (
            <ChoiceReview item={item} />
          )}
        </article>
      ))}
    </section>
  );
}

/** The two shapes this reviewer reads, named so the casts below stay legible. */
interface BlankSpecView {
  id: string;
  label?: string;
  normalization: { trim: boolean; caseSensitive: boolean; collapseSpaces: boolean };
}

interface BlankAnswerView {
  id: string;
  accepted: string[];
  pattern?: string;
}

/**
 * Fill in the blank, reviewed (Pass 15).
 *
 * Renders the sentence with what the candidate typed IN the gaps, then a table
 * of what each gap accepted. Showing the stem with its raw `[[1]]` markers and
 * a separate list of answers would make the reader reassemble the question in
 * their head — and the whole point of a review is to see the paper as it was
 * answered.
 *
 * Per-gap right/wrong is decided by the ENGINE's `blankIsCorrect()`, the same
 * function that graded it. A second implementation here would be a second
 * opinion about a mark the candidate can already see, which is how an appeal
 * starts.
 */
function FillInBlankReview({ item }: { item: AttemptReviewItem }) {
  const blanks =
    (item.payload as { blanks?: BlankSpecView[] } | null)?.blanks ?? [];
  const typed =
    (item.response as { blanks?: Record<string, string> } | null)?.blanks ?? {};
  const key =
    (item.correctAnswer as { blanks?: BlankAnswerView[] } | null)?.blanks ?? [];
  const keyed = new Map(key.map((entry) => [entry.id, entry]));

  const segments = splitStemByBlanks(item.stemRich);

  return (
    <>
      <p className="question-stem" data-testid="fib-review-stem">
        {segments.map((segment, index) => {
          if (segment.kind === 'text') return <span key={`t${index}`}>{segment.text}</span>;

          const blank = blanks[segment.index - 1];
          if (blank === undefined) return null;

          const given = typed[blank.id] ?? '';
          const answer = keyed.get(blank.id);
          const right =
            answer === undefined ? null : blankIsCorrect(given, answer, blank.normalization);

          return (
            <mark
              key={blank.id}
              className="fib-review-gap"
              data-correct={right === null ? 'unknown' : right ? 'true' : 'false'}
            >
              {given.trim() === '' ? '—' : given}
              {/* The glyph, not the colour, is what carries right/wrong (§10). */}
              <span aria-hidden="true">{right === null ? '' : right ? ' ✓' : ' ✕'}</span>
              <span className="sr-only">
                {right === null ? '' : right ? ' (correct)' : ' (not correct)'}
              </span>
            </mark>
          );
        })}
      </p>

      <table className="summary-table" style={{ marginTop: '0.5rem' }}>
        <thead>
          <tr>
            <th scope="col">Gap</th>
            <th scope="col">Your answer</th>
            <th scope="col">Accepted</th>
          </tr>
        </thead>
        <tbody>
          {blanks.map((blank, index) => {
            const answer = keyed.get(blank.id);
            const accepted = answer?.accepted ?? [];
            return (
              <tr key={blank.id}>
                <th scope="row">{blank.label ?? `Gap ${index + 1}`}</th>
                <td>
                  {(typed[blank.id] ?? '').trim() === '' ? (
                    <span className="muted">not answered</span>
                  ) : (
                    typed[blank.id]
                  )}
                </td>
                <td data-testid={index === 0 ? 'correct-answer' : undefined}>
                  {accepted.length === 0 ? (
                    <span className="muted">—</span>
                  ) : (
                    accepted.join(', ')
                  )}
                  {answer?.pattern === undefined ? null : (
                    <>
                      {accepted.length > 0 ? ' · ' : ''}
                      <span className="muted">anything matching /{answer.pattern}/</span>
                    </>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
