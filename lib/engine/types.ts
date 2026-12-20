import type { Result } from './result';
import type { QtiExportFragment } from './qti/types';

/**
 * Engine-facing types. Deliberately structural: the engine knows nothing about
 * Postgres rows, Supabase or HTTP — services map DB rows into these shapes.
 */

export type QuestionTypeKey =
  | 'mcq_single'
  | 'mcq_multi'
  | 'true_false'
  | 'numeric'
  /** Pass 7: pair each prompt with a target. */
  | 'matching'
  /** Pass 7: put a set of items into the correct sequence. */
  | 'ordering'
  /** Pass 8: a written answer, marked by a human against a rubric. */
  | 'essay'
  /** Pass 8: a file the candidate uploads, marked by a human. */
  | 'file_upload'
  /** Pass 8 (BUILD-SPEC §15.2): one or more photographs of written work. */
  | 'photo_upload'
  /** Pass 12: source code, executed against test cases by an isolated service. */
  | 'coding'
  /** Pass 15: a stem with ordered blanks, each matched against accepted text. */
  | 'fill_in_blank';

export const QUESTION_TYPE_KEYS: readonly QuestionTypeKey[] = [
  'mcq_single',
  'mcq_multi',
  'true_false',
  'numeric',
  'matching',
  'ordering',
  'essay',
  'file_upload',
  'photo_upload',
  'coding',
  'fill_in_blank',
];

/**
 * The marks a handler returns when no machine may decide the mark (Pass 8).
 *
 * `grade()` returns this instead of a number for every manually-marked type, and
 * that is the whole mechanism: there is no "default to zero" path and no flag a
 * caller might forget to read. `gradeItem()` turns it into a PENDING item, and a
 * pending item keeps an attempt out of a released result until a human has
 * marked it.
 *
 * A sentinel rather than `null` because null already means "unanswered" all over
 * this engine, and the two are opposites: an unanswered essay still needs a
 * human to record the zero.
 */
export const NEEDS_MANUAL = 'needs_manual' as const;
export type ManualScore = typeof NEEDS_MANUAL;

/** What `grade()` returns: marks, or "a human must decide this". */
export type Score = number | ManualScore;

export function isNeedsManual(score: Score): score is ManualScore {
  return score === NEEDS_MANUAL;
}

export type AttemptStatus =
  | 'PRECREATED'
  | 'IN_PROGRESS'
  | 'SUBMITTED'
  | 'AUTO_SUBMITTED'
  /**
   * Pass 8: submitted, auto-graded as far as a machine can, and waiting for a
   * human to mark at least one item.
   *
   * It is a FINALISED status in every sense that matters — no further responses
   * are accepted, the paper is evidence, and the submission facts
   * (`submitted_at`, `submit_reason`) are already recorded. What it adds is a
   * single queryable answer to "is this cohort finished being marked?", which a
   * release decision, a results console and an exam controller all need.
   *
   * Pass 5 deliberately added no statuses, and that reasoning still holds for
   * pause and suspend: those are facts about a SITTING, and a sitting already
   * had a status. This is a fact about MARKING, which had no representation at
   * all — the alternative was a `count(*)` over `grading_tasks` in every
   * predicate that wanted to know.
   *
   * When the last manual item is marked the attempt returns to the status its
   * submission implies, via `statusForSubmitReason()`.
   */
  | 'NEEDS_MANUAL'
  | 'VOIDED';

/**
 * Mirrors the submit_reason CHECK constraint in migration 0005, widened by 0008.
 *
 * `integrity_suspended` is Pass 5's: the server ended the sitting because the
 * candidate exceeded the exam's warning allowance. It is deliberately a REASON
 * on the ordinary finalise path rather than a status of its own — a suspended
 * paper is a submitted paper, graded and handled like any other, and the reason
 * is what a transcript, an appeal or an invigilator needs to read.
 */
export type SubmitReason =
  | 'user'
  | 'timeout'
  | 'invigilator'
  | 'window_closed'
  | 'integrity_suspended';

export const SUBMIT_REASONS: readonly SubmitReason[] = [
  'user',
  'timeout',
  'invigilator',
  'window_closed',
  'integrity_suspended',
];

