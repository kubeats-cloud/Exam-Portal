import type { Job } from 'bullmq';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '../../lib/db/types';
import { MAX_DRAFT_ROWS, type ImportIssue } from '../../lib/contracts';
import { readDocument } from '../../lib/services/imports/pdf-text';
import { structureQuestions } from '../../lib/services/imports/pdf-structure';
import { readQtiPackage } from '../../lib/services/imports/qti-package';
import { serviceClient } from './precreate';

/**
 * PDF-assisted import, the parsing half (docs/BUILD-SPEC.md §8 path 2 — Pass 6).
 *
 * **Parsing runs here and only here.** Not in a route handler, and the brief is
 * explicit about it for the reason the constants in `pdf-text.ts` make plain: a
 * hundred-page question paper is a minute of CPU, and a request thread holding a
 * PDF parser is how an exam-day API falls over for everybody else.
 *
 * Three paths reach a draft, deliberately, and they mirror every other pipeline
 * in this system:
 *
 *   1. **The job**, enqueued when the document is uploaded. The normal path.
 *   2. **The sweeper**, over `pending_import_drafts()` — which also picks up a
 *      draft left in `parsing` by a worker that died mid-read. An upload must
 *      not be stranded because Redis was down for a minute.
 *   3. A deliberate re-run, which is safe because the parse writes the whole row
 *      set at once rather than appending to it.
 *
 * It runs as `service_role`: `read_import_draft_file()` and
 * `complete_import_draft()` are granted to nothing else, because the uploaded
 * bytes are not readable from a session at all.
 *
 * ## What it never does
 *
 * Publish. A finished parse leaves the draft at `ready` with rows a human has
 * not seen. There is no path from here into `questions` — that one runs through
 * the review screen and `commit_import_draft()`, and the absence of any import
 * call in this file is the enforcement.
 */

export interface ImportParseResult {
  draftId: string;
  status: 'ready' | 'unparseable' | 'failed' | 'skipped';
  rows: number;
  flagged: number;
  pages: number;
}

export async function processImportParse(
  job: Job<{ draftId: string }>,
): Promise<ImportParseResult> {
  const { draftId } = job.data;
  if (!draftId) throw new Error('import parse job has no draftId');

  const log = (message: string, meta: Record<string, unknown> = {}) => {
    console.log(
      JSON.stringify({ ts: new Date().toISOString(), msg: message, jobId: job.id, ...meta }),
    );
  };

  return parseOne(serviceClient(), draftId, log);
}

