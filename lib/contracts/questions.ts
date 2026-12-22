import { z } from 'zod';
import { CodingKeyInput, CodingPayloadInput } from './coding';
import { NonEmptyText, Uuid } from './primitives';
import { Rubric } from './rubric';

/**
 * Question-bank contracts. These mirror the engine's types (lib/engine/types.ts)
 * and the 0002 schema, and are the validation boundary for every authoring API.
 *
 * The engine owns *semantic* validation (is the answer key one of the options?
 * is a relative tolerance around zero sane?) through validateDefinition. These
 * schemas own *shape* validation. Both run on every import row.
 */

export const QuestionType = z.enum([
  'mcq_single',
  'mcq_multi',
  'true_false',
  'numeric',
  'matching',
  'ordering',
  // Pass 8 — marked by a human, never by the engine.
  'essay',
  'file_upload',
  'photo_upload',
  /**
   * Pass 12 — executed against test cases by an isolated service.
   *
   * Listed here because it is a question type like any other to the registry,
   * the paper and the grader. It is NOT importable from a spreadsheet: a coding
   * item's tests are multi-line stdin and expected stdout, which do not fit a
   * cell, so `mapRow()` refuses it by name with that explanation rather than
   * failing on a missing column. Coding questions are authored in the console.
   */
  'coding',
  /**
   * Pass 15 — a stem with ordered gaps the candidate types into.
   *
   * Auto-marked: each blank's accepted answers live in `answer_key_jsonb` and
   * are compared after the blank's own normalisation. Importable from a
   * spreadsheet and from a QTI `textEntryInteraction`, unlike `coding`.
   */
  'fill_in_blank',
]);
export type QuestionType = z.infer<typeof QuestionType>;

/**
 * How each type is named to a human. Lives here rather than in a component so a
 * type picker in the exam builder and one in the import review screen cannot
 * call the same thing two different things.
 */
export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = {
  mcq_single: 'Multiple choice — one answer',
  mcq_multi: 'Multiple choice — several answers',
  true_false: 'True / false',
  numeric: 'Numeric answer',
  matching: 'Matching — pair each prompt with a target',
  ordering: 'Ordering — put the items into sequence',
  essay: 'Essay / descriptive — marked by a person',
  file_upload: 'File answer — marked by a person',
  photo_upload: 'Photo answer — marked by a person',
  coding: 'Coding — run against test cases',
  fill_in_blank: 'Fill in the blank — type into the gaps',
};

/**
 * The types a human marks. Mirrors `manual` on each engine handler, and
 * `tests/unit/manual-types.test.ts` asserts the two agree — a type listed in one
 * and not the other would mean a question nobody is asked to mark.
 */
export const MANUAL_QUESTION_TYPES = ['essay', 'file_upload', 'photo_upload'] as const;

export function isManualType(type: unknown): boolean {
  return (MANUAL_QUESTION_TYPES as readonly unknown[]).includes(type);
}

export const PartialCredit = z.enum(['none', 'partial', 'partial_with_penalty']);
export type PartialCredit = z.infer<typeof PartialCredit>;

export const ToleranceMode = z.enum(['absolute', 'relative']);
export type ToleranceMode = z.infer<typeof ToleranceMode>;

export const QuestionStatus = z.enum(['draft', 'review', 'published', 'retired']);
export type QuestionStatus = z.infer<typeof QuestionStatus>;

/** Marks are numeric(8,3) in Postgres; mirror that here so values round-trip. */
const Marks = z
  .number()
  .finite()
  .min(0)
  .max(99_999)
  .refine((v) => Number.isInteger(v * 1000), 'at most 3 decimal places');

export const QuestionOption = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'option id may contain letters, digits, _ and - only'),
  text: z.string().trim().min(1).max(2000),
});
export type QuestionOption = z.infer<typeof QuestionOption>;

/**
 * An image attached to a question (Pass 7).
 *
 * Alt text is required HERE as well as in `lib/engine` and in Postgres. Shape
 * validation would normally stop at "is it a string"; this one goes further
 * because an empty description is the single most likely way an inaccessible
 * question reaches a candidate, and `.min(1)` is cheaper than an appeal.
 */