/** Reasons only the SYSTEM may give. A candidate may only ever submit as 'user'. */
export const SYSTEM_SUBMIT_REASONS: readonly SubmitReason[] = [
  'timeout',
  'invigilator',
  'window_closed',
  'integrity_suspended',
];

/**
 * The finalisation status a submit reason implies (Pass 8).
 *
 * The exact inverse of the mapping `finalize_attempt()` has applied since
 * Pass 3 — `case when p_reason = 'user' then 'SUBMITTED' else 'AUTO_SUBMITTED'`
 * — lifted into the engine because Pass 8 needs to run it BACKWARDS: an attempt
 * parked in `NEEDS_MANUAL` while a human marks it must return to the status its
 * submission implies, and re-deriving that in SQL would be a second copy of a
 * rule that has to agree with the first one for ever.
 */
export function statusForSubmitReason(reason: SubmitReason | null): AttemptStatus {
  return reason === 'user' ? 'SUBMITTED' : 'AUTO_SUBMITTED';
}

/**
 * Marking policy for an item (docs/BUILD-SPEC.md §7).
 *
 * `negativeMarks` is a positive magnitude; the engine applies it as a penalty.
 * `partialCredit` only affects multi-select grading.
 */
export interface ScoringPolicy {
  /** Marks for a fully correct response. */
  maxMarks: number;
  /** Deducted for a wrong response. Positive number, applied as `-negativeMarks`. */
  negativeMarks: number;
  /** Multi-select behaviour. Ignored by single-answer types. */
  partialCredit: PartialCreditPolicy;
}

export type PartialCreditPolicy = 'none' | 'partial' | 'partial_with_penalty';

export const PARTIAL_CREDIT_POLICIES: readonly PartialCreditPolicy[] = [
  'none',
  'partial',
  'partial_with_penalty',
];

/** One selectable option. `id` is stable across versions; `text` is display-only. */
export interface QuestionOption {
  id: string;
  text: string;
}

/**
 * A picture attached to a question (Pass 7).
 *
 * `assetId` is a `media_assets` row; `alt` is the description a screen reader
 * reads and a candidate on a failed image sees. Both are REQUIRED — an image
 * with no alternative text is inaccessible, and an exam that cannot be sat by a
 * blind candidate is not an exam, it is a lawsuit.
 *
 * The description is SNAPSHOTTED here rather than read from the asset at
 * delivery time, which is deliberate: `question_versions` is immutable, so what
 * the version records is what a reviewer approved. Editing an asset's own
 * `alt_text` afterwards changes future authoring, not a frozen paper.
 *
 * There is no URL and no storage key on this type. The candidate is handed an
 * ASSET ID and fetches it through an attempt-scoped endpoint, so a reference
 * discloses nothing about the bank it came from.
 */
export interface MediaRef {
  assetId: string;
  alt: string;
}

/**
 * Where a question's pictures hang.
 *
 * `stem` is the figure for the question itself. `parts` is keyed by the id of
 * the thing it belongs to — an option id, a matching prompt or target id, an
 * ordering item id — so one map serves every type without the payload shape
 * having to know which type it is on.
 */
export interface QuestionMedia {
  stem?: MediaRef;
  parts?: Record<string, MediaRef>;
}

/** Any payload may carry media; every type's payload extends this. */
export interface MediaBearingPayload {
  media?: QuestionMedia;
}

/** Type-specific payloads (the authoring side of question_versions.payload_jsonb). */
export interface ChoicePayload extends MediaBearingPayload {
  options: QuestionOption[];
}

export type ToleranceMode = 'absolute' | 'relative';

export interface NumericPayload extends MediaBearingPayload {
  tolerance: { mode: ToleranceMode; value: number };
  /** Display-only, e.g. "m/s". */
  unit?: string;
}

/* ---------------------------------------------------------------------------
 * Pass 15 — fill in the blank
 * ------------------------------------------------------------------------- */

/**
 * How a blank's accepted answers are compared with what the candidate typed.
 *
 * This lives in the PAYLOAD, not the answer key, and that is deliberate: "case
 * does not matter here" is guidance a candidate is entitled to before they
 * answer, not a secret. The accepted answers themselves are in the answer key,
 * which `authenticated` has no SELECT grant on (Pass 1).
 *
 * All three are explicit booleans rather than optional flags, because a
 * normalisation rule that is absent reads as "off" and the kindest default
 * (trim and ignore case) is not the one an absent field would give.
 */
