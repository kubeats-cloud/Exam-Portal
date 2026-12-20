import { z } from 'zod';
import { Uuid } from './primitives';
import { QuestionType } from './questions';
import { ImportIssue } from './imports';

/**
 * PDF-assisted import contracts (docs/BUILD-SPEC.md §8, path 2 — Pass 6).
 *
 * The governing rule of this path is **nothing auto-publishes**. A draft is a
 * staging record, not a question; it becomes questions only when a human has
 * read every row and pressed confirm, and only through the same atomic RPC the
 * XLSX path uses.
 *
 * So these schemas describe three things, in order: what may be uploaded, what
 * the parser is allowed to assert, and what a reviewer may send back.
 */

/* ---------------------------------------------------------------------------
 * Upload limits — enforced before a single byte reaches a parser
 * ------------------------------------------------------------------------- */

/**
 * 10 MB. Larger than the XLSX limit because a scanned-and-OCR'd question paper
 * is legitimately bigger than a spreadsheet, and small enough that a worker
 * cannot be asked to hold a hundred of them.
 */
export const MAX_PDF_BYTES = 10 * 1024 * 1024;

/** Pages parsed per document. Beyond this the document is not a question bank. */
export const MAX_PDF_PAGES = 120;

/** Draft questions one upload may produce — the import RPC's own ceiling. */
export const MAX_DRAFT_ROWS = 500;

/**
 * Accepted content types.
 *
 * A browser's `type` for a PDF is reliable in practice, but it is *claimed* by
 * the client, so it is a filter and not a check: the real test is the `%PDF-`
 * magic number, which `sniffPdf()` applies in the service before parsing. A
 * plain-text Q&A document is accepted too, because §8 says "PDF / Q-A document"
 * and the structuring step works on lines either way.
 */
export const ACCEPTED_DOCUMENT_MIME = [
  'application/pdf',
  'application/x-pdf',
  'text/plain',
  'application/octet-stream',
  // Pass 13 — a QTI 2.1 content package. As with the PDF, the claimed type is a
  // filter and never the check: the real test is the PK magic number, applied
  // in the service before anything is unzipped.
  'application/zip',
  'application/x-zip-compressed',
  'text/xml',
  'application/xml',
  '',
] as const;

/**
 * Pass 13 adds 'qti': a QTI 2.1 content package (a zip of XML), or a single
 * assessmentItem XML file.
 *
 * It is a third SOURCE on the same staging table and the same review screen,
 * not a third import path — which is the whole claim of this pass, and is made
 * true by the rows it produces going through `mapCellRows()` exactly as the
 * spreadsheet's and the PDF's do.
 */
export const DocumentSourceKind = z.enum(['pdf', 'text', 'qti']);
export type DocumentSourceKind = z.infer<typeof DocumentSourceKind>;

/* ---------------------------------------------------------------------------
 * The draft lifecycle
 * ------------------------------------------------------------------------- */

/**
 * `queued` → `parsing` → `ready` | `unparseable` | `failed`, and `ready` →
 * `committed`.
 *
 * `unparseable` and `failed` are different on purpose: the first is a statement
 * about the DOCUMENT ("there is nothing here that looks like a question paper"),
 * which the reviewer can act on by entering the questions by hand; the second is
 * a statement about US ("the parser fell over"), which they cannot. Collapsing
 * them would tell a user to retype fifty questions because of a bug.
 */
export const ImportDraftStatus = z.enum([
  'queued',
  'parsing',
  'ready',
  'unparseable',
  'failed',
  'committed',
  'cancelled',
]);
export type ImportDraftStatus = z.infer<typeof ImportDraftStatus>;

/**
 * Why a draft row needs a human's attention.
 *
 * Every row needs a human regardless — nothing auto-publishes — so these do not
 * gate anything by themselves. They sort the reviewer's attention, and the two
 * marked BLOCKING below additionally refuse to let the row be committed until it
 * is fixed, because a question with no answer key or no options is not a
 * question.
 */
export const DraftFlag = z.enum([
  /** BLOCKING. The document never stated the answer. Flagged, never guessed. */
  'needs_answer_key',
  /** BLOCKING. Fewer than two options were found. */
  'needs_options',
  /** Two answer markers disagreed. Neither is trusted. */
  'ambiguous_answer_key',
  /** Options skip a letter (A, B, D) — usually a mis-wrapped line. */
  'option_gap',
  /** The stem is suspiciously short; a line may have been lost. */
  'short_stem',
  /** More options than a typical paper, so a stray line may have become one. */
  'many_options',
  /** The source page carries a figure. §8/Pass 6: flagged for manual attachment. */
  'image_on_page',
  /** The answer named an option letter that is not present. */
  'answer_not_in_options',
  /** More than one correct option was named for a single-answer shape. */
  'multiple_answers',
  /** A line was long enough that the stem and an option may have merged. */
  'possible_merged_lines',
  /* --- Pass 13: QTI. See lib/engine/qti/types.ts, which must stay in step. --- */
  /** The item uses a QTI interaction this platform cannot represent. */
  'qti_unsupported_interaction',
  /** One item body asked several questions; a portal question holds one answer. */
  'qti_multiple_interactions',
  /** The item has nothing for a candidate to answer. */
  'qti_no_interaction',
  /** Tables, emphasis or lists were flattened into plain text. */
  'qti_markup_simplified',
  /** The item referenced a picture or formula, which the package does not carry here. */
  'qti_media_dropped',
  /** Some of the item's own scoring rules could not be carried across. */
  'qti_scoring_simplified',
  /** The stem is longer than a portal stem may be. */
  'qti_stem_long',
]);
export type DraftFlag = z.infer<typeof DraftFlag>;

