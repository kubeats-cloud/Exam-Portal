import 'server-only';

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  IMPORT_COLUMNS,
  MAX_IMPORT_BYTES,
  OPTION_LETTERS,
  type ImportCommitResult,
  type ImportDryRunResult,
  type ImportIssue,
  type ImportRowPreview,
} from '@/lib/contracts';
import type { Database } from '@/lib/db/types';
import { recordAuditEvent } from '../audit';
import { resolveMediaReference } from '../media';
import { buildColumnMap, cellText } from './header-map';
import { mapRow, type MappedRow, type MediaLookup } from './row-mapper';
import { buildTemplateCsv } from './csv-reader';
import { readTabular } from './tabular';
import { buildTemplateWorkbook } from './xlsx-reader';

type Client = SupabaseClient<Database>;

/**
 * Structured spreadsheet import (docs/BUILD-SPEC.md §8).
 *
 *   dryRunImport()  parses, validates every row, writes NOTHING, returns a
 *                   per-row preview with errors.
 *   commitImport()  re-parses the same bytes, re-validates, and writes only when
 *                   every single row is clean. Nothing imports on error.
 *
 * Both run the identical parse → map → validate pipeline, so a clean preview
 * cannot disagree with what the commit then accepts.
 *
 * ## Two input formats, one schema
 *
 * `.xlsx` and `.csv`, with the SAME template columns, the same header matching,
 * the same three validation layers and the same commit transaction. The only
 * thing that differs is which reader turns bytes into a grid — `./tabular.ts`,
 * which is the whole of the difference. Everything below this line is format-
 * blind, which is what makes "a .csv and the equivalent .xlsx import
 * identically" a claim a test can check by comparing the rows that reach the
 * RPC.
 *
 * `.xlsm` and `.xls` are deliberately NOT accepted — see `validateUpload()`.
 *
 * All writes go through the caller's own client, so RLS decides what may be
 * written — no service-role client appears anywhere in this file.
 */

export const TEMPLATE_HEADERS = [
  'type',
  'stem',
  'optionA',
  'optionB',
  'optionC',
  'optionD',
  'correct',
  'marks',
  'negative',
  'tolerance',
  'toleranceMode',
  'unit',
  // Pass 7: matching's left-hand column, and a figure for the stem given as an
  // already-uploaded image's id or sha256.
  'prompts',
  'stemImage',
  'section',
  'tags',
  'difficulty',
  'externalRef',
] as const;

const TEMPLATE_EXAMPLES: readonly (readonly (string | number)[])[] = [
  // Column order matches TEMPLATE_HEADERS. Downstream, every cell is matched by
  // HEADER rather than position — but a human reading the sheet reads it in
  // order, so the examples are written in order.
  [
    'mcq_single',
    'What is the capital of India?',
    'Delhi',
    'Mumbai',
    'Kolkata',
    'Chennai',
    'A',
    4,
    1,
    '',
    '',
    '',
    '',
    '',
    'General Knowledge',
    'geography,capitals',
    2,
    'GK-001',
  ],
  [
    'mcq_multi',
    'Which of these are noble gases?',
    'Hydrogen',
    'Helium',
    'Lithium',
    'Neon',
    'B,D',
    4,
    2,
    '',
    '',
    '',
    '',
    '',
    'Chemistry',
    'periodic-table',
    3,
    'CH-001',
  ],
  [
    'true_false',
    'Water boils at 100 °C at sea level.',
    '',
    '',
    '',
    '',
    'TRUE',
    1,
    0,
    '',
    '',
    '',
    '',
    '',
    'Physics',
    'thermodynamics',
    1,
    'PH-001',
  ],
  [
    'numeric',
    'What is the acceleration due to gravity in m/s²?',
    '',
    '',
    '',
    '',
    9.8,
    4,
    1,
    0.1,
    'absolute',
    'm/s²',
    '',
    '',
    'Physics',
    'mechanics',
    2,
    'PH-002',
  ],
  /**
   * matching. The option columns are the TARGETS; `prompts` is the left-hand
   * column, separated by `|`; `correct` gives one target letter per prompt, in
   * prompt order — so this row reads "India → New Delhi, Japan → Tokyo,
   * Kenya → Nairobi", with Lima as an unused distractor.
   */
  [
    'matching',
    'Match each country to its capital city.',
    'New Delhi',
    'Tokyo',
    'Nairobi',
    'Lima',
    'A,B,C',
    3,
    0,
    '',
    '',
    '',
    'India|Japan|Kenya',
    '',
    'General Knowledge',
    'geography,capitals',
    2,
    'GK-002',
  ],
  /**
   * ordering. The option columns are the ITEMS and `correct` is those letters in
   * the correct sequence; every item must appear exactly once.
   */
  [
    'ordering',
    'Put the stages of mitosis into the correct order.',
    'Anaphase',
    'Metaphase',
    'Telophase',
    'Prophase',
    'D,B,A,C',
    4,
    0,
    '',
    '',
    '',
    '',
    '',
    'Biology',
    'cell-division',
    3,
    'BI-001',
  ],
];
/**
 * The template, in whichever format the author wants to fill in.
 *
 * Both are generated from the SAME `TEMPLATE_HEADERS` and `TEMPLATE_EXAMPLES`,
 * so "identical column meaning" is true by construction rather than by
 * maintenance — there is no second list to forget to update when a pass adds a
 * column. Generated rather than checked in as a binary, for the same reason the
 * workbook always was: the template and the parser cannot drift apart.
 */
