'use client';

import { useId } from 'react';
import { countWords, splitStemByBlanks } from '@/lib/engine';
import { QUESTION_TYPE_LABELS } from '@/lib/contracts';
import type {
  ArtifactView,
  CandidateQuestion,
  CodeRunView,
  MediaRef,
  ResponseValue,
} from '@/lib/contracts';
import { ArtifactAnswer, EssayAnswer, FillInBlankAnswer } from './answer-controls';
import { CodeAnswer } from './code-answer';

/**
 * The question renderer — the ONE definition of what a question looks like.
 *
 * Lifted out of the student runner in Pass 6 so the PDF import's review screen
 * can render a draft question with it. §8 requires the reviewer to see "every
 * draft question rendered as the student would see it", and the only way to keep
 * that true as the runner changes is for there to be nothing to keep in step: an
 * examiner approving a question is looking at the same component a candidate
 * will sit it in. Pass 7's authoring form uses it for the same reason.
 *
 * Presentation only, like everything in the runner: it renders what it is handed
 * and reports interaction upward. `disabled` is what the review screen uses to
 * make it read-only.
 *
 * ## Pass 8: the manually marked types
 *
 * `essay` renders a text box and a live word count; `file_upload` and
 * `photo_upload` render the upload controls in `./answer-controls`, which are
 * the only controls in the runner that talk to the server while a candidate is
 * answering. This component still decides nothing about them.
 *
 * ## Why matching and ordering are not drag-and-drop (Pass 7)
 *
 * Both are the obvious drag targets and both are rendered as ordinary form
 * controls instead — a `<select>` per prompt, and Move up / Move down buttons.
 *
 * §10 requires full keyboard operation and radio/checkbox semantics, and an
 * accessible drag-and-drop is not a styling problem but a second, parallel
 * keyboard interface that has to be built, taught to the candidate and tested.
 * A select is already keyboard-native, screen-reader-native, touch-native and
 * familiar; it needs no instructions and cannot be half-implemented. On exam
 * day, "every candidate can answer this" beats "it feels modern".
 */

/* ---------------------------------------------------------------------------
 * Question
 * ------------------------------------------------------------------------- */

interface Option {
  id: string;
  text: string;
}

interface Entry {
  id: string;
  text: string;
}

/** `payload.media`, as every type may carry it. */
interface Media {
  stem?: MediaRef;
  parts?: Record<string, MediaRef>;
}

/**
 * Turns an asset id into a URL the browser can fetch.
 *
 * Supplied by the host, because WHO is looking decides where the bytes come
 * from: the runner points at `/api/v1/attempts/:attemptId/media/:assetId`, which
 * re-authorises against the candidate's own paper on every request; the
 * authoring screens point at `/api/v1/media/:assetId/file`, which is gated by
 * RLS on `media_assets`. Neither URL carries a storage key, a bank or a hash.
 *
 * Absent, images are not rendered at all — an undecided source is not a reason
 * to guess at one.
 */
export type MediaSrc = (assetId: string) => string;

