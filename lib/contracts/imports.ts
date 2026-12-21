import { z } from 'zod';
import { Uuid } from './primitives';
import { QuestionType } from './questions';

/**
 * XLSX import contracts (docs/BUILD-SPEC.md §8).
 *
 * The template columns are matched BY HEADER, never by position — the KUbeats
 * sheet-picker lesson. A sheet may carry extra columns, reorder them, or use a
 * different letter case; only the header text matters.
 */

/**
 * Canonical column names, with the aliases a real spreadsheet tends to use.
 * `key` is the internal field; `headers` are accepted header texts, normalised
 * (lowercased, non-alphanumerics collapsed) before comparison.
 */
export const IMPORT_COLUMNS = [
  { key: 'type', headers: ['type', 'questiontype', 'qtype'], required: true },
  { key: 'stem', headers: ['stem', 'question', 'questiontext', 'questionstem'], required: true },
  { key: 'correct', headers: ['correct', 'answer', 'correctanswer', 'key', 'answerkey'], required: true },
  { key: 'marks', headers: ['marks', 'mark', 'score', 'maxmarks', 'positivemarks'], required: false },
  { key: 'negative', headers: ['negative', 'negativemarks', 'penalty'], required: false },
  { key: 'section', headers: ['section', 'sectionname'], required: false },
  { key: 'tags', headers: ['tags', 'tag', 'topics'], required: false },
  { key: 'difficulty', headers: ['difficulty', 'level'], required: false },
  { key: 'tolerance', headers: ['tolerance', 'tol'], required: false },
  {
    key: 'toleranceMode',
    headers: ['tolerancemode', 'tolerancetype', 'tolmode'],
    required: false,
  },
  { key: 'unit', headers: ['unit', 'units'], required: false },
  { key: 'externalRef', headers: ['externalref', 'ref', 'id', 'questionid', 'code'], required: false },
  /**
   * Pass 7 — matching. The option columns carry the TARGETS (they are already
   * the labelled right-hand column, A, B, C…); this one carries the PROMPTS,
   * separated by `|` or a line break. Not by comma: prompt text contains
   * commas, and splitting on one would quietly cut a question in half.
   */
  { key: 'prompts', headers: ['prompts', 'prompt', 'left', 'items', 'stimuli'], required: false },
  /**
   * Pass 7 — a figure for the stem, given as an ALREADY-UPLOADED asset's id or
   * sha256. A spreadsheet cannot carry bytes, and a question paper's figures are
   * uploaded once and reused; if the cell is blank there is no image. The
   * description is NOT a column — it lives on the asset, where it was required
   * at upload and has already been reviewed.
   */
  { key: 'stemImage', headers: ['stemimage', 'image', 'figure', 'imageid', 'imageref'], required: false },
  /**
   * Pass 15 — fill in the blank.
   *
   * The stem carries the `[[1]]`, `[[2]]` … markers and `correct` carries the
   * accepted answers: one GROUP per blank in blank order, groups separated by
   * `|`, alternatives within a group separated by `;`.
   *
   *     stem     The capital of France is [[1]] and its currency is the [[2]].
   *     correct  Paris | euro; EUR
   *
   * `;` inside and `|` between, because an accepted answer routinely contains a
   * comma ("Paris, France") and splitting on one would quietly cut an answer in
   * half — the same reason `prompts` does not split on commas either.
   *
   * The five columns below are per-blank settings, `|`-separated in blank
   * order. Each also accepts a SINGLE value, which applies to every blank — the
   * common case is one rule for the whole sentence, and making an author repeat
   * "no | no | no" to say it is how a template stops being used.
   */
  { key: 'blankLabels', headers: ['blanklabels', 'labels', 'blanklabel'], required: false },
  { key: 'blankWeights', headers: ['blankweights', 'weights', 'blankmarks'], required: false },
  {
    key: 'blankCase',
    headers: ['blankcase', 'casesensitive', 'case', 'matchcase'],
    required: false,
  },
  {
    key: 'blankTrim',
    headers: ['blanktrim', 'trim', 'trimspaces'],
    required: false,
  },
  {
    key: 'blankSpaces',
    headers: ['blankspaces', 'collapsespaces', 'collapsespace', 'ignorespaces'],
    required: false,
  },
  {
    key: 'blankPatterns',
    headers: ['blankpatterns', 'patterns', 'regex', 'blankregex'],
    required: false,
  },
] as const;

export type ImportColumnKey = (typeof IMPORT_COLUMNS)[number]['key'];

/** Option columns are matched as `option<letter>` / `<letter>` / `choice<letter>`. */
export const OPTION_LETTERS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'] as const;
export type OptionLetter = (typeof OPTION_LETTERS)[number];

/**
 * One raw row, after header mapping but before semantic validation. Every field
 * arrives as text because a spreadsheet cell is whatever the author typed.
 */