export function importTemplateBytes(): Uint8Array {
  return buildTemplateWorkbook(TEMPLATE_HEADERS, TEMPLATE_EXAMPLES);
}

export function importTemplateCsvBytes(): Uint8Array {
  return buildTemplateCsv(TEMPLATE_HEADERS, TEMPLATE_EXAMPLES);
}

/** Documents the accepted headers, for the UI and the template sheet. */
export function importColumnHelp(): Array<{ column: string; accepts: string; required: boolean }> {
  return [
    ...IMPORT_COLUMNS.map((column) => ({
      column: column.key,
      accepts: column.headers.join(', '),
      required: column.required,
    })),
    ...OPTION_LETTERS.map((letter) => ({
      column: `option${letter}`,
      accepts: `option${letter}, choice${letter}, ${letter}`,
      required: false,
    })),
  ];
}

export function fingerprintOf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface ParseOutcome {
  fingerprint: string;
  sheetName: string;
  detectedHeaders: string[];
  columnMap: Record<string, string>;
  mapped: MappedRow[];
  fileIssues: ImportIssue[];
}

/**
 * The shared pipeline. Pure apart from hashing — no database access.
 *
 * `media` is the one thing it cannot work out for itself: resolving an image
 * reference to an asset needs a query, and a query in here would end the "the
 * preview and the commit run ONE code path" guarantee. The caller resolves
 * every distinct reference once (`resolveSheetMedia`) and passes the answers in,
 * so both paths see the same resolutions from the same bytes.
 *
 * `fileName` is read ONLY to choose a reader (`./tabular.ts`); nothing below
 * that call knows or cares which format the cells came from.
 */
function parseUpload(
  bytes: Uint8Array,
  fileName: string,
  requestedSheet?: string,
  media?: MediaLookup,
): ParseOutcome {
  const fingerprint = fingerprintOf(bytes);

  const sheet = readTabular(bytes, fileName, requestedSheet);
  if (!sheet.ok) {
    return {
      fingerprint,
      sheetName: requestedSheet ?? '',
      detectedHeaders: [],
      columnMap: {},
      mapped: [],
      fileIssues: sheet.issues,
    };
  }

  const [headerRow = [], ...dataRows] = sheet.data.rows;
  const headers = headerRow.map((cell) => String(cell ?? '').trim());
  const cells = mapCellRows(headers, dataRows, { firstRowNumber: 2, media });

  return {
    fingerprint,
    sheetName: sheet.data.sheetName,
    detectedHeaders: headers,
    columnMap: cells.columnMap,
    mapped: cells.mapped,
    fileIssues: cells.fileIssues,
  };
}

/** The sheet's `stemImage` column, read without mapping the rest of the row. */
function stemImageCells(bytes: Uint8Array, fileName: string, requestedSheet?: string): string[] {
  const sheet = readTabular(bytes, fileName, requestedSheet);
  if (!sheet.ok) return [];

  const [headerRow = [], ...dataRows] = sheet.data.rows;
  const headers = headerRow.map((cell) => String(cell ?? '').trim());
  const columnMap = buildColumnMap(headers);
  const index = columnMap.fields.stemImage;
  if (index === undefined) return [];

  return dataRows.map((row) => cellText([...row], index)).filter((text) => text !== '');
}

/**
 * Resolves every distinct image reference a set of cells names (Pass 7).
 *
 * One query per distinct reference, not per row: a question paper's figures are
 * reused, and a 500-row sheet citing four diagrams should cost four lookups.
 * A reference that resolves to nothing becomes an ERROR entry rather than being
 * dropped, so the row that cites it fails with a sentence that names it.
 */