export function QuestionView({
  question,
  answer,
  disabled,
  onAnswer,
  onBlockedCopy,
  mediaSrc,
  artifacts,
  code,
}: {
  question: CandidateQuestion;
  /**
   * Structural rather than the runner's `AnswerState`: the only field a renderer
   * needs is the value. The runner passes its full state and it fits; the import
   * review screen passes a value and nothing else, which is honest about the
   * fact that a draft question has no sequence number and no flag.
   */
  answer: { value: ResponseValue } | undefined;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  /** Reports a blocked copy/cut/paste so an invigilator can see it. Optional. */
  onBlockedCopy?: ((kind: 'copy_blocked' | 'paste_blocked' | 'context_menu_blocked') => void) | undefined;
  /** Resolves an image's asset id to a URL. Without it, images are not shown. */
  mediaSrc?: MediaSrc | undefined;
  /**
   * Pass 8. Everything a file or photo answer needs: the attempt it belongs to,
   * the files already attached, and a way to re-read them.
   *
   * Passed in rather than fetched here, for the reason this component has always
   * been presentation-only: the runner owns the session and the server is the
   * authority on what is attached. Absent — on the import review screen and the
   * authoring preview — the control renders read-only, which is exactly right
   * for a question nobody is sitting.
   */
  artifacts?:
    | {
        attemptId: string;
        items: ArtifactView[];
        refresh: () => Promise<void>;
      }
    | undefined;
  /**
   * Pass 12. How a coding item runs its example tests.
   *
   * Absent on a preview — the authoring form and the import review screen have
   * no attempt for code to be run against — and the control then describes the
   * button rather than offering one that cannot work, exactly as the upload
   * control does.
   *
   * It is a CALLBACK and not a URL, because the browser must never hold the
   * execution service's address: the runner asks this application, and this
   * application asks Judge0 on its own isolated network.
   */
  code?:
    | {
        run: (language: string, source: string) => Promise<CodeRunView | string>;
      }
    | undefined;
}) {
  const payload = question.payload as
    | {
        options?: Option[];
        prompts?: Entry[];
        targets?: Entry[];
        items?: Entry[];
        tolerance?: { mode: string; value: number };
        unit?: string;
        media?: Media;
        // Pass 8
        wordLimit?: number;
        minWords?: number;
        rows?: number;
        accept?: string[];
        maxFiles?: number;
        maxImages?: number;
        minImages?: number;
        // Pass 12
        languages?: string[];
        starterCode?: Record<string, string>;
        limits?: { timeSec: number; memoryKb: number; outputKb: number };
        visibleTests?: Array<{
          id: string;
          name?: string;
          stdin: string;
          expectedStdout: string;
        }>;
        // Pass 15
        blanks?: Array<{
          id: string;
          label?: string;
          weight: number;
          normalization: { trim: boolean; caseSensitive: boolean; collapseSpaces: boolean };
        }>;
      }
    | null;

  const options = payload?.options ?? [];
  const value = answer?.value ?? null;
  const media = payload?.media;
  const partImage = (id: string) => media?.parts?.[id];

  /**
   * The Pass 5 copy guards.
   *
   * Hoisted into a constant because Pass 15 gave the stem a second renderer: a
   * fill-in-the-blank question's prose is the same question paper and must be
   * protected identically, and two copies of five handlers is how the two come
   * to disagree about one of them.
   *
   * A deterrent rather than a lock, and described as one: a determined
   * candidate can photograph the screen or read the DOM, and nothing a web page
   * does changes that. What this stops is the effortless path — select, Ctrl+C,
   * paste into a chat window — which is the one that actually leaks question
   * banks. Each attempt is recorded so an invigilator sees the pattern.
   */
  const copyGuards: React.HTMLAttributes<HTMLElement> = {
    onCopy: (event) => {
      event.preventDefault();
      onBlockedCopy?.('copy_blocked');
    },
    onCut: (event) => {
      event.preventDefault();
      onBlockedCopy?.('copy_blocked');
    },
    onPaste: (event) => {
      event.preventDefault();
      onBlockedCopy?.('paste_blocked');
    },
    onContextMenu: (event) => {
      event.preventDefault();
      onBlockedCopy?.('context_menu_blocked');
    },
    onDragStart: (event) => event.preventDefault(),
  };

  return (
    <section className="question" data-testid="question" data-position={question.position}>
      <header className="question-head row between wrap">
        <span className="row">
          <span className="badge blue">Question {question.position}</span>
          <small>
            {(QUESTION_TYPE_LABELS as Record<string, string>)[question.type] ?? question.type}
          </small>
        </span>
        {/*
          Pass 14. The marks, as the reference sheet's "+4 / −1" badge.

          Negative marking is shown in --ku-amber rather than red: it is a rule
          of the paper the candidate was told about on the instructions screen,
          not a warning about something that has gone wrong. The sign is part of
          the text, so the two numbers are distinguishable without colour.
        */}
        <p className="marks-badge">
          <span className="marks-badge-pos">+{question.maxMarks}</span>
          {question.negativeMarks > 0 ? (
            <>
              <span className="marks-badge-sep" aria-hidden="true">
                /
              </span>
              <span className="marks-badge-neg">
                −{question.negativeMarks}
                <span className="sr-only"> for a wrong answer</span>
              </span>
            </>
          ) : null}
        </p>
      </header>

      <div className="line" />

      {/*
        The stem is NOT SELECTABLE and cannot be copied (Pass 5, §14).

        A deterrent rather than a lock, and described as one: a determined
        candidate can photograph the screen or read the DOM, and nothing a web
        page does changes that. What this does stop is the effortless path —
        select, Ctrl+C, paste into a chat window — which is the one that
        actually leaks question banks. Each attempt is recorded so an
        invigilator sees the pattern.

        Rendered as text, not HTML. The DOMPurify-sanitised rich renderer the
        spec calls for is still outstanding; rendering as text is the safe side
        of that gap, not a substitute for it.
      */}
      {/*
        Pass 15. A fill-in-the-blank question's stem IS its answer control — the
        inputs sit inside the sentence — so for that one type the control
        renders the stem and this paragraph stands down. The copy guards travel
        with it, so the prose is protected there exactly as it is here.
      */}
      {question.type === 'fill_in_blank' ? (
        <FillInBlankAnswer
          stem={question.stemRich}
          blanks={payload?.blanks ?? []}
          value={value}
          disabled={disabled}
          onAnswer={onAnswer}
          splitStem={splitStemByBlanks}
          copyGuards={copyGuards}
        />
      ) : (
        <p className="question-stem no-copy" data-testid="question-stem" {...copyGuards}>
          {question.stemRich}
        </p>
      )}

      <QuestionImage image={media?.stem} mediaSrc={mediaSrc} testId="stem-image" />

      {question.type === 'numeric' ? (
        <NumericEntry
          value={value}
          unit={payload?.unit}
          tolerance={payload?.tolerance}
          disabled={disabled}
          onAnswer={onAnswer}
        />
      ) : question.type === 'matching' ? (
        <MatchingAnswer
          prompts={payload?.prompts ?? []}
          targets={payload?.targets ?? []}
          value={value}
          disabled={disabled}
          onAnswer={onAnswer}
          imageFor={partImage}
          mediaSrc={mediaSrc}
        />
      ) : question.type === 'ordering' ? (
        <OrderingAnswer
          items={payload?.items ?? []}
          value={value}
          disabled={disabled}
          onAnswer={onAnswer}
          imageFor={partImage}
          mediaSrc={mediaSrc}
        />
      ) : question.type === 'essay' ? (
        <EssayAnswer
          value={value}
          wordLimit={payload?.wordLimit}
          minWords={payload?.minWords}
          rows={payload?.rows}
          disabled={disabled}
          onAnswer={onAnswer}
          countWords={countWords}
        />
      ) : question.type === 'file_upload' || question.type === 'photo_upload' ? (
        artifacts ? (
          <ArtifactAnswer
            attemptId={artifacts.attemptId}
            attemptItemId={question.attemptItemId}
            kind={question.type}
            accept={payload?.accept}
            maxFiles={
              question.type === 'photo_upload'
                ? (payload?.maxImages ?? 3)
                : (payload?.maxFiles ?? 1)
            }
            disabled={disabled}
            artifacts={artifacts.items}
            onChanged={artifacts.refresh}
          />
        ) : (
          /*
           * No attempt behind this render — the import review screen, or the
           * authoring preview. Describing the control is honest; offering an
           * upload button that cannot work would not be.
           */
          <p className="muted" data-testid="artifact-preview">
            {question.type === 'photo_upload'
              ? 'Candidates add photographs here, from a file, a camera or their phone.'
              : 'The candidate attaches a file here.'}
          </p>
        )
      ) : question.type === 'coding' ? (
        <CodeAnswer
          attemptItemId={question.attemptItemId}
          languages={payload?.languages ?? []}
          starterCode={payload?.starterCode}
          limits={payload?.limits ?? { timeSec: 5, memoryKb: 131_072, outputKb: 256 }}
          visibleTests={payload?.visibleTests ?? []}
          value={value}
          disabled={disabled}
          onAnswer={onAnswer}
          /*
           * `onRun` is absent on a preview — the authoring form and the import
           * review screen have no attempt for the code to be run against, and
           * the control then describes the button rather than offering one that
           * cannot work.
           *
           * Where it IS present it asks the SERVER: the browser never holds the
           * execution service's address, and could not reach it if it did.
           */
          onRun={code?.run}
        />
      ) : question.type === 'mcq_multi' ? (
        <MultiChoice
          options={options}
          value={value}
          disabled={disabled}
          onAnswer={onAnswer}
          imageFor={partImage}
          mediaSrc={mediaSrc}
        />
      ) : (
        <SingleChoice
          options={options}
          value={value}
          disabled={disabled}
          onAnswer={onAnswer}
          imageFor={partImage}
          mediaSrc={mediaSrc}
        />
      )}
    </section>
  );
}