export async function parseOne(
  service: SupabaseClient<Database>,
  draftId: string,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<ImportParseResult> {
  const empty: ImportParseResult = {
    draftId,
    status: 'skipped',
    rows: 0,
    flagged: 0,
    pages: 0,
  };

  // --- claim ------------------------------------------------------------------
  const { data: claim, error: claimError } = await service.rpc('claim_import_draft', {
    p_draft_id: draftId,
  });

  if (claimError) {
    /**
     * A missing draft is PERMANENT — cancelled, deleted, or the queue outlived a
     * database reset. Retrying three times with backoff achieves nothing and
     * buries the real failures (the Pass 3 lesson, again).
     */
    if (claimError.code === 'P0002') {
      log('import_parse.gone', { draftId });
      return empty;
    }
    throw new Error(claimError.message);
  }

  const claimed = (claim ?? {}) as {
    claimed?: boolean;
    fileName?: string;
    kind?: string;
    status?: string;
  };
  if (!claimed.claimed) {
    // Already committed, cancelled, or finished by another worker.
    log('import_parse.noop', { draftId, status: claimed.status });
    return empty;
  }

  const fileName = claimed.fileName ?? 'document.pdf';
  const kind = claimed.kind ?? 'pdf';

  // --- read the bytes -----------------------------------------------------------
  const { data: base64, error: fileError } = await service.rpc('read_import_draft_file', {
    p_draft_id: draftId,
  });

  if (fileError || typeof base64 !== 'string' || base64.length === 0) {
    // The bytes are gone but the draft is not finished: the only way that
    // happens is a half-applied earlier run, and there is nothing left to parse.
    await finish(service, draftId, 'failed', [], null, [
      {
        column: null,
        message:
          'the uploaded document is no longer available on the server; upload it again',
      },
    ]);
    log('import_parse.no_bytes', { draftId, error: fileError?.message });
    return { ...empty, status: 'failed' };
  }

  const bytes = new Uint8Array(Buffer.from(base64, 'base64'));

  /**
   * Pass 13 — a QTI 2.1 content package.
   *
   * A different READER, feeding the same draft rows into the same review screen
   * and the same atomic commit. The branch is here, in the one place that knows
   * what kind of file was uploaded, rather than in a second processor: a third
   * parse job would be a third place for the "nothing auto-publishes" rule to
   * be forgotten.
   */
  if (kind === 'qti') {
    return parseQtiPackage(service, draftId, { name: fileName, bytes }, log);
  }

  // --- read + structure ----------------------------------------------------------
  const read = await readDocument({ name: fileName, bytes });

  if (!read.ok) {
    await finish(service, draftId, read.kind, [], null, read.issues);
    log(read.kind === 'failed' ? 'import_parse.failed' : 'import_parse.unparseable', {
      draftId,
      fileName,
      reason: read.issues[0]?.message,
    });
    return { ...empty, status: read.kind };
  }

  const structured = structureQuestions({
    lines: read.read.lines,
    pagesWithImages: read.read.pagesWithImages,
    pageCount: read.read.pageCount,
    textLength: read.read.textLength,
    looksScanned: read.read.looksScanned,
  });

  /**
   * Text, but nothing that looks like a question paper.
   *
   * `unparseable`, not an empty `ready`: a review screen with no rows tells the
   * reviewer nothing, while "we could not find any questions in this document"
   * tells them to check they uploaded the right file — and then to enter the
   * questions by hand, which is the honest fallback §8 asks for.
   */
  if (structured.rows.length === 0) {
    /**
     * Say what we SAW, not only what was missing.
     *
     * "Nothing in it looks like a question" is true and was, on its own, a dead
     * end: it gave the reviewer no way to tell a wrong file from a right file
     * in a layout we do not read. The first line and the character count answer
     * "did you open my document at all?" — and the sample paper on the import
     * screen answers "then what should it look like?".
     */
    const firstLine = read.read.lines.find((line) => line.text.trim().length > 0)?.text ?? '';
    const evidence =
      `${read.read.pageCount} page${read.read.pageCount === 1 ? '' : 's'} and ` +
      `${read.read.textLength} characters were read` +
      (firstLine ? `, starting "${firstLine.slice(0, 90)}"` : '');

    await finish(service, draftId, 'unparseable', [], structured.notes, [
      {
        column: null,
        message:
          `this document has text, but nothing in it looks like a numbered question with ` +
          `options (${evidence}). Questions must be numbered — "1.", "Q1." or "Question 1:" — ` +
          'with each option on its own line and lettered "(A)", "(B)" … Download the sample ' +
          'paper on the import screen to compare, or use the spreadsheet template instead.',
      },
    ]);
    log('import_parse.no_questions', { draftId, fileName, textLength: read.read.textLength });
    return { ...empty, status: 'unparseable', pages: read.read.pageCount };
  }

  const notes = { ...structured.notes, issues: truncationNotes(read.read, structured.rows.length) };

  await finish(service, draftId, 'ready', structured.rows, notes, []);

  const flagged = structured.rows.filter((row) => row.flags.length > 0).length;
  log('import_parse.ready', {
    draftId,
    fileName,
    rows: structured.rows.length,
    flagged,
    pages: read.read.pageCount,
    answerKeySource: structured.notes.answerKeySource,
  });

  return {
    draftId,
    status: 'ready',
    rows: structured.rows.length,
    flagged,
    pages: read.read.pageCount,
  };
}

/**
 * The QTI half of the parse.
 *
 * Shorter than the PDF's because there is nothing to infer: a QTI item states
 * its own type, options and answer key, so the work is reading it safely and
 * saying what could not be carried across.
 */
async function parseQtiPackage(
  service: SupabaseClient<Database>,
  draftId: string,
  file: { name: string; bytes: Uint8Array },
  log: (message: string, meta?: Record<string, unknown>) => void,
): Promise<ImportParseResult> {
  const read = readQtiPackage(file);

  if (!read.ok) {
    await finish(service, draftId, read.kind, [], null, read.issues);
    log('import_parse.qti_unparseable', {
      draftId,
      fileName: file.name,
      reason: read.issues[0]?.message,
    });
    return { draftId, status: read.kind, rows: 0, flagged: 0, pages: 0 };
  }

  const rows = read.read.rows;
  const notes = {
    // A package has no PAGES. Reporting its item count as a page count would
    // make the review screen say "8 pages" about a zip, which is the sort of
    // small lie that makes a reader distrust everything beside it; the item
    // counts live in the `qti` block, where they mean what they say.
    pageCount: 0,
    pagesParsed: 0,
    pagesWithImages: [],
    textLength: rows.reduce((sum, row) => sum + row.stem.length, 0),
    looksScanned: false,
    answerKeySource: 'inline',
    issues: read.read.issues,
    qti: read.read.notes,
  };

  await finish(service, draftId, 'ready', rows, notes, []);

  const flagged = rows.filter((row) => row.flags.length > 0).length;
  log('import_parse.qti_ready', {
    draftId,
    fileName: file.name,
    rows: rows.length,
    flagged,
    manifest: read.read.notes.manifestFound,
    skipped: read.read.notes.skipped.length,
  });

  return {
    draftId,
    status: 'ready',
    rows: rows.length,
    flagged,
    pages: read.read.notes.itemFiles,
  };
}

/** Document-level notes a reviewer should see beside the rows. */
function truncationNotes(
  read: { pageCount: number; pagesParsed: number; pagesWithImages: number[] },
  rowCount: number,
): ImportIssue[] {
  const issues: ImportIssue[] = [];

  if (read.pagesParsed < read.pageCount) {
    issues.push({
      column: null,
      message: `only the first ${read.pagesParsed} of ${read.pageCount} pages were read; split the document to import the rest`,
    });
  }

  if (rowCount >= MAX_DRAFT_ROWS) {
    issues.push({
      column: null,
      message: `this import was capped at ${MAX_DRAFT_ROWS} questions; later questions were not read`,
    });
  }

  if (read.pagesWithImages.length > 0) {
    issues.push({
      column: null,
      message: `figures were found on page${read.pagesWithImages.length === 1 ? '' : 's'} ${read.pagesWithImages
        .slice(0, 12)
        .join(', ')}${read.pagesWithImages.length > 12 ? ' and others' : ''}. Images are not imported — attach them to the questions that need them after the import.`,
    });
  }

  return issues;
}

async function finish(
  service: SupabaseClient<Database>,
  draftId: string,
  status: 'ready' | 'unparseable' | 'failed',
  rows: unknown[],
  notes: unknown,
  issues: ImportIssue[],
): Promise<void> {
  const { error } = await service.rpc('complete_import_draft', {
    p_draft_id: draftId,
    p_status: status,
    p_rows: rows as never,
    p_notes: {
      ...(typeof notes === 'object' && notes !== null ? notes : {}),
      ...(issues.length > 0 ? { issues } : {}),
    } as never,
    ...(issues.length > 0 ? { p_error: issues.map((i) => i.message).join(' ') } : {}),
  });

  if (error) throw new Error(`could not store the parse result: ${error.message}`);
}

/**
 * The sweeper. Parses anything the database says is waiting.
 *
 * Bounded and oldest-first, like every other sweeper here, so a backlog drains
 * over several ticks rather than in one unbounded burst — and parsing is the
 * heaviest thing this process does, so the batch is deliberately small.
 */
export async function sweepPendingImportDrafts(
  service: SupabaseClient<Database>,
  limit = 3,
  log: (message: string, meta?: Record<string, unknown>) => void = () => {},
): Promise<{ checked: number; parsed: number; failed: number }> {
  const summary = { checked: 0, parsed: 0, failed: 0 };

  const { data, error } = await service.rpc('pending_import_drafts', { p_limit: limit });
  if (error) {
    log('import_sweeper.query_failed', { error: error.message });
    return summary;
  }

  const pending = (data ?? []) as Array<{ draft_id: string }>;
  summary.checked = pending.length;
  if (pending.length === 0) return summary;

  log('import_sweeper.found', { count: pending.length });

  for (const row of pending) {
    try {
      const result = await parseOne(service, row.draft_id, log);
      if (result.status === 'failed') summary.failed += 1;
      else summary.parsed += 1;
    } catch (cause) {
      summary.failed += 1;
      log('import_sweeper.failed', {
        draftId: row.draft_id,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  log('import_sweeper.done', summary);
  return summary;
}