export const MediaRef = z.object({
  assetId: Uuid,
  alt: z.string().trim().min(1, 'alternative text is required for every image').max(500),
});
export type MediaRef = z.infer<typeof MediaRef>;

/**
 * Where a question's images hang: `stem` for the question's own figure, `parts`
 * keyed by the id of the option / prompt / target / item it belongs to.
 */
export const QuestionMedia = z.object({
  stem: MediaRef.optional(),
  parts: z.record(z.string().trim().min(1).max(64), MediaRef).optional(),
});
export type QuestionMedia = z.infer<typeof QuestionMedia>;

/** Spread into every payload schema — any question type may carry pictures. */
const mediaField = { media: QuestionMedia.optional() };

export const ChoicePayload = z.object({
  options: z.array(QuestionOption).min(2).max(26),
  ...mediaField,
});

export const NumericPayload = z.object({
  tolerance: z.object({
    mode: ToleranceMode,
    value: z.number().finite().min(0),
  }),
  unit: z.string().trim().max(32).optional(),
  ...mediaField,
});

/** One prompt, target or orderable item. Same shape as an option, by its role. */
export const MatchEntry = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'entry id may contain letters, digits, _ and - only'),
  text: z.string().trim().min(1).max(2000),
});
export type MatchEntry = z.infer<typeof MatchEntry>;

export const MatchingPayload = z.object({
  prompts: z.array(MatchEntry).min(2).max(20),
  targets: z.array(MatchEntry).min(2).max(20),
  ...mediaField,
});

export const OrderingPayload = z.object({
  items: z.array(MatchEntry).min(2).max(20),
  ...mediaField,
});

/**
 * A manually marked type's payload. All three fields are presentation hints the
 * runner uses; the marking rubric is NOT here — it lives in
 * `question_versions.rubric_jsonb`, which no candidate-facing query can read.
 */
export const EssayPayload = z.object({
  wordLimit: z.number().int().positive().max(10_000).optional(),
  minWords: z.number().int().positive().max(10_000).optional(),
  rows: z.number().int().positive().max(60).optional(),
  ...{ media: QuestionMedia.optional() },
});

export const FileUploadPayload = z.object({
  accept: z
    .array(
      z
        .string()
        .trim()
        .toLowerCase()
        .regex(/^\.[a-z0-9]{1,12}$/, 'use an extension like ".pdf"'),
    )
    .max(12)
    .optional(),
  maxFiles: z.number().int().min(1).max(10).optional(),
  maxBytes: z.number().int().min(1024).max(25 * 1024 * 1024).optional(),
  ...{ media: QuestionMedia.optional() },
});

export const PhotoUploadPayload = z.object({
  maxImages: z.number().int().min(1).max(8).optional(),
  minImages: z.number().int().min(1).max(8).optional(),
  ...{ media: QuestionMedia.optional() },
});

/* ---------------------------------------------------------------------------
 * Pass 15 — fill in the blank
 * ------------------------------------------------------------------------- */

/**
 * How one blank compares what was typed with what it accepts.
 *
 * Every flag is REQUIRED rather than optional with a default, because the
 * kindest behaviour (trim, ignore case, collapse spaces) is not what an absent
 * boolean would give — and a blank that silently became case-sensitive is a
 * whole cohort losing a mark. The authoring form supplies
 * `DEFAULT_NORMALIZATION`; nothing has to guess.
 */
export const BlankNormalization = z.object({
  trim: z.boolean(),
  caseSensitive: z.boolean(),
  collapseSpaces: z.boolean(),
});

export const BlankSpec = z.object({
  id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[A-Za-z0-9_-]+$/, 'blank id may contain letters, digits, _ and - only'),
  label: z.string().trim().max(120).optional(),
  weight: z.number().finite().positive().max(100).default(1),
  normalization: BlankNormalization,
});

/**
 * The candidate-visible half: where the gaps are and how typing is judged.
 * NOT the accepted answers — those are in the key.
 */
export const FillInBlankPayload = z.object({
  blanks: z.array(BlankSpec).min(1).max(20),
  ...mediaField,
});