/* ---------------------------------------------------------------------------
 * Images
 * ------------------------------------------------------------------------- */

/**
 * One image on a question.
 *
 * Three accessibility decisions, all deliberate:
 *
 *   * `alt` is the description the author was REQUIRED to write. It is never
 *     empty here, because nothing in the system can store an image without one.
 *   * The figure is KEYBOARD REACHABLE (`tabIndex={0}` with a `group` role and
 *     the description as its accessible name). A sighted keyboard user can tab
 *     to the figure and a screen reader announces it as a stop on the way
 *     through the question, rather than it being an element only a mouse or a
 *     linear reading pass ever meets.
 *   * The description is also rendered VISIBLY, as a caption. If the image
 *     fails to load — a flaky lab network at 09:00 — the candidate still has the
 *     words, and nobody has to notice that a picture is missing to benefit.
 *
 * `<img>` rather than next/image: the source is a one-time redirect to a signed
 * URL on another origin, which the optimiser cannot usefully process, and the
 * exam runner deliberately keeps its dependencies minimal (§10).
 */
function QuestionImage({
  image,
  mediaSrc,
  testId,
}: {
  image: MediaRef | undefined;
  mediaSrc: MediaSrc | undefined;
  testId: string;
}) {
  if (!image || !mediaSrc) return null;

  return (
    <figure
      className="question-figure"
      data-testid={testId}
      tabIndex={0}
      role="group"
      aria-label={image.alt}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- a signed, short-lived
          cross-origin URL behind a redirect; next/image cannot optimise it and the
          runner keeps its dependency surface minimal (§10). */}
      <img
        src={mediaSrc(image.assetId)}
        alt={image.alt}
        loading="lazy"
        data-asset-id={image.assetId}
        onDragStart={(event) => event.preventDefault()}
      />
      <figcaption className="muted">{image.alt}</figcaption>
    </figure>
  );
}