export interface BlankNormalization {
  /** Strip leading and trailing whitespace before comparing. */
  trim: boolean;
  /** When false, "Paris" and "paris" are the same answer. */
  caseSensitive: boolean;
  /** Collapse internal runs of whitespace to a single space. */
  collapseSpaces: boolean;
}

/** One blank, as the candidate meets it. Carries no accepted answer. */
export interface BlankSpec {
  id: string;
  /**
   * Optional hint rendered as the input's accessible label, e.g. "the city".
   * Without one the input is labelled "Blank 1 of 3", which is the minimum a
   * screen-reader user needs to know where they are in the sentence.
   */
  label?: string;
  /**
   * This blank's share of the item, relative to the other blanks. Default 1,
   * so the ordinary item is "fraction of blanks correct"; a weight exists for
   * the paper where one blank is the hard half of a two-mark question.
   */
  weight: number;
  normalization: BlankNormalization;
}

/**
 * fill_in_blank — the stem carries `[[1]]`, `[[2]]` … markers and this lists
 * the blanks they stand for, in reading order.
 */
export interface FillInBlankPayload extends MediaBearingPayload {
  blanks: BlankSpec[];
}

/** The accepted answers for one blank. Lives only in `answer_key_jsonb`. */
export interface BlankAnswer {
  id: string;
  /** Any one of these, compared after normalisation, is correct. */
  accepted: string[];
  /**
   * An optional regular expression accepted as an ALTERNATIVE to the list.
   *
   * Anchored and screened by `screenBlankPattern()` before it is ever compiled
   * — see the handler for what is refused and why.
   */
  pattern?: string;
}

export interface FillInBlankKey {
  blanks: BlankAnswer[];
}

/**
 * What the candidate typed, keyed by blank id.
 *
 * A blank left empty is simply absent (or an empty string); the handler
 * normalises both to "unanswered" and an item with nothing in any blank scores
 * 0 rather than a penalty.
 */
export type FillInBlankValue = { blanks: Record<string, string> } | null;

/* ---------------------------------------------------------------------------
 * Pass 7 — matching and ordering
 * ------------------------------------------------------------------------- */

/** One side of a matching item. Same shape as an option, named for its role. */
export interface MatchEntry {
  id: string;
  text: string;
}

/**
 * matching — left-hand prompts paired with right-hand targets.
 *
 * Targets may outnumber prompts (distractors are the point of a good matching
 * item) and a target may legitimately serve more than one prompt, so the
 * cardinality is not enforced to be 1:1 — only that every prompt has exactly one
 * answer.
 */
export interface MatchingPayload extends MediaBearingPayload {
  prompts: MatchEntry[];
  targets: MatchEntry[];
}

/** One prompt-to-target pairing, in a key or in a response. */
export interface MatchPair {
  promptId: string;
  targetId: string;
}

/** The correct pairing: exactly one entry per prompt. */
export interface MatchingKey {
  pairs: MatchPair[];
}

/** What the candidate paired. A prompt they left alone simply has no entry. */
export type MatchingValue = { pairs: MatchPair[] } | null;

/* ---------------------------------------------------------------------------
 * Pass 8 — manually marked types
 * ------------------------------------------------------------------------- */

/**
 * One row of a marking rubric.
 *
 * Lives on `question_versions.rubric_jsonb`, which has NO select grant for
 * `authenticated` — the same mechanism that protects `answer_key_jsonb`, and for
 * the same reason: a rubric spells out what a good answer contains, so handing
 * one to a candidate mid-exam is handing over most of the answer.
 */
export interface RubricCriterion {
  id: string;
  label: string;
  maxPoints: number;
  /**
   * What distinguishes full marks from half, in the marker's language.
   *
   * `| undefined` explicitly, so the Zod-inferred shape in `lib/contracts` is
   * structurally identical under `exactOptionalPropertyTypes`. These two types
   * describe the same JSONB and must be assignable in both directions, or every
   * boundary between them needs a cast — which is how two definitions of one
   * shape start to drift.
   */
  guidance?: string | undefined;
}