/** The flags that stop a row being committed, however confident the parser was. */
export const BLOCKING_DRAFT_FLAGS: readonly DraftFlag[] = ['needs_answer_key', 'needs_options'];

export const DRAFT_FLAG_LABELS: Record<DraftFlag, string> = {
  needs_answer_key: 'No answer key found — choose the correct option',
  needs_options: 'Fewer than two options were found',
  ambiguous_answer_key: 'Two different answers were found for this question',
  option_gap: 'An option letter is missing between the others',
  short_stem: 'The question text looks too short',
  many_options: 'More options than usual — check none is a stray line',
  image_on_page: 'This page contains a figure — attach it by hand if the question needs it',
  answer_not_in_options: 'The answer names an option that is not listed',
  multiple_answers: 'More than one answer was found for a single-answer question',
  possible_merged_lines: 'Two lines may have run together — check the text',
  qti_unsupported_interaction:
    'This QTI item is a kind of question this platform cannot represent — rewrite it or exclude it',
  qti_multiple_interactions: 'This QTI item asks more than one question; only the first is mapped',
  qti_no_interaction: 'This QTI item has nothing for a candidate to answer',
  qti_markup_simplified: 'Tables or formatting in the original were flattened to plain text',
  qti_media_dropped: 'The original carries a picture or formula — attach it by hand',
  qti_scoring_simplified: 'Part of the original scoring could not be imported — check the marks',
  qti_stem_long: 'The question text is longer than a question stem may be',
};

/* ---------------------------------------------------------------------------
 * A draft question
 * ------------------------------------------------------------------------- */

const OptionText = z.string().trim().max(2_000);

/**
 * One parsed question, as stored in `import_drafts.rows_jsonb` and as sent back
 * by the reviewer.
 *
 * Deliberately TEXT-shaped rather than a `QuestionDefinitionInput`. The reviewer
 * edits what the document said — a stem, four option texts, a letter — and the
 * conversion into a validated definition happens in exactly one place: the same
 * `mapRow()` pipeline the XLSX import uses. A draft that already carried a
 * parsed `answerKey` would be a second definition of "what a valid question is".
 */
export const DraftQuestionRow = z.object({
  /** 1-based position in the document, stable across edits. The row's identity. */
  ordinal: z.number().int().positive().max(MAX_DRAFT_ROWS),
  /** The number printed on the paper ("Q7"), when one was found. Display only. */
  sourceNumber: z.string().trim().max(16).nullable().default(null),
  /** 1-based page the question started on, for "go and look at the original". */
  sourcePage: z.number().int().positive().nullable().default(null),
  type: QuestionType.default('mcq_single'),
  stem: z.string().trim().max(10_000).default(''),
  /** Option texts in letter order from A. An empty string is an absent option. */
  options: z.array(OptionText).max(8).default([]),
  /** The correct option letter(s), as the `correct` column would spell it. */
  correct: z.string().trim().max(200).default(''),
  /**
   * Pass 7 — matching's left-hand column, separated by `|`. The parser never
   * produces one (structuring a matching grid out of extracted text is guesswork
   * of exactly the kind §8 forbids); the REVIEWER types it when they recognise a
   * "match the following" question, and the option columns become its targets.
   */
  prompts: z.string().trim().max(4000).default(''),
  /**
   * Pass 7 — an already-uploaded image's id or sha256, attached by the reviewer.
   *
   * Never filled in by the parser either: `unpdf` extracts text, so a figure in
   * the document is noted ("this page carries a figure") and never lifted out of
   * it. A reviewer who sees that note uploads the figure and references it here.
   */
  stemImage: z.string().trim().max(120).default(''),
  /**
   * Pass 13 — numeric tolerance, as the template's own columns spell it.
   *
   * The PDF parser never fills these in (a tolerance is not something a
   * document states in a form worth guessing at); a QTI item declares one
   * explicitly in its response processing, and dropping it on the way through
   * would quietly make every imported numeric question exact-match.
   */
  tolerance: z.string().trim().max(32).default(''),
  toleranceMode: z.string().trim().max(32).default(''),
  unit: z.string().trim().max(32).default(''),
  marks: z.string().trim().max(32).default(''),
  negative: z.string().trim().max(32).default(''),
  tags: z.string().trim().max(500).default(''),
  difficulty: z.string().trim().max(16).default(''),
  externalRef: z.string().trim().max(120).default(''),
  /** Set by the parser; a reviewer's edits do not clear them, the server re-derives. */
  flags: z.array(DraftFlag).max(16).default([]),
  /**
   * 0–100, the parser's own view of how cleanly this row came out. Advisory
   * ONLY: it never decides anything, and a 100 still has to be read by a human.
   */
  confidence: z.number().int().min(0).max(100).default(0),
  /** True once a human has looked at this row in the review screen. */
  reviewed: z.boolean().default(false),
  /**
   * Pass 13 — what the importer wants to tell the reviewer about THIS row, in
   * sentences rather than in flags.
   *
   * A flag is a category ("unsupported interaction"); a note is the fact ("this
   * is a hotspot question — the candidate clicks a region of an image"). The
   * flag sorts the reviewer's attention and the note is what they act on, and a
   * category alone would leave them guessing at what the original asked.
   */
  notes: z.array(z.string().trim().max(1_000)).max(12).default([]),
  /**
   * Pass 13 — the reviewer has decided this question is not coming in.
   *
   * An import is all-or-nothing by design (§8), which left no answer at all for
   * "forty-nine of these are fine and the fiftieth is a hotspot question we
   * cannot represent". Excluding is that answer, and it is deliberately an
   * explicit act by a human rather than something the importer does quietly:
   * the row stays on screen, struck through, and the draft records that it was
   * excluded.
   */
  excluded: z.boolean().default(false),
});
export type DraftQuestionRow = z.infer<typeof DraftQuestionRow>;