/** An image attached to one option, prompt, target or orderable item. */
function PartImage({
  image,
  mediaSrc,
}: {
  image: MediaRef | undefined;
  mediaSrc: MediaSrc | undefined;
}) {
  if (!image || !mediaSrc) return null;

  return (
    /* eslint-disable-next-line @next/next/no-img-element -- see QuestionImage. */
    <img
      className="option-image"
      src={mediaSrc(image.assetId)}
      alt={image.alt}
      loading="lazy"
      data-asset-id={image.assetId}
      onDragStart={(event) => event.preventDefault()}
    />
  );
}

/* ---------------------------------------------------------------------------
 * Answer controls
 * ------------------------------------------------------------------------- */

function SingleChoice({
  options,
  value,
  disabled,
  onAnswer,
  imageFor,
  mediaSrc,
}: {
  options: Option[];
  value: ResponseValue;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  imageFor?: (id: string) => MediaRef | undefined;
  mediaSrc?: MediaSrc | undefined;
}) {
  // Per instance: two previews on one page must not be one radio group.
  const name = useId();
  const selected =
    value && 'selectedOptionId' in value ? value.selectedOptionId : null;

  return (
    <ul className="options" role="radiogroup" aria-label="Answer options">
      {options.map((option) => (
        <li key={option.id}>
          <label className={`option${selected === option.id ? ' selected' : ''}`}>
            <input
              type="radio"
              name={name}
              value={option.id}
              checked={selected === option.id}
              disabled={disabled}
              data-testid={`option-${option.id}`}
              onChange={() => onAnswer({ selectedOptionId: option.id })}
            />
            <span>
              {option.text}
              <PartImage image={imageFor?.(option.id)} mediaSrc={mediaSrc} />
            </span>
          </label>
        </li>
      ))}
    </ul>
  );
}

