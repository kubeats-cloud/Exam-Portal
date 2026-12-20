import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import {
  CommitDraftInput,
  CreateImportDraftInput,
  DocumentSourceKind,
  DraftQuestionRow,
  ImportDraftNotes,
  MAX_DRAFT_ROWS,
  SaveDraftRowsInput,
  type DraftFlag,
  type ImportCommitResult,
  type ImportDraftSummary,
  type ImportDraftView,
  type ImportIssue,
} from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import {
  fingerprintOf,
  mapCellRows,
  resolveSheetMedia,
  toBatchRow,
} from './index';
import type { MediaLookup } from './row-mapper';
import { blockingFlagsOf } from './pdf-structure';
import { documentKindOf, validateDocumentUpload } from './pdf-text';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Reviewed import, the request side (docs/BUILD-SPEC.md §8 path 2 — Pass 6,
 * extended to QTI 2.1 content packages in Pass 13).
 *
 * Division of labour:
 *
 *   this module   accepts an upload, reads drafts back, validates a reviewer's
 *                 edits, and commits them
 *   the WORKER    parses. Nothing in a request ever opens a PDF or a zip.
 *   lib/engine    decides whether a question is valid, through the same three
 *                 validation layers the XLSX path uses
 *   Postgres      enforces who may do any of it, and makes the commit atomic
 *
 * ## The one claim this module exists to make true
 *
 * **A PDF import, a QTI import and an XLSX import are the same import.** Not
 * similar: the same. A reviewed draft row is turned into template CELLS and
 * pushed through `mapCellRows()` — the identical header mapping, the identical
 * `mapRow()`, the identical Zod and engine validation — and the result is handed
 * to the identical `import_questions_batch()` RPC. All each source adds before
 * that point is a different way of filling the cells in.
 */

/* ---------------------------------------------------------------------------
 * Upload
 * ------------------------------------------------------------------------- */

export interface DocumentFile {
  name: string;
  bytes: Uint8Array;
  type?: string | undefined;
}

/**
 * Stores an uploaded document and queues it for parsing.
 *
 * Writes nothing but the staging row: no question exists until a human has read
 * every draft and confirmed. Validation here is of the UPLOAD — size, shape,
 * magic number — because that is all a request is allowed to know about the file
 * before the worker opens it.
 */