export interface Rubric {
  criteria: RubricCriterion[];
  /** Guidance about the item as a whole. */
  notes?: string | undefined;
}

/** What one grader awarded, per criterion. */
export interface CriterionAward {
  criterionId: string;
  points: number;
  comment?: string | undefined;
}

/** essay — a written answer. */
export interface EssayPayload extends MediaBearingPayload {
  /** Words the candidate may write. Advisory to the candidate, shown by the runner. */
  wordLimit?: number;
  /** A floor, for "answer in at least 150 words". */
  minWords?: number;
  /** Rows the runner shows as an answer box. Presentation only. */
  rows?: number;
}

export type EssayValue = { text: string } | null;

/**
 * file_upload and photo_upload share one response shape: the ids of the
 * ARTIFACTS the candidate's answer consists of.
 *
 * The candidate's browser never composes this list. The upload endpoint writes
 * an `answer_artifacts` row and rewrites the response from the table in the same
 * transaction, so the list is always what the server actually holds — there is
 * no request in which a candidate names an artifact id at all.
 */
export type ArtifactValue = { artifactIds: string[] } | null;

export interface FileUploadPayload extends MediaBearingPayload {
  /** Accepted extensions, lower-case with the dot: ['.pdf', '.docx']. */
  accept?: string[];
  maxFiles?: number;
  /** Per-file ceiling. The server enforces its own absolute cap as well. */
  maxBytes?: number;
}

export interface PhotoUploadPayload extends MediaBearingPayload {
  maxImages?: number;
  minImages?: number;
}

/**
 * A manually marked type has no answer key, and says so with an empty object
 * rather than with null: `question_versions.answer_key_jsonb` is `not null`, and
 * a type whose key is structurally empty is clearer than one whose key column is
 * a special case.
 */
export type NoAnswerKey = Record<string, never>;

/* ---------------------------------------------------------------------------
 * coding (Pass 12, BUILD-SPEC §14)
 * ------------------------------------------------------------------------- */

/**
 * Language keys this platform understands.
 *
 * STABLE keys, not Judge0 language ids. An id identifies "Python (3.8.1)" in one
 * Judge0 build and something else in the next, so storing one in a frozen
 * `question_versions` row would mean a paper quietly changing language between
 * exam seasons. The service maps key -> id, and that map is deployment
 * configuration (see lib/services/coding/languages.ts).
 */
export type CodeLanguageKey =
  | 'python3'
  | 'javascript'
  | 'typescript'
  | 'java'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'go'
  | 'rust'
  | 'ruby'
  | 'php'
  | 'kotlin';

export const CODE_LANGUAGE_KEYS: readonly CodeLanguageKey[] = [
  'python3',
  'javascript',
  'typescript',
  'java',
  'c',
  'cpp',
  'csharp',
  'go',
  'rust',
  'ruby',
  'php',
  'kotlin',
];

/**
 * One test case: stdin in, expected stdout out.
 *
 * Deliberately the simplest contract an execution service can honour — a program
 * reads its input and prints its answer. Richer shapes (a unit-test harness, a
 * function signature to call) are a later pass's problem, and would be a change
 * to this payload rather than to the engine's scoring.
 */
export interface CodeTest {
  /** Stable within the version. Used to join a result back to its test. */
  id: string;
  /** Shown to the candidate for a VISIBLE test; never for a hidden one. */
  name?: string;
  stdin: string;
  expectedStdout: string;
  /**
   * Weight for scoring. Defaults to 1. A heavier test is worth more of the
   * item's marks — the engine does the arithmetic and the author does not have
   * to make the weights sum to anything in particular.
   */
  weight?: number;
}

/** Caps attached to EVERY submission. A hang is a failed test, never a wait. */
export interface CodeLimits {
  /** Per test, in seconds. Judge0's `cpu_time_limit`. */
  timeSec: number;
  /** Per test, in kilobytes. Judge0's `memory_limit`. */
  memoryKb: number;
  /** Per test, in kilobytes. Judge0's `stdout`/`stderr` truncation point. */
  outputKb: number;
}

/**
 * question_versions.payload_jsonb for a coding item — everything a candidate is
 * allowed to see, plus the limits (which they are TOLD, because a time limit the
 * candidate cannot see is a trap).
 */