function MultiChoice({
  options,
  value,
  disabled,
  onAnswer,
  imageFor,
  mediaSrc,
}: {
  options: Option[];
  value: ResponseValue;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  imageFor?: (id: string) => MediaRef | undefined;
  mediaSrc?: MediaSrc | undefined;
}) {
  const selected =
    value && 'selectedOptionIds' in value && Array.isArray(value.selectedOptionIds)
      ? value.selectedOptionIds
      : [];

  return (
    <ul className="options" aria-label="Answer options (choose all that apply)">
      {options.map((option) => {
        const isOn = selected.includes(option.id);
        return (
          <li key={option.id}>
            <label className={`option${isOn ? ' selected' : ''}`}>
              <input
                type="checkbox"
                value={option.id}
                checked={isOn}
                disabled={disabled}
                data-testid={`option-${option.id}`}
                onChange={() =>
                  onAnswer({
                    selectedOptionIds: isOn
                      ? selected.filter((id) => id !== option.id)
                      : [...selected, option.id],
                  })
                }
              />
              <span>
                {option.text}
                <PartImage image={imageFor?.(option.id)} mediaSrc={mediaSrc} />
              </span>
            </label>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * matching — one labelled `<select>` per prompt.
 *
 * The candidate's answer is the complete set of rows, cleared ones included: a
 * row set back to "— choose —" is sent as an empty `targetId` rather than being
 * dropped, so clearing an answer is a SAVED act rather than an absence the
 * server has to infer. The engine normalises the empty row away before grading.
 */
function MatchingAnswer({
  prompts,
  targets,
  value,
  disabled,
  onAnswer,
  imageFor,
  mediaSrc,
}: {
  prompts: Entry[];
  targets: Entry[];
  value: ResponseValue;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  imageFor?: (id: string) => MediaRef | undefined;
  mediaSrc?: MediaSrc | undefined;
}) {
  const baseId = useId();
  const pairs =
    value && 'pairs' in value && Array.isArray(value.pairs) ? value.pairs : [];

  const chosen = new Map(pairs.map((pair) => [pair.promptId, pair.targetId ?? '']));

  const choose = (promptId: string, targetId: string) => {
    const next = prompts
      .map((prompt) => ({
        promptId: prompt.id,
        targetId: prompt.id === promptId ? targetId : (chosen.get(prompt.id) ?? ''),
      }))
      .filter((pair) => pair.targetId !== '' || chosen.has(pair.promptId));

    onAnswer({ pairs: next });
  };

  return (
    <ul className="matching" aria-label="Pair each item on the left with one on the right">
      {prompts.map((prompt, index) => {
        const selectId = `${baseId}-${prompt.id}`;
        return (
          <li key={prompt.id} className="matching-row">
            <label className="matching-prompt" htmlFor={selectId}>
              <span className="matching-index" aria-hidden="true">
                {index + 1}
              </span>
              <span>
                {prompt.text}
                <PartImage image={imageFor?.(prompt.id)} mediaSrc={mediaSrc} />
              </span>
            </label>
            <select
              id={selectId}
              className="matching-select"
              value={chosen.get(prompt.id) ?? ''}
              disabled={disabled}
              data-testid={`match-${prompt.id}`}
              onChange={(event) => choose(prompt.id, event.target.value)}
            >
              <option value="">— choose —</option>
              {targets.map((target) => (
                <option key={target.id} value={target.id}>
                  {target.text}
                </option>
              ))}
            </select>
          </li>
        );
      })}

      {/*
        The targets are listed as well as being in the dropdowns.

        A select shows one option at a time, so without this a candidate cannot
        read the right-hand column as a whole before deciding — which is how a
        matching question is actually answered. It is also where a target's own
        image can be shown at a usable size; a picture inside a native <option>
        is not renderable at all.
      */}
      <li className="matching-legend">
        <p className="muted">The options to choose from:</p>
        <ul>
          {targets.map((target) => (
            <li key={target.id}>
              {target.text}
              <PartImage image={imageFor?.(target.id)} mediaSrc={mediaSrc} />
            </li>
          ))}
        </ul>
      </li>
    </ul>
  );
}

/**
 * ordering — a list the candidate rearranges with Move up / Move down.
 *
 * The presented order is the one the server composed for this attempt, and the
 * candidate's answer is always the WHOLE sequence: there is no partial state to
 * reason about, no "unplaced" tray, and the first interaction is therefore the
 * first time an answer exists. Until then the item is unanswered, which is what
 * the palette shows and what the engine scores as zero.
 *
 * Each button names the item it moves, so a screen-reader user hears "Move
 * Metaphase up" rather than twelve identical buttons called "Move up".
 */
function OrderingAnswer({
  items,
  value,
  disabled,
  onAnswer,
  imageFor,
  mediaSrc,
}: {
  items: Entry[];
  value: ResponseValue;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
  imageFor?: (id: string) => MediaRef | undefined;
  mediaSrc?: MediaSrc | undefined;
}) {
  const stored = value && 'order' in value && Array.isArray(value.order) ? value.order : null;

  const byId = new Map(items.map((item) => [item.id, item]));

  /**
   * The sequence on screen: the candidate's own if they have moved anything,
   * otherwise the presented order. Ids the paper does not contain are dropped
   * and ids the answer omits are appended, so a stale saved answer from an
   * earlier version of the item cannot leave the list short.
   */
  const sequence: Entry[] = (() => {
    if (stored === null) return items;
    const seen = new Set<string>();
    const out: Entry[] = [];
    for (const id of stored) {
      const item = byId.get(id);
      if (item && !seen.has(id)) {
        seen.add(id);
        out.push(item);
      }
    }
    for (const item of items) if (!seen.has(item.id)) out.push(item);
    return out;
  })();

  const move = (from: number, to: number) => {
    if (to < 0 || to >= sequence.length) return;
    const next = [...sequence];
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    onAnswer({ order: next.map((item) => item.id) });
  };

  return (
    <ol className="ordering" aria-label="Put these in the correct order">
      {sequence.map((item, index) => (
        <li key={item.id} className="ordering-row" data-testid={`order-${item.id}`}>
          <span className="ordering-index" aria-hidden="true">
            {index + 1}
          </span>
          <span className="ordering-text">
            {item.text}
            <PartImage image={imageFor?.(item.id)} mediaSrc={mediaSrc} />
          </span>
          <span className="ordering-controls">
            <button
              className="btn outline btn-small"
              type="button"
              disabled={disabled || index === 0}
              aria-label={`Move ${item.text} up`}
              data-testid={`order-up-${item.id}`}
              onClick={() => move(index, index - 1)}
            >
              ↑
            </button>
            <button
              className="btn outline btn-small"
              type="button"
              disabled={disabled || index === sequence.length - 1}
              aria-label={`Move ${item.text} down`}
              data-testid={`order-down-${item.id}`}
              onClick={() => move(index, index + 1)}
            >
              ↓
            </button>
          </span>
        </li>
      ))}
    </ol>
  );
}

function NumericEntry({
  value,
  unit,
  tolerance,
  disabled,
  onAnswer,
}: {
  value: ResponseValue;
  unit?: string | undefined;
  tolerance?: { mode: string; value: number } | undefined;
  disabled: boolean;
  onAnswer: (value: ResponseValue) => void;
}) {
  const inputId = useId();
  const current = value && 'value' in value && value.value !== null ? String(value.value) : '';

  return (
    <div className="numeric-entry">
      <label className="field" htmlFor={inputId}>
        <span>Your answer{unit ? ` (${unit})` : ''}</span>
        <input
          id={inputId}
          type="text"
          inputMode="decimal"
          autoComplete="off"
          value={current}
          disabled={disabled}
          data-testid="numeric-answer"
          onChange={(event) => onAnswer({ value: event.target.value })}
        />
      </label>
      {tolerance ? (
        <p className="muted">
          Accepted within ±{tolerance.value}
          {tolerance.mode === 'relative' ? ' (relative)' : ''}
        </p>
      ) : null}
    </div>
  );
}