export async function createImportDraft(
  supabase: Client,
  params: { input: unknown; file: DocumentFile },
): Promise<{ draftId: string; status: string } | Fail> {
  const parsed = CreateImportDraftInput.safeParse(params.input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const uploadIssues = validateDocumentUpload(params.file);
  if (uploadIssues.length > 0) {
    return { error: 'The upload was rejected', status: 400, details: uploadIssues };
  }

  const fingerprint = fingerprintOf(params.file.bytes);
  const kind = documentKindOf(params.file);

  const { data, error } = await supabase.rpc('create_import_draft', {
    p_bank_id: parsed.data.bankId,
    p_filename: params.file.name,
    p_kind: kind,
    p_fingerprint: fingerprint,
    p_data_base64: Buffer.from(params.file.bytes).toString('base64'),
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { draftId?: string; status?: string };
  if (!row.draftId) return { error: 'The upload could not be stored', status: 500 };

  return { draftId: row.draftId, status: row.status ?? 'queued' };
}

/* ---------------------------------------------------------------------------
 * Reading drafts
 * ------------------------------------------------------------------------- */

interface DraftRowShape {
  id: string;
  bank_id: string;
  source_filename: string;
  source_kind: string;
  source_bytes: number;
  fingerprint: string;
  status: string;
  rows_jsonb: unknown;
  notes_jsonb: unknown;
  total_rows: number;
  flagged_rows: number;
  error: string | null;
  created_at: string;
  committed_at: string | null;
  committed_questions: number | null;
}

/**
 * Written out as ONE literal at each call site below rather than shared through
 * this constant, which supabase-js cannot see through: its row types are
 * inferred from the literal passed to `select()`, and a concatenated constant
 * collapses them to `GenericStringError`. Kept here as the canonical list so the
 * two call sites can be compared at a glance.
 *
 *   id, bank_id, source_filename, source_kind, source_bytes, fingerprint,
 *   status, rows_jsonb, notes_jsonb, total_rows, flagged_rows, error,
 *   created_at, committed_at, committed_questions
 */

/** The uploader's own drafts, newest first. RLS is what limits the list. */
export async function listImportDrafts(
  supabase: Client,
  options?: { bankId?: string | undefined; limit?: number },
): Promise<{ drafts: ImportDraftSummary[] } | Fail> {
  let builder = supabase
    .from('import_drafts')
    .select(
      'id, bank_id, source_filename, source_kind, source_bytes, fingerprint, status, rows_jsonb, notes_jsonb, total_rows, flagged_rows, error, created_at, committed_at, committed_questions',
    )
    .order('created_at', { ascending: false })
    .limit(Math.max(1, Math.min(options?.limit ?? 25, 100)));

  if (options?.bankId) builder = builder.eq('bank_id', options.bankId);

  const { data, error } = await builder;
  if (error) return { error: error.message, status: 400 };

  return { drafts: (data ?? []).map((row) => toSummary(row as DraftRowShape, null)) };
}

/**
 * One draft, with every row validated through the pipeline the COMMIT will run.
 *
 * The review screen therefore shows exactly the errors the confirm would hit;
 * it cannot offer a button that then fails, and it cannot hide a problem the
 * commit would catch. That is the same guarantee the XLSX dry-run makes, and it
 * is made the same way: by running the same code.
 */
export async function loadImportDraft(
  supabase: Client,
  draftId: string,
): Promise<{ draft: ImportDraftView } | Fail> {
  const { data, error } = await supabase
    .from('import_drafts')
    .select(
      'id, bank_id, source_filename, source_kind, source_bytes, fingerprint, status, rows_jsonb, notes_jsonb, total_rows, flagged_rows, error, created_at, committed_at, committed_questions',
    )
    .eq('id', draftId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  // RLS hides another examiner's draft, so "not found" is also "not yours".
  if (!data) return { error: 'Import draft not found', status: 404 };

  const row = data as DraftRowShape;

  const { data: bank } = await supabase
    .from('question_banks')
    .select('name')
    .eq('id', row.bank_id)
    .maybeSingle();

  const rows = parseRows(row.rows_jsonb);
  const notes = parseNotes(row.notes_jsonb);
  const validated = validateDraftRows(
    rows,
    await resolveSheetMedia(supabase, rows.map((r) => r.stemImage)),
  );

  return {
    draft: {
      ...toSummary(row, bank?.name ?? null),
      rows,
      notes,
      rowIssues: validated.issuesByOrdinal,
      committable:
        row.status === 'ready' &&
        rows.some((draft) => !draft.excluded) &&
        validated.allClean,
    },
  };
}

function toSummary(row: DraftRowShape, bankName: string | null): ImportDraftSummary {
  return {
    id: row.id,
    bankId: row.bank_id,
    bankName,
    sourceFilename: row.source_filename,
    // Parsed, never cast: the column is CHECK-constrained, but a row written
    // before a kind existed — or after a rollback narrowed the constraint —
    // should read as the PDF default rather than take the screen down.
    sourceKind: DocumentSourceKind.safeParse(row.source_kind).data ?? 'pdf',
    sourceBytes: row.source_bytes,
    fingerprint: row.fingerprint,
    status: row.status as ImportDraftSummary['status'],
    totalRows: row.total_rows,
    flaggedRows: row.flagged_rows,
    error: row.error,
    createdAt: row.created_at,
    committedAt: row.committed_at,
    committedQuestions: row.committed_questions,
  };
}

/** Rows that fail to parse are DROPPED rather than rendered half-formed. */
function parseRows(raw: unknown): DraftQuestionRow[] {
  if (!Array.isArray(raw)) return [];
  const rows: DraftQuestionRow[] = [];
  for (const entry of raw.slice(0, MAX_DRAFT_ROWS)) {
    const parsed = DraftQuestionRow.safeParse(entry);
    if (parsed.success) rows.push(parsed.data);
  }
  return rows;
}

function parseNotes(raw: unknown): ImportDraftNotes {
  const parsed = ImportDraftNotes.safeParse(raw ?? {});
  return parsed.success ? parsed.data : ImportDraftNotes.parse({});
}

/* ---------------------------------------------------------------------------
 * The shared pipeline — where a draft becomes an import
 * ------------------------------------------------------------------------- */

/**
 * Turns one reviewed draft question into a row of the XLSX template.
 *
 * This is the join between the two import paths, and it is deliberately dumb:
 * it places text in the columns the template defines and does no interpretation
 * at all. Everything that decides whether the result is a valid question happens
 * afterwards, in the code the spreadsheet import has used since Pass 1.
 */
/**
 * The header row the draft path feeds into the shared pipeline.
 *
 * The XLSX template's own columns, plus option letters E–H. The spreadsheet
 * template stays at four because that is what an author types into; a QTI item
 * routinely has five or six choices, and the header mapper has accepted A–H
 * since Pass 1 — so the draft path simply uses the columns that already exist
 * rather than inventing a parallel format.
 */
export const DRAFT_CELL_HEADERS = [
  'type',
  'stem',
  'optionA',
  'optionB',
  'optionC',
  'optionD',
  'optionE',
  'optionF',
  'optionG',
  'optionH',
  'correct',
  'marks',
  'negative',
  'tolerance',
  'toleranceMode',
  'unit',
  'prompts',
  'stemImage',
  'section',
  'tags',
  'difficulty',
  'externalRef',
] as const;

/**
 * Turns one reviewed draft question into a row of the import template.
 *
 * This is the join between the import paths, and it is deliberately dumb: it
 * places text in the columns the template defines and does no interpretation at
 * all. Everything that decides whether the result is a valid question happens
 * afterwards, in the code the spreadsheet import has used since Pass 1.
 */
export function draftRowToCells(row: DraftQuestionRow): (string | number)[] {
  const options = row.options.slice(0, 8);
  const cell = (index: number) => options[index] ?? '';

  // Order matches DRAFT_CELL_HEADERS exactly. Downstream every cell is matched
  // by HEADER rather than by position — but writing them in the same order
  // keeps a human reading both able to line them up.
  return [
    row.type,
    row.stem,
    cell(0),
    cell(1),
    cell(2),
    cell(3),
    cell(4),
    cell(5),
    cell(6),
    cell(7),
    row.correct,
    row.marks,
    row.negative,
    row.tolerance,
    row.toleranceMode,
    row.unit,
    row.prompts,
    row.stemImage,
    '', // section — not a per-question property of any source we read
    row.tags,
    row.difficulty,
    row.externalRef,
  ];
}

export interface ValidatedDraftRows {
  issuesByOrdinal: Record<number, ImportIssue[]>;
  allClean: boolean;
  /** In `import_questions_batch`'s shape, when every row is clean. */
  batchRows: ReturnType<typeof toBatchRow>[];
}

/**
 * Validates reviewed rows through the SAME pipeline as an XLSX import.
 *
 * `mapCellRows` is literally the function `parseWorkbook` calls: the same header
 * mapping, the same `mapRow`, the same Zod shapes, the same `lib/engine`
 * semantic checks, the same duplicate-externalRef sweep. A row that an XLSX file
 * would import produces byte-identical arguments here.
 *
 * On top of that, the BLOCKING draft flags are re-applied. A row the parser
 * marked `needs_answer_key` whose `correct` the reviewer never filled in would
 * fail `mapRow` anyway — but saying "no answer key was found; choose the correct
 * option" is a better sentence than "correct is required", and the flag is where
 * that sentence lives.
 */
export function validateDraftRows(
  rows: readonly DraftQuestionRow[],
  media?: MediaLookup,
): ValidatedDraftRows {
  const issuesByOrdinal: Record<number, ImportIssue[]> = {};

  if (rows.length === 0) {
    return { issuesByOrdinal, allClean: false, batchRows: [] };
  }

  /**
   * A row the reviewer excluded is not validated and not imported.
   *
   * It is still SHOWN — struck through, with its reason — because the record of
   * what a package contained should not change depending on what was taken from
   * it. What it must not do is block the other forty-nine questions, which is
   * what an all-or-nothing commit would otherwise make it do.
   */
  const ordered = [...rows]
    .filter((row) => !row.excluded)
    .sort((a, b) => a.ordinal - b.ordinal);

  if (ordered.length === 0) {
    return {
      issuesByOrdinal: {},
      allClean: false,
      batchRows: [],
    };
  }

  const cells = ordered.map(draftRowToCells);

  const mappedRows = mapCellRows([...DRAFT_CELL_HEADERS], cells, {
    // "Row 3" means "the third question", not "the third line of a spreadsheet".
    firstRowNumber: 1,
    emptyMessage: 'this import has no questions',
    media,
  });

  // mapCellRows skips wholly empty rows, so a mapped row's index is not its
  // ordinal. Pair them back up by the row number it was given.
  const byRowNumber = new Map(mappedRows.mapped.map((row) => [row.rowNumber, row]));

  let allClean = mappedRows.fileIssues.length === 0;
  const batchRows: ReturnType<typeof toBatchRow>[] = [];

  ordered.forEach((draft, index) => {
    const issues: ImportIssue[] = [];
    const mapped = byRowNumber.get(index + 1);

    for (const flag of blockingFlagsOf(draft)) {
      // The flag is only still true if the reviewer has not resolved it.
      if (flag === 'needs_answer_key' && draft.correct.trim() !== '') continue;
      if (flag === 'needs_options' && draft.options.filter((o) => o.trim() !== '').length >= 2) {
        continue;
      }
      issues.push({ column: flagColumn(flag), message: blockingMessage(flag) });
    }

    if (!mapped) {
      issues.push({ column: null, message: 'this question is empty' });
    } else {
      issues.push(...mapped.issues);
      if (mapped.definition === null && mapped.issues.length === 0) {
        issues.push({ column: null, message: 'this question could not be validated' });
      }
    }

    if (issues.length > 0) {
      issuesByOrdinal[draft.ordinal] = issues;
      allClean = false;
    } else if (mapped?.definition) {
      batchRows.push(toBatchRow(mapped));
    }
  });

  return { issuesByOrdinal, allClean, batchRows: allClean ? batchRows : [] };
}

function flagColumn(flag: DraftFlag): string | null {
  if (flag === 'needs_answer_key') return 'correct';
  if (flag === 'needs_options') return 'optionA';
  return null;
}

function blockingMessage(flag: DraftFlag): string {
  if (flag === 'needs_answer_key') {
    return 'no answer key was found in the document — choose the correct option';
  }
  return 'at least two options are required; add them from the original document';
}

/* ---------------------------------------------------------------------------
 * Saving and committing
 * ------------------------------------------------------------------------- */

/** Persists the reviewer's work in progress. Reviewing fifty questions takes time. */
export async function saveImportDraftRows(
  supabase: Client,
  draftId: string,
  input: unknown,
): Promise<{ saved: number } | Fail> {
  const parsed = SaveDraftRowsInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const { data, error } = await supabase.rpc('save_import_draft_rows', {
    p_draft_id: draftId,
    p_rows: parsed.data.rows as never,
  });

  if (error) return mapRpcError(error);

  const row = (data ?? {}) as { totalRows?: number };
  return { saved: row.totalRows ?? parsed.data.rows.length };
}

/**
 * COMMIT — the reviewed questions become real.
 *
 * Re-validates from scratch. The rows that arrive are the reviewer's, not the
 * parser's, and a review screen is a place where a human changes things; trusting
 * what the browser sends because the server produced an earlier version of it
 * would make every validation above decorative.
 *
 * Refuses unless EVERY row is clean, exactly as the XLSX commit does. Nothing is
 * imported on error — not the good rows, not a prefix of them.
 */
export async function commitImportDraft(
  supabase: Client,
  draftId: string,
  input: unknown,
): Promise<{ result: ImportCommitResult & { draftId: string } } | Fail> {
  const parsed = CommitDraftInput.safeParse(input);
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }

  const loaded = await loadImportDraft(supabase, draftId);
  if ('error' in loaded) return loaded;
  const draft = loaded.draft;

  if (draft.status !== 'ready') {
    return {
      error:
        draft.status === 'committed'
          ? 'This import has already been committed'
          : `This import is "${draft.status}" and cannot be committed`,
      status: 409,
    };
  }

  if (draft.fingerprint !== parsed.data.fingerprint) {
    return {
      error:
        'This draft does not match the document that was reviewed. Reload the review screen and try again.',
      status: 409,
    };
  }

  const incoming = parsed.data.rows.filter((row) => !row.excluded);

  if (incoming.length === 0) {
    return {
      error: 'Every question in this import is excluded, so there is nothing to import',
      status: 400,
    };
  }

  const validated = validateDraftRows(
    parsed.data.rows,
    await resolveSheetMedia(supabase, incoming.map((r) => r.stemImage)),
  );
  if (!validated.allClean) {
    const broken = Object.keys(validated.issuesByOrdinal).length;
    return {
      error: `${broken} of ${incoming.length} questions still need attention; nothing was imported`,
      status: 400,
      details: validated.issuesByOrdinal,
    };
  }

  // ONE transaction, and the SAME RPC an XLSX import uses.
  // commit_import_draft() is SECURITY INVOKER precisely so that
  // import_questions_batch() inside it still runs as this examiner, with RLS and
  // the 0002 policies applying to every insert — a DEFINER wrapper would run as
  // the table owner and silently bypass them.
  const { data, error } = await supabase.rpc('commit_import_draft', {
    p_draft_id: draftId,
    p_rows: validated.batchRows as never,
  });

  if (error) {
    return {
      error: `The import failed and nothing was written: ${error.message}`,
      status: error.code === 'P0002' ? 404 : error.code === '42501' ? 409 : 400,
    };
  }

  const summary = (data ?? {}) as {
    questionsCreated?: number;
    versionsCreated?: number;
    auditEventId?: number;
  };

  return {
    result: {
      draftId,
      bankId: draft.bankId,
      fileName: draft.sourceFilename,
      fingerprint: draft.fingerprint,
      questionsCreated: summary.questionsCreated ?? 0,
      versionsCreated: summary.versionsCreated ?? 0,
      auditEventId: summary.auditEventId ?? null,
    },
  };
}

export async function cancelImportDraft(
  supabase: Client,
  draftId: string,
): Promise<{ draftId: string; status: string } | Fail> {
  const { data, error } = await supabase.rpc('cancel_import_draft', { p_draft_id: draftId });
  if (error) return mapRpcError(error);
  const row = (data ?? {}) as { status?: string };
  return { draftId, status: row.status ?? 'cancelled' };
}

function mapRpcError(error: { message: string; code?: string }): Fail {
  if (error.code === 'P0002') return { error: error.message, status: 404 };
  if (error.code === '42501') return { error: error.message, status: 403 };
  if (error.code === '22023') return { error: error.message, status: 400 };
  if (error.code === '40001') return { error: error.message, status: 409 };
  return { error: error.message, status: 400 };
}