/**
 * One blank's accepted answers.
 *
 * Goes to `answer_key_jsonb`, the column `authenticated` has no SELECT grant on
 * (Pass 1) — the same protection the `coding` hidden tests rely on. That is why
 * `accepted` appears in an authoring schema and in no candidate-facing one.
 *
 * `.min(1)` is NOT applied to `accepted`, because a blank may legitimately be
 * answered by a pattern alone. The engine is what refuses a blank with neither:
 * a rule about two fields together belongs where both are in view.
 */
export const BlankAnswer = z.object({
  id: z.string().trim().min(1).max(64),
  accepted: z.array(z.string().trim().min(1).max(200)).max(20),
  /**
   * An optional regular-expression alternative.
   *
   * Capped here and SCREENED by the engine (`screenBlankPattern`) for the
   * shapes that backtrack catastrophically — a pattern is run by the worker
   * while it marks a whole cohort, so a bad one is an availability problem
   * rather than a disclosure one. Zod bounds the length; the engine judges the
   * expression.
   */
  pattern: z.string().trim().max(200).optional(),
});

export const FillInBlankKey = z.object({
  blanks: z.array(BlankAnswer).min(1).max(20),
});

/**
 * The empty answer key a manually marked type stores.
 *
 * `strict()` with no keys, so a model answer smuggled into the key is refused
 * rather than silently stored where only `get_answer_key()` could read it.
 * Marking guidance belongs in the rubric.
 */
export const NoAnswerKey = z.object({}).strict();

export const SingleChoiceKey = z.object({ correctOptionId: z.string().trim().min(1) });
export const MultiChoiceKey = z.object({
  correctOptionIds: z.array(z.string().trim().min(1)).min(1).max(26),
});
export const NumericKey = z.object({ expected: z.number().finite() });

export const MatchPair = z.object({
  promptId: z.string().trim().min(1).max(64),
  targetId: z.string().trim().min(1).max(64),
});
export type MatchPair = z.infer<typeof MatchPair>;

export const MatchingKey = z.object({ pairs: z.array(MatchPair).min(2).max(20) });
export const OrderingKey = z.object({
  order: z.array(z.string().trim().min(1).max(64)).min(2).max(20),
});

/**
 * A complete question definition, discriminated by type so that the payload and
 * answer key must match the type. This is what the import builds per row and
 * what the engine then validates semantically.
 */
