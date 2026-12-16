import type { AttemptReviewItem, MediaRef } from '@/lib/contracts';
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

          <p className="question-stem">{item.stemRich}</p>

          <ReviewFigure
            attemptId={attemptId}
            image={(item.payload as { media?: { stem?: MediaRef } } | null)?.media?.stem}
          />

          {item.type === 'numeric' ? (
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