/** What the parser noticed about the document as a whole. */
export const ImportDraftNotes = z.object({
  pageCount: z.number().int().nonnegative().default(0),
  pagesParsed: z.number().int().nonnegative().default(0),
  /** Pages carrying a figure, so the reviewer knows where to look. */
  pagesWithImages: z.array(z.number().int().positive()).max(MAX_PDF_PAGES).default([]),
  /** Characters of extracted text. Near zero on a scan. */
  textLength: z.number().int().nonnegative().default(0),
  /** True when the document has images and no text — i.e. it is a scan. */
  looksScanned: z.boolean().default(false),
  /** How the answers were found, for the reviewer's confidence in them. */
  answerKeySource: z.enum(['inline', 'key_section', 'mixed', 'none']).default('none'),
  /** Document-level problems, in the same shape the XLSX preview uses. */
  issues: z.array(ImportIssue).default([]),
  /**
   * Pass 13 — what a QTI package turned out to contain.
   *
   * Optional because every draft written before this pass has no such block,
   * and a frozen row must keep meaning what it meant.
   */
  qti: z
    .object({
      itemFiles: z.number().int().nonnegative().default(0),
      mapped: z.number().int().nonnegative().default(0),
      manifestFound: z.boolean().default(false),
      testFound: z.boolean().default(false),
      skipped: z
        .array(z.object({ file: z.string().max(300), reason: z.string().max(500) }))
        .max(50)
        .default([]),
    })
    .optional(),
});
export type ImportDraftNotes = z.infer<typeof ImportDraftNotes>;

/* ---------------------------------------------------------------------------
 * API inputs
 * ------------------------------------------------------------------------- */

/** Multipart fields of POST /api/v1/imports/drafts. */
export const CreateImportDraftInput = z.object({
  bankId: Uuid,
});
export type CreateImportDraftInput = z.infer<typeof CreateImportDraftInput>;

/** Body of PUT /api/v1/imports/drafts/:id — the reviewer's work in progress. */
export const SaveDraftRowsInput = z
  .object({
    rows: z.array(DraftQuestionRow).max(MAX_DRAFT_ROWS),
  })
  .strict();
export type SaveDraftRowsInput = z.infer<typeof SaveDraftRowsInput>;

/**
 * Body of POST /api/v1/imports/drafts/:id/commit.
 *
 * `fingerprint` ties the confirm to the document that was parsed, exactly as the
 * XLSX commit ties it to the previewed bytes. The rows are the reviewer's, not
 * the parser's — the whole point of the review screen — so they are re-validated
 * from scratch and the commit is refused unless every one of them is clean.
 */
export const CommitDraftInput = z
  .object({
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    rows: z.array(DraftQuestionRow).min(1).max(MAX_DRAFT_ROWS),
  })
  .strict();
export type CommitDraftInput = z.infer<typeof CommitDraftInput>;

/* ---------------------------------------------------------------------------
 * Views
 * ------------------------------------------------------------------------- */

export interface ImportDraftSummary {
  id: string;
  bankId: string;
  bankName: string | null;
  sourceFilename: string;
  sourceKind: DocumentSourceKind;
  sourceBytes: number;
  fingerprint: string;
  status: ImportDraftStatus;
  totalRows: number;
  flaggedRows: number;
  error: string | null;
  createdAt: string;
  committedAt: string | null;
  committedQuestions: number | null;
}

export interface ImportDraftView extends ImportDraftSummary {
  rows: DraftQuestionRow[];
  notes: ImportDraftNotes;
  /** Per-row validation from the SAME pipeline the commit will run. */
  rowIssues: Record<number, ImportIssue[]>;
  /** True when every row validates and nothing blocking is outstanding. */
  committable: boolean;
}