export async function resolveSheetMedia(
  supabase: Client,
  references: readonly string[],
): Promise<MediaLookup> {
  const lookup = new Map<string, { assetId: string; alt: string } | { error: string }>();

  for (const reference of new Set(references.map((r) => r.trim()).filter((r) => r !== ''))) {
    const key = reference.toLowerCase();
    if (lookup.has(key)) continue;

    const resolved = await resolveMediaReference(supabase, reference);
    lookup.set(key, 'error' in resolved ? { error: resolved.error } : (resolved.ref ?? { error: 'no image' }));
  }

  return lookup;
}

export interface MappedCellRows {
  columnMap: Record<string, string>;
  mapped: MappedRow[];
  fileIssues: ImportIssue[];
}

/**
 * Header mapping, row mapping and cross-row checks — for ANY source of cells.
 *
 * This is the single pipeline both import paths run. The XLSX path feeds it the
 * sheet's own header row and data rows; the PDF path (Pass 6) feeds it the
 * canonical template headers and cells built from the questions a reviewer
 * confirmed. Everything after this point — the three validation layers, the
 * duplicate-reference check, the shape handed to `import_questions_batch` — is
 * therefore not merely equivalent between the two paths but literally the same
 * code, which is the only way the claim stays true as both paths change.
 *
 * `firstRowNumber` is the number the FIRST data row is reported as: 2 for a
 * spreadsheet, because row 1 is the header a human is looking at, and 1 for a
 * PDF, where "row 3" means "the third question".
 */
export function mapCellRows(
  headers: readonly string[],
  dataRows: readonly (readonly unknown[])[],
  options?: { firstRowNumber?: number; emptyMessage?: string; media?: MediaLookup | undefined },
): MappedCellRows {
  const columnMap = buildColumnMap([...headers]);

  if (columnMap.issues.length > 0) {
    return { columnMap: columnMap.display, mapped: [], fileIssues: columnMap.issues };
  }

  const firstRowNumber = options?.firstRowNumber ?? 2;
  const mapped: MappedRow[] = [];

  dataRows.forEach((row, index) => {
    const isEmpty = row.every(
      (cell) => cell === null || cell === undefined || String(cell).trim() === '',
    );
    if (isEmpty) return; // spacer rows are skipped, not reported as errors

    mapped.push(mapRow(index + firstRowNumber, [...row], columnMap, options?.media));
  });

  const fileIssues: ImportIssue[] = [];
  if (mapped.length === 0) {
    fileIssues.push({
      column: null,
      message: options?.emptyMessage ?? 'the sheet has headers but no data rows',
    });
  }

  // A duplicated externalRef inside one file would make the import ambiguous.
  // Checked across EVERY row, valid or not, so a duplicate is never masked by
  // an unrelated error on the same row.
  const refs = new Map<string, number>();
  for (const row of mapped) {
    const ref = row.externalRef;
    if (!ref) continue;
    const first = refs.get(ref);
    if (first !== undefined) {
      row.issues.push({
        column: 'externalRef',
        message: `externalRef "${ref}" is already used by row ${first}`,
      });
    } else {
      refs.set(ref, row.rowNumber);
    }
  }

  return { columnMap: columnMap.display, mapped, fileIssues };
}

export function toPreview(row: MappedRow): ImportRowPreview {
  const definition = row.definition;
  return {
    rowNumber: row.rowNumber,
    ok: row.issues.length === 0 && definition !== null,
    type: definition?.type ?? null,
    stem: (definition?.stemRich ?? '').slice(0, 300),
    answerSummary: row.answerSummary,
    marks: definition ? `+${definition.defaultMarks} / −${definition.negativeMarks}` : '',
    issues: row.issues,
  };
}

export interface ImportFile {
  name: string;
  bytes: Uint8Array;
}