export interface CodingPayload extends MediaBearingPayload {
  /** The problem statement is the stem; this is the machine-readable rest. */
  languages: CodeLanguageKey[];
  /** Pre-filled editor contents, per language. */
  starterCode?: Partial<Record<CodeLanguageKey, string>>;
  limits: CodeLimits;
  /** The examples a candidate may run during the exam. */
  visibleTests: CodeTest[];
}

/**
 * question_versions.answer_key_jsonb for a coding item: the HIDDEN tests and an
 * optional reference solution.
 *
 * Behind the Pass 1 answer-key machinery, which is the whole point — `authenticated`
 * has no SELECT grant on that column, so the hidden tests are unreachable from a
 * session by construction rather than by a careful query. `toCandidatePayload`
 * cannot leak them because it is never handed them.
 */
export interface CodingKey {
  hiddenTests: CodeTest[];
  /** For a human to check the tests against. Never executed by this system. */
  referenceSolution?: { language: CodeLanguageKey; source: string };
}

/** Why one test did not pass. `passed` is the only verdict scoring reads. */
export type CodeTestStatus =
  | 'passed'
  | 'wrong_output'
  | 'timeout'
  | 'runtime_error'
  | 'compile_error'
  | 'output_limit'
  | 'internal_error';

/**
 * One test's outcome, as the EXECUTION SERVICE reported it.
 *
 * The engine does not execute code — it has no I/O and never will. It is handed
 * these and does arithmetic, which is what makes the scoring of a coding question
 * unit-testable without a container.
 */
export interface CodeTestResult {
  testId: string;
  hidden: boolean;
  passed: boolean;
  status: CodeTestStatus;
  timeMs?: number;
  memoryKb?: number;
}

/**
 * responses.value_jsonb for a coding item.
 *
 * `testResults` is SERVER-SUPPLIED and never sent by a candidate — exactly like
 * Pass 8's `artifactIds`. `save_response()` refuses the key outright, so there is
 * no request in which a candidate reports their own test results; the grading
 * worker attaches them from `code_test_results`, which only it can write.
 */
export type CodingValue =
  | {
      language: CodeLanguageKey;
      source: string;
      testResults?: CodeTestResult[];
    }
  | null;

/** ordering — a set of items the candidate puts into sequence. */
export interface OrderingPayload extends MediaBearingPayload {
  items: MatchEntry[];
}

/** The correct sequence, as item ids. */
export interface OrderingKey {
  order: string[];
}

/** The submitted sequence. */
export type OrderingValue = { order: string[] } | null;

/** Type-specific answer keys (question_versions.answer_key_jsonb). */
export interface SingleChoiceKey {
  correctOptionId: string;
}

export interface MultiChoiceKey {
  correctOptionIds: string[];
}

export interface NumericKey {
  expected: number;
}

/** Candidate responses (responses.value_jsonb). `null` means unanswered. */
export type SingleChoiceValue = { selectedOptionId: string } | null;
export type MultiChoiceValue = { selectedOptionIds: string[] } | null;
export type NumericValue = { value: number } | null;

/**
 * A question version as the engine sees it. `services` map a
 * question_versions row (plus its answer key, read via get_answer_key) into this.
 */
export interface QuestionVersionLike<Payload, Key> {
  id: string;
  type: QuestionTypeKey;
  stemRich: string;
  payload: Payload;
  answerKey: Key;
  defaultMarks: number;
  negativeMarks: number;
}

/** The authoring-time definition, before an id exists. */
export type QuestionDefinition<Payload, Key> = Omit<QuestionVersionLike<Payload, Key>, 'id'>;

/**
 * What a candidate is allowed to see. There is no answer-key field on this type,
 * so a handler cannot leak one by accident — and the database refuses to select
 * the column anyway (migration 0002, §5).
 */
export interface CandidateView<Payload = unknown> {
  questionVersionId: string;
  type: QuestionTypeKey;
  stemRich: string;
  payload: Payload;
  maxMarks: number;
  negativeMarks: number;
}