export const QuestionDefinitionInput = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('mcq_single'),
    stemRich: NonEmptyText,
    payload: ChoicePayload,
    answerKey: SingleChoiceKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  z.object({
    type: z.literal('mcq_multi'),
    stemRich: NonEmptyText,
    payload: ChoicePayload,
    answerKey: MultiChoiceKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  z.object({
    type: z.literal('true_false'),
    stemRich: NonEmptyText,
    payload: ChoicePayload,
    answerKey: SingleChoiceKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  z.object({
    type: z.literal('numeric'),
    stemRich: NonEmptyText,
    payload: NumericPayload,
    answerKey: NumericKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  z.object({
    type: z.literal('matching'),
    stemRich: NonEmptyText,
    payload: MatchingPayload,
    answerKey: MatchingKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  z.object({
    type: z.literal('ordering'),
    stemRich: NonEmptyText,
    payload: OrderingPayload,
    answerKey: OrderingKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  /**
   * Pass 8. `negativeMarks` is pinned to 0 rather than merely defaulted: a
   * marker awards out of the item's total and there is no wrong-answer event for
   * a penalty to attach to, so accepting the setting and ignoring it would be
   * the inert-control mistake Pass 6 named. The engine refuses it too.
   */
  z.object({
    type: z.literal('essay'),
    stemRich: NonEmptyText,
    payload: EssayPayload,
    answerKey: NoAnswerKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: z.literal(0).default(0),
  }),
  z.object({
    type: z.literal('file_upload'),
    stemRich: NonEmptyText,
    payload: FileUploadPayload,
    answerKey: NoAnswerKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: z.literal(0).default(0),
  }),
  z.object({
    type: z.literal('photo_upload'),
    stemRich: NonEmptyText,
    payload: PhotoUploadPayload,
    answerKey: NoAnswerKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: z.literal(0).default(0),
  }),
  /**
   * Pass 12 — a coding item.
   *
   * The ONLY definition in this union whose answer key is neither a correct
   * answer nor empty: it holds the HIDDEN TESTS, which go to
   * `answer_key_jsonb` — the column `authenticated` has no SELECT grant on
   * (Pass 1). That is why the hidden tests appear in an authoring schema and in
   * no candidate-facing one: the protection is a missing grant, not a careful
   * serialiser, and this schema is reached only through an authoring endpoint
   * behind an authoring role.
   *
   * `negativeMarks` is pinned to 0 for the Pass 8 reason: a submission that
   * passes no tests already scores zero, and there is no wrong-answer event for
   * a penalty to attach to. The engine refuses it too.
   */
  /**
   * Pass 15. Auto-marked, so `negativeMarks` is a real setting rather than
   * being pinned to 0: a wrong word in a gap is a wrong-answer event in exactly
   * the way a wrong option is, and `partial_with_penalty` needs it.
   */
  z.object({
    type: z.literal('fill_in_blank'),
    stemRich: NonEmptyText,
    payload: FillInBlankPayload,
    answerKey: FillInBlankKey,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: Marks,
  }),
  z.object({
    type: z.literal('coding'),
    stemRich: NonEmptyText,
    payload: CodingPayloadInput,
    answerKey: CodingKeyInput,
    defaultMarks: Marks.refine((v) => v > 0, 'marks must be greater than 0'),
    negativeMarks: z.literal(0).default(0),
  }),
]);
export type QuestionDefinitionInput = z.infer<typeof QuestionDefinitionInput>;

/** Metadata stored on the question identity rather than the version. */
export const QuestionMetaInput = z.object({
  tags: z.array(z.string().trim().min(1).max(48)).max(20).default([]),
  difficulty: z.number().int().min(1).max(5).nullable().default(null),
  section: z.string().trim().max(120).nullable().default(null),
  externalRef: z.string().trim().max(120).nullable().default(null),
});
export type QuestionMetaInput = z.infer<typeof QuestionMetaInput>;

/**
 * Body of POST /api/v1/banks/:bankId/questions — authoring one question by hand.
 *
 * The third source of questions, after the XLSX sheet and the PDF draft, and
 * deliberately joined to the other two at the point where they stop differing:
 * a `QuestionDefinitionInput` validated by Zod, checked by `lib/engine`, and
 * written by `public.import_questions_batch()`. The cell-mapping pipeline above
 * it exists to turn CELLS into that shape; an authoring form already has the
 * shape, so putting it through a spreadsheet round-trip would mean serialising a
 * matching pairing into a text cell and parsing it straight back.
 */
export const AuthorQuestionInput = z.object({
  definition: QuestionDefinitionInput,
  meta: QuestionMetaInput.optional(),
  /**
   * Pass 8. Stored in `question_versions.rubric_jsonb`, which has no select
   * grant for `authenticated` — so it is written here and read back only by
   * `get_question_rubric()` and the grading path. A rubric on an auto-marked
   * type is refused: there is nobody to read it.
   */
  rubric: Rubric.nullish(),
});
export type AuthorQuestionInput = z.infer<typeof AuthorQuestionInput>;


/** Body of POST /api/v1/banks. */
export const CreateBankInput = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).default(''),
});
export type CreateBankInput = z.infer<typeof CreateBankInput>;

/** Query of GET /api/v1/banks/:bankId/questions. */
export const ListQuestionsInput = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  status: QuestionStatus.optional(),
  /** Text to find in the current version's stem, anywhere in the bank. */
  q: z.string().trim().min(1).max(200).optional(),
});
export type ListQuestionsInput = z.infer<typeof ListQuestionsInput>;

export const BankRow = z.object({
  id: Uuid,
  name: z.string(),
  description: z.string(),
  owner_id: Uuid,
  status: z.enum(['active', 'archived']),
  created_at: z.string(),
});
export type BankRow = z.infer<typeof BankRow>;