/** Guards applied before a single cell is parsed. */
export function validateUpload(file: ImportFile): ImportIssue[] {
  const issues: ImportIssue[] = [];
  if (file.bytes.byteLength === 0) {
    issues.push({ column: null, message: 'the uploaded file is empty' });
  }
  if (file.bytes.byteLength > MAX_IMPORT_BYTES) {
    issues.push({
      column: null,
      message: `file is ${(file.bytes.byteLength / 1024 / 1024).toFixed(1)} MB; the limit is ${
        MAX_IMPORT_BYTES / 1024 / 1024
      } MB`,
    });
  }
  /*
    ## Which extensions are accepted, and why two were dropped

    `.xlsx` and `.csv` — the two the prototype's own card has always advertised
    and its file input has always accepted.

    `.xlsm` and `.xls` were accepted by this regex from Pass 1 and are not any
    more. That is a deliberate NARROWING, and the reasons are the same reasons
    `./workbook-guard.ts` exists:

      * `.xlsm` IS a macro-bearing workbook — `xl/vbaProject.bin` inside the
        archive. The importer never runs a macro, but accepting the file means
        accepting a payload we then pass to a parsing library, and the author
        always has the lossless option of saving the same sheet as .xlsx.
      * `.xls` is BIFF, not a zip, so NONE of the container limits apply to it:
        the entry count, the expansion ratio and the inflate ceiling are all
        about an archive, and a macro inside a compound document cannot be found
        by looking for an entry path. It has been superseded for seventeen
        years and every program that writes one can write .xlsx.

    The refusal names the format and says what to do, because an author with a
    .xls is one Save As away from a file that works.
  */
  if (/\.(xlsm|xlsb)$/i.test(file.name)) {
    issues.push({
      column: null,
      message: `"${file.name}" is a macro-enabled workbook. Macros are never run by this importer, but the format is not accepted — open it and save the sheet as .xlsx or CSV UTF-8`,
    });
  } else if (/\.xls$/i.test(file.name)) {
    issues.push({
      column: null,
      message: `"${file.name}" is a legacy Excel file (.xls). Open it and save the sheet as .xlsx or CSV UTF-8`,
    });
  } else if (!/\.(xlsx|csv)$/i.test(file.name)) {
    issues.push({
      column: null,
      message: `"${file.name}" is not an .xlsx or .csv file`,
    });
  }
  return issues;
}

/**
 * Dry run — parses and validates, writes nothing.
 *
 * The audit entry records that a preview happened; it is not a write to the bank.
 */
export async function dryRunImport(
  supabase: Client,
  params: { bankId: string; file: ImportFile; sheetName?: string | undefined },
): Promise<{ result: ImportDryRunResult } | { error: string; status: number }> {
  const bank = await assertBankAccess(supabase, params.bankId);
  if ('error' in bank) return bank;

  const uploadIssues = validateUpload(params.file);
  if (uploadIssues.length > 0) {
    return {
      result: emptyResult(params.bankId, params.file, params.sheetName, uploadIssues),
    };
  }

  const media = await resolveSheetMedia(
    supabase,
    stemImageCells(params.file.bytes, params.file.name, params.sheetName),
  );
  const parsed = parseUpload(params.file.bytes, params.file.name, params.sheetName, media);
  const rows = parsed.mapped.map(toPreview);
  const validRows = rows.filter((row) => row.ok).length;

  const result: ImportDryRunResult = {
    bankId: params.bankId,
    fileName: params.file.name,
    fingerprint: parsed.fingerprint,
    sheetName: parsed.sheetName,
    detectedHeaders: parsed.detectedHeaders,
    columnMap: parsed.columnMap,
    totalRows: rows.length,
    validRows,
    invalidRows: rows.length - validRows,
    clean: parsed.fileIssues.length === 0 && rows.length > 0 && validRows === rows.length,
    rows,
    fileIssues: parsed.fileIssues,
  };

  const audit = await recordAuditEvent(supabase, {
    action: 'import.dry_run',
    entity: 'import',
    entityId: params.bankId,
    after: {
      fileName: params.file.name,
      fingerprint: parsed.fingerprint,
      totalRows: result.totalRows,
      validRows: result.validRows,
      invalidRows: result.invalidRows,
      clean: result.clean,
    },
  });
  if ('error' in audit) console.error('[audit] import.dry_run failed', audit.error);

  return { result };
}

/**
 * Commit — writes versioned questions, but only when every row is clean.
 *
 * `fingerprint` must match the previewed file, so a confirm cannot be pointed at
 * different bytes than the ones the reviewer saw.
 */