/**
 * How ONE item is presented to ONE candidate (Pass 7).
 *
 * Choice types need only `optionOrder` — the permutation composition already
 * computed and stored on `attempt_items`, because an option list has exactly one
 * order to fix. Matching and ordering present TWO and ONE further lists
 * respectively, and storing a permutation per list would mean widening
 * `attempt_items` every time a type is added; so those types are handed the
 * attempt's `seed` and derive their own sub-streams from it, exactly as paper
 * composition derives `draw:`, `order:` and `options:`.
 *
 * Both routes give the same guarantee: the paper a candidate saw is
 * reconstructible from the attempt's stored seed alone, years later, with no
 * other state. The engine still does all the deciding — the caller supplies the
 * seed, never a random number.
 */
export interface CandidatePresentation {
  /** Permutation of [0, optionCount) from attempt_items.option_order. */
  optionOrder?: readonly number[] | undefined;
  /** attempts.seed. Required by types that shuffle a list of their own. */
  seed?: string | number | bigint | undefined;
  /**
   * The exam version's `shuffle.options` setting. Absent means "do not shuffle":
   * a renderer with no exam behind it — the authoring preview, the import review
   * screen — must show the authored order.
   */
  shuffle?: boolean | undefined;
}

/**
 * Every question type implements this, purely (docs/BUILD-SPEC.md §7).
 *
 * `presentation` carries the per-attempt ordering: see CandidatePresentation.
 */
export interface QuestionTypeHandler<
  Payload = unknown,
  Value = unknown,
  Key = unknown,
  CandidatePayload = Payload,
> {
  readonly key: QuestionTypeKey;

  /**
   * Whether a human must mark this type (Pass 8).
   *
   * Declared as well as implied by `grade()` returning NEEDS_MANUAL, because two
   * callers need the answer BEFORE grading: the authoring side (does this
   * question need a rubric?) and `gradeItem()` (an unparseable response on an
   * auto item scores 0, but on a manual item it still goes to a human — refusing
   * to show a marker a malformed answer helps nobody).
   *
   * The two must agree, and `__tests__/manual-marking.test.ts` is the guard:
   * for every registered handler, `manual === true` exactly when `grade()`
   * returns NEEDS_MANUAL.
   */
  readonly manual: boolean;

  /** Authoring-time validation of payload + answer key together. */
  validateDefinition(
    definition: QuestionDefinition<Payload, Key>,
  ): Result<QuestionDefinition<Payload, Key>>;

  /** Strips the answer key and applies this attempt's presentation order. */
  toCandidatePayload(
    version: QuestionVersionLike<Payload, Key>,
    presentation?: CandidatePresentation,
  ): Result<CandidateView<CandidatePayload>>;

  /** Shape/range check of a candidate response. */
  validateResponse(value: unknown): Result<Value>;

  /**
   * Pure scoring. Deterministic, side-effect free, rounded to 3 decimals.
   *
   * `payload` is the authored payload for the item. The spec writes this as
   * `grade(value, answerKey, policy)`; the fourth argument exists because a
   * numeric item's tolerance lives in the payload rather than the key (the
   * candidate is told how precise an answer must be). Choice types ignore it.
   * Prefer gradeResponse() from ./question-types, which supplies it for you.
   *
   * Returns `NEEDS_MANUAL` for a manually marked type (Pass 8) — never a number,
   * not even zero for an empty answer. A machine deciding that a blank essay
   * scores nothing sounds harmless until the answer was a photograph that failed
   * to upload.
   */
  grade(value: Value, answerKey: Key, policy: ScoringPolicy, payload?: Payload): Score;

  /**
   * QTI 2.1 export (Pass 13). OPTIONAL, and the optionality is the design.
   *
   * A type that QTI 2.1 cannot express does not implement this, and the export
   * service reports it as unexportable with the handler's own reason
   * (`QTI_UNEXPORTABLE`) rather than writing an approximation. `coding` is the
   * case: there is no interaction for "run this source against hidden tests",
   * and inventing one would either lose the tests or publish them.
   *
   * It returns a FRAGMENT — the interaction, the correct response and what the
   * format cannot carry — never XML. The serialiser in lib/engine/qti owns the
   * angle brackets, so a handler cannot produce a malformed document and every
   * item in a package is written by one piece of code.
   */
  toQtiExport?(version: QuestionVersionLike<Payload, Key>): Result<QtiExportFragment>;
}

export type AnyQuestionTypeHandler = QuestionTypeHandler<never, never, never, never>;