export const ImportRowInput = z.object({
  type: z.string().trim().min(1, 'type is required'),
  stem: z.string().trim().min(1, 'stem is required').max(10_000),
  /**
   * 2000, not 200: a fill-in-the-blank row carries every blank's accepted
   * answers in this one cell (Pass 15), and a six-gap sentence with two
   * spellings each will not fit in 200 characters.
   */
  correct: z.string().trim().min(1, 'correct answer is required').max(2000),
  marks: z.string().trim().max(32).optional(),
  negative: z.string().trim().max(32).optional(),
  section: z.string().trim().max(120).optional(),
  tags: z.string().trim().max(500).optional(),
  difficulty: z.string().trim().max(16).optional(),
  tolerance: z.string().trim().max(32).optional(),
  toleranceMode: z.string().trim().max(32).optional(),
  unit: z.string().trim().max(32).optional(),
  externalRef: z.string().trim().max(120).optional(),
  prompts: z.string().trim().max(4000).optional(),
  stemImage: z.string().trim().max(120).optional(),
  blankLabels: z.string().trim().max(2000).optional(),
  blankWeights: z.string().trim().max(200).optional(),
  blankCase: z.string().trim().max(200).optional(),
  blankTrim: z.string().trim().max(200).optional(),
  blankSpaces: z.string().trim().max(200).optional(),
  blankPatterns: z.string().trim().max(4000).optional(),
  options: z.record(z.string(), z.string()),
});
export type ImportRowInput = z.infer<typeof ImportRowInput>;

/** A single problem with a row, anchored to the column that caused it. */
export const ImportIssue = z.object({
  column: z.string().nullable(),
  message: z.string(),
});
export type ImportIssue = z.infer<typeof ImportIssue>;

/** What the preview screen renders for one row. */
export const ImportRowPreview = z.object({
  /** 1-based row number as it appears in the spreadsheet, header included. */
  rowNumber: z.number().int().positive(),
  ok: z.boolean(),
  type: QuestionType.nullable(),
  stem: z.string(),
  /** Human-readable summary of the parsed answer, e.g. "B" or "9.8 ±0.1". */
  answerSummary: z.string(),
  marks: z.string(),
  issues: z.array(ImportIssue),
});
export type ImportRowPreview = z.infer<typeof ImportRowPreview>;

export const ImportDryRunResult = z.object({
  bankId: Uuid,
  fileName: z.string(),
  /** sha256 of the uploaded bytes, so commit can prove it is the same file. */
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  sheetName: z.string(),
  detectedHeaders: z.array(z.string()),
  /** Header → internal field, so the preview can show how columns were matched. */
  columnMap: z.record(z.string(), z.string()),
  totalRows: z.number().int().nonnegative(),
  validRows: z.number().int().nonnegative(),
  invalidRows: z.number().int().nonnegative(),
  clean: z.boolean(),
  rows: z.array(ImportRowPreview),
  /** Problems with the file or sheet as a whole, not with one row. */
  fileIssues: z.array(ImportIssue),
});
export type ImportDryRunResult = z.infer<typeof ImportDryRunResult>;

/** Multipart fields of POST /api/v1/imports/dry-run. */
export const ImportDryRunInput = z.object({
  bankId: Uuid,
  sheetName: z.string().trim().max(120).optional(),
});
export type ImportDryRunInput = z.infer<typeof ImportDryRunInput>;

/**
 * Multipart fields of POST /api/v1/imports/commit. The commit re-parses and
 * re-validates the file; `fingerprint` asserts it is the file the preview was
 * generated from, so a confirm cannot be redirected at different bytes.
 */
export const ImportCommitInput = z.object({
  bankId: Uuid,
  sheetName: z.string().trim().max(120).optional(),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});
export type ImportCommitInput = z.infer<typeof ImportCommitInput>;

export const ImportCommitResult = z.object({
  bankId: Uuid,
  fileName: z.string(),
  fingerprint: z.string(),
  questionsCreated: z.number().int().nonnegative(),
  versionsCreated: z.number().int().nonnegative(),
  auditEventId: z.number().int().nullable(),
});
export type ImportCommitResult = z.infer<typeof ImportCommitResult>;

/** Upload limits, enforced before a single cell is parsed. */
export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 2_000;
/**
 * Content types a browser plausibly sends for the two accepted formats.
 *
 * Advisory only — `validateUpload()` decides from the EXTENSION and
 * `readTabular()` from the BYTES, because `file.type` is whatever the browser
 * chose and Windows reports a .csv as `application/vnd.ms-excel` about half the
 * time. Kept because it is what the file input advertises.
 */
export const ACCEPTED_IMPORT_MIME = [
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-excel',
  'text/csv',
  'application/csv',
  'application/octet-stream',
] as const;