export async function commitImport(
  supabase: Client,
  params: {
    bankId: string;
    file: ImportFile;
    sheetName?: string | undefined;
    fingerprint: string;
  },
): Promise<{ result: ImportCommitResult } | { error: string; status: number; details?: unknown }> {
  const bank = await assertBankAccess(supabase, params.bankId);
  if ('error' in bank) return bank;

  const uploadIssues = validateUpload(params.file);
  if (uploadIssues.length > 0) {
    return { error: 'The upload was rejected', status: 400, details: uploadIssues };
  }

  const media = await resolveSheetMedia(
    supabase,
    stemImageCells(params.file.bytes, params.file.name, params.sheetName),
  );
  const parsed = parseUpload(params.file.bytes, params.file.name, params.sheetName, media);

  if (parsed.fingerprint !== params.fingerprint) {
    return {
      error:
        'This file does not match the one that was previewed. Run the preview again before importing.',
      status: 409,
    };
  }

  if (parsed.fileIssues.length > 0) {
    return { error: 'The sheet could not be read', status: 400, details: parsed.fileIssues };
  }

  const invalid = parsed.mapped.filter((row) => row.issues.length > 0 || row.definition === null);
  if (invalid.length > 0 || parsed.mapped.length === 0) {
    return {
      error:
        parsed.mapped.length === 0
          ? 'The sheet has no data rows'
          : `${invalid.length} of ${parsed.mapped.length} rows are invalid; nothing was imported`,
      status: 400,
      details: invalid.map(toPreview),
    };
  }

  // --- write ------------------------------------------------------------------
  // ONE server-side transaction. import_questions_batch is SECURITY INVOKER, so
  // RLS and the 0002 policies apply to every statement inside it, and a plpgsql
  // body runs in a single transaction: a constraint violation on the last row
  // rolls back every row before it. The audit entry is written inside that same
  // transaction, so an import cannot land without a trail and a trail cannot
  // survive a rolled-back import.
  const rows = parsed.mapped.map(toBatchRow);

  const { data, error } = await supabase.rpc('import_questions_batch', {
    p_bank_id: params.bankId,
    p_rows: rows as never,
    p_file_name: params.file.name,
    p_fingerprint: parsed.fingerprint,
  });

  if (error) {
    return {
      error: `The import failed and nothing was written: ${error.message}`,
      status: error.code === 'P0002' ? 404 : 400,
    };
  }

  const summary = (data ?? {}) as {
    questionsCreated?: number;
    versionsCreated?: number;
    auditEventId?: number;
  };

  return {
    result: {
      bankId: params.bankId,
      fileName: params.file.name,
      fingerprint: parsed.fingerprint,
      questionsCreated: summary.questionsCreated ?? 0,
      versionsCreated: summary.versionsCreated ?? 0,
      auditEventId: summary.auditEventId ?? null,
    },
  };
}

/**
 * One validated row in `import_questions_batch`'s own shape.
 *
 * Exported because the PDF path (Pass 6) sends the identical payload: the point
 * of that pass sharing this pipeline is that the bytes reaching the RPC are the
 * same whichever document they came from, and a second mapper here would be the
 * easiest place in the system for the two to drift apart.
 */
export function toBatchRow(row: MappedRow) {
  const definition = row.definition;
  if (!definition) {
    throw new Error('toBatchRow was given an invalid row; the caller must filter first');
  }
  return {
    external_ref: row.meta?.externalRef ?? null,
    tags: row.meta?.tags ?? [],
    difficulty: row.meta?.difficulty ?? null,
    type: definition.type,
    stem_rich: definition.stemRich,
    payload: definition.payload,
    answer_key: definition.answerKey,
    default_marks: definition.defaultMarks,
    negative_marks: definition.negativeMarks,
    /**
     * Pass 8: no rubric from a spreadsheet, deliberately.
     *
     * A rubric is a list of criteria with points and guidance — a table, not a
     * cell — and the formats that could fit one into a single column (JSON in a
     * cell, or five more columns per criterion) would be worse to author and
     * worse to review than the authoring form, which is where rubrics are
     * written. An imported manual question arrives with none, and a marker
     * enters a single mark until an examiner adds one.
     */
    rubric: null,
  };
}

/** Confirms the caller may write to this bank before any parsing happens. */
async function assertBankAccess(
  supabase: Client,
  bankId: string,
): Promise<{ bankId: string } | { error: string; status: number }> {
  const { data, error } = await supabase
    .from('question_banks')
    .select('id, status')
    .eq('id', bankId)
    .maybeSingle();

  if (error) return { error: error.message, status: 400 };
  // RLS hides a bank the caller may not reach, so "not found" is also "not yours".
  if (!data) return { error: 'Question bank not found', status: 404 };
  if (data.status !== 'active') {
    return { error: 'This question bank is archived', status: 409 };
  }
  return { bankId: data.id };
}

function emptyResult(
  bankId: string,
  file: ImportFile,
  sheetName: string | undefined,
  fileIssues: ImportIssue[],
): ImportDryRunResult {
  return {
    bankId,
    fileName: file.name,
    fingerprint: fingerprintOf(file.bytes),
    sheetName: sheetName ?? '',
    detectedHeaders: [],
    columnMap: {},
    totalRows: 0,
    validRows: 0,
    invalidRows: 0,
    clean: false,
    rows: [],
    fileIssues,
  };
}
