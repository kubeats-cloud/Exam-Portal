import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { commitImport, dryRunImport, validateUpload } from '@/lib/services/imports';
import {
  MALFORMED_ROWS,
  SAMPLE_HEADERS,
  SAMPLE_ROWS,
  sampleRow,
  sheetToBytes,
} from '@/tests/fixtures/workbooks';
import {
  bareCsvFromRows,
  csvFromRows,
  macroWorkbook,
  manyEntryWorkbook,
  oversizeWorkbook,
  zipBombWorkbook,
} from '@/tests/fixtures/spreadsheets';

/**
 * CSV as the second input format for the structured import, end to end.
 *
 * The claim that decides this feature: **a .csv and the equivalent .xlsx import
 * identically**. Not "equivalently", not "near enough" — the same rows in
 * `question_versions`, field for field, answer keys included, because the same
 * `mapRow()`, the same Zod shapes, the same `lib/engine` checks and the same
 * `import_questions_batch()` produced them. The two files differ only in which
 * reader turned bytes into a grid.
 *
 * Asserted the way Pass 6 asserted the same thing about its PDF path, with the
 * same helper shape, because it is the same guarantee: one pipeline, several
 * doors.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();

describeDb('Structured import · CSV alongside XLSX', () => {
  let examiner: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  const bankIds: string[] = [];

  beforeAll(async () => {
    examiner = await signInAs('examiner');
    service = serviceClient();
  });

  afterAll(async () => {
    for (const id of bankIds) await service.from('question_banks').delete().eq('id', id);
    await signOutLocal(examiner);
  });

  async function makeBank(label: string): Promise<string> {
    const {
      data: { user },
    } = await examiner.auth.getUser();
    const { data: profile } = await examiner
      .from('profiles')
      .select('org_id')
      .eq('id', user!.id)
      .single();

    const { data, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: profile!.org_id!,
        name: `CSV import ${label} ${RUN}`,
        description: 'csv import integration suite',
        owner_id: user!.id,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`bank "${label}": ${error.message}`);
    bankIds.push(data.id);
    return data.id;
  }

  async function importFile(bankId: string, name: string, bytes: Uint8Array) {
    const dry = await dryRunImport(examiner, { bankId, file: { name, bytes } });
    if ('error' in dry) throw new Error(`dry run ${name}: ${dry.error}`);
    if (!dry.result.clean) {
      throw new Error(`dry run ${name} not clean: ${JSON.stringify(dry.result.rows.filter((r) => !r.ok))}`);
    }

    const committed = await commitImport(examiner, {
      bankId,
      file: { name, bytes },
      fingerprint: dry.result.fingerprint,
    });
    if ('error' in committed) throw new Error(`commit ${name}: ${JSON.stringify(committed)}`);
    return { dry: dry.result, committed: committed.result };
  }

  /**
   * Everything a candidate and a grader will ever see of a question.
   *
   * The answer key is read through `get_answer_key()` — the one sanctioned path
   * (Pass 1), and a test is not an exception to that rule.
   */
  async function storedQuestions(bankId: string) {
    const { data: questions } = await service
      .from('questions')
      .select('id, current_version_id, status, tags, difficulty, external_ref')
      .eq('bank_id', bankId);

    const rows = [];
    for (const question of questions ?? []) {
      const { data: version } = await service
        .from('question_versions')
        .select('id, version, type, stem_rich, payload_jsonb, default_marks, negative_marks')
        .eq('id', question.current_version_id!)
        .single();

      const { data: key } = await examiner.rpc('get_answer_key', {
        p_question_version_id: question.current_version_id!,
      });

      rows.push({
        status: question.status,
        tags: question.tags,
        difficulty: question.difficulty,
        externalRef: question.external_ref,
        version: version!.version,
        type: version!.type,
        stem: version!.stem_rich,
        payload: version!.payload_jsonb,
        marks: Number(version!.default_marks),
        negative: Number(version!.negative_marks),
        answerKey: key,
      });
    }

    return rows.sort((a, b) => a.stem.localeCompare(b.stem));
  }

  /* =======================================================================
   * 1. THE PARITY CHECK — one import, two formats
   * ===================================================================== */

  describe('1 · a CSV and the equivalent XLSX produce identical questions', () => {
    let csvBank = '';
    let xlsxBank = '';

    /* Every type the sample sheet covers: single and multiple choice, true/false,
       both tolerance modes, matching and ordering. A parity test over four MCQs
       would not notice a numeric tolerance or a `|`-separated prompt list being
       read differently. */
    const ROWS = [SAMPLE_HEADERS, ...SAMPLE_ROWS];

    beforeAll(async () => {
      csvBank = await makeBank('parity-csv');
      xlsxBank = await makeBank('parity-xlsx');
    }, 60_000);

    it('imports the paper as a CSV', async () => {
      const outcome = await importFile(csvBank, 'paper.csv', csvFromRows(ROWS));
      expect(outcome.committed.questionsCreated).toBe(SAMPLE_ROWS.length);
      /* The preview names the format where a workbook names its sheet. */
      expect(outcome.dry.sheetName).toBe('CSV (comma-separated)');
    }, 90_000);

    it('imports the identical paper as an XLSX', async () => {
      const outcome = await importFile(xlsxBank, 'paper.xlsx', sheetToBytes(ROWS));
      expect(outcome.committed.questionsCreated).toBe(SAMPLE_ROWS.length);
      expect(outcome.dry.sheetName).toBe('Questions');
    }, 90_000);

    it('and the stored questions are IDENTICAL, answer keys included', async () => {
      const fromCsv = await storedQuestions(csvBank);
      const fromXlsx = await storedQuestions(xlsxBank);

      expect(fromCsv).toHaveLength(SAMPLE_ROWS.length);
      expect(fromCsv).toEqual(fromXlsx);
    }, 60_000);

    /**
     * The preview's reported `sheetName` must survive a round trip to commit.
     *
     * A client that echoes it is a natural thing to build — ours did, and it
     * made a CLEAN PREVIEW fail at commit with "the sheet could not be read":
     * a CSV has no sheet, so the report is a DESCRIPTION
     * ("CSV (comma-separated)"), and sending it back asked the server to select
     * a sheet by that name. A preview and a commit disagreeing about the same
     * bytes is the one thing this pipeline exists to prevent, so the fix is in
     * both halves — the wizard sends its own input, and the reader accepts its
     * own descriptor back. This pins the server half.
     *
     * Found by importing a CSV in the browser, not by review.
     */
    it("accepts the preview's own reported sheetName back on commit", async () => {
      const bankId = await makeBank('echoed-sheet');
      const bytes = csvFromRows([
        SAMPLE_HEADERS,
        sampleRow({ stem: 'Echoed sheet name', externalRef: `ECHO-${RUN}` }),
      ]);

      const dry = await dryRunImport(examiner, { bankId, file: { name: 'echo.csv', bytes } });
      if ('error' in dry) throw new Error(dry.error);
      expect(dry.result.clean).toBe(true);
      expect(dry.result.sheetName).toBe('CSV (comma-separated)');

      const committed = await commitImport(examiner, {
        bankId,
        file: { name: 'echo.csv', bytes },
        fingerprint: dry.result.fingerprint,
        /* Exactly what the preview reported — the shape that broke. */
        sheetName: dry.result.sheetName,
      });

      expect('error' in committed, JSON.stringify(committed)).toBe(false);
      if ('result' in committed) expect(committed.result.questionsCreated).toBe(1);
    }, 90_000);

    it('still refuses a REAL sheet name on a CSV rather than ignoring it', async () => {
      /* The descriptor is not a selector; "Questions" is, and a CSV has no
         sheet to select. Silently ignoring it would hand a reviewer the wrong
         data without a word. */
      const bankId = await makeBank('named-sheet');
      const bytes = csvFromRows([SAMPLE_HEADERS, sampleRow({ externalRef: `NS-${RUN}` })]);

      const dry = await dryRunImport(examiner, {
        bankId,
        file: { name: 'named.csv', bytes },
        sheetName: 'Questions',
      });
      if ('error' in dry) throw new Error(dry.error);

      expect(dry.result.clean).toBe(false);
      expect(dry.result.fileIssues[0]?.message).toMatch(/only one sheet/iu);
    }, 60_000);

    it('reads an UNQUOTED CSV the same way', async () => {
      /*
        The other shape a real file comes in. Only rows without a comma or a
        quote in any cell can be written bare, so this is a subset — but a
        parser that only handled fully-quoted files would be wrong about most
        hand-written CSVs.
      */
      const simple = [
        SAMPLE_HEADERS,
        sampleRow({ stem: 'Which is a mammal?', optionA: 'Whale', optionB: 'Shark', correct: 'A', externalRef: `BARE-${RUN}` }),
      ];
      const bareBank = await makeBank('bare-csv');
      const quotedBank = await makeBank('quoted-csv');

      await importFile(bareBank, 'bare.csv', bareCsvFromRows(simple));
      await importFile(quotedBank, 'quoted.csv', csvFromRows(simple));

      expect(await storedQuestions(bareBank)).toEqual(await storedQuestions(quotedBank));
    }, 90_000);

    it('reads a SEMICOLON-separated CSV the same way', async () => {
      /* What a spreadsheet program in a comma-decimal locale saves. */
      const semiBank = await makeBank('semicolon-csv');
      const commaBank = await makeBank('comma-csv');

      await importFile(semiBank, 'semi.csv', csvFromRows(ROWS, ';'));
      await importFile(commaBank, 'comma.csv', csvFromRows(ROWS));

      expect(await storedQuestions(semiBank)).toEqual(await storedQuestions(commaBank));
    }, 120_000);
  });

  /* =======================================================================
   * 2. A MALFORMED CSV — per-row errors, exactly as XLSX gets
   * ===================================================================== */

  describe('2 · a malformed CSV is rejected at dry run with per-row errors', () => {
    it('reports the same issues the equivalent workbook reports, row for row', async () => {
      const bankId = await makeBank('malformed');
      const rows = [SAMPLE_HEADERS, ...MALFORMED_ROWS];

      const fromCsv = await dryRunImport(examiner, {
        bankId,
        file: { name: 'broken.csv', bytes: csvFromRows(rows) },
      });
      const fromXlsx = await dryRunImport(examiner, {
        bankId,
        file: { name: 'broken.xlsx', bytes: sheetToBytes(rows) },
      });

      if ('error' in fromCsv || 'error' in fromXlsx) throw new Error('dry run failed');

      expect(fromCsv.result.clean).toBe(false);
      expect(fromCsv.result.invalidRows).toBeGreaterThan(0);

      /*
        The issues themselves, not just the count: the whole point of sharing one
        pipeline is that the reviewer sees the same sentence about the same row
        whichever file they uploaded.
      */
      const shape = (rowsIn: typeof fromCsv.result.rows) =>
        rowsIn.map((row) => ({
          rowNumber: row.rowNumber,
          ok: row.ok,
          type: row.type,
          issues: row.issues,
        }));

      expect(shape(fromCsv.result.rows)).toEqual(shape(fromXlsx.result.rows));
    }, 90_000);

    it('writes nothing — a commit of a dirty CSV is refused', async () => {
      const bankId = await makeBank('malformed-commit');
      const bytes = csvFromRows([SAMPLE_HEADERS, ...MALFORMED_ROWS]);

      const dry = await dryRunImport(examiner, { bankId, file: { name: 'broken.csv', bytes } });
      if ('error' in dry) throw new Error(dry.error);

      const committed = await commitImport(examiner, {
        bankId,
        file: { name: 'broken.csv', bytes },
        fingerprint: dry.result.fingerprint,
      });

      expect('error' in committed).toBe(true);
      if ('error' in committed) expect(committed.status).toBe(400);

      const { count } = await service
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count, 'not one row of a dirty file').toBe(0);
    }, 90_000);

    it('still ties the commit to the previewed BYTES', async () => {
      /* The Pass 1 fingerprint guarantee, re-asserted for the new format: a
         confirm cannot be pointed at a different file. */
      const bankId = await makeBank('fingerprint');
      const first = csvFromRows([SAMPLE_HEADERS, ...SAMPLE_ROWS]);
      const second = csvFromRows([
        SAMPLE_HEADERS,
        sampleRow({ stem: 'A different paper entirely', externalRef: `FP-${RUN}` }),
      ]);

      const dry = await dryRunImport(examiner, { bankId, file: { name: 'a.csv', bytes: first } });
      if ('error' in dry) throw new Error(dry.error);

      const committed = await commitImport(examiner, {
        bankId,
        file: { name: 'a.csv', bytes: second },
        fingerprint: dry.result.fingerprint,
      });

      expect('error' in committed && committed.status).toBe(409);
    }, 90_000);

    it('says one thing about a file it cannot read, not a hundred', async () => {
      const bankId = await makeBank('not-text');
      /* A PDF named .csv — the ordinary mistake. */
      const notText = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x00, 0xff, 0xfe]);

      const dry = await dryRunImport(examiner, {
        bankId,
        file: { name: 'paper.csv', bytes: notText },
      });
      if ('error' in dry) throw new Error(dry.error);

      expect(dry.result.clean).toBe(false);
      expect(dry.result.fileIssues).toHaveLength(1);
      expect(dry.result.rows, 'no per-row noise about a file-level problem').toHaveLength(0);
    }, 60_000);
  });

  /* =======================================================================
   * 3. THE GUARDS — size, archive shape, macros
   * ===================================================================== */

  describe('3 · oversized and hostile files are refused before a cell is parsed', () => {
    it('refuses a file over the size cap', async () => {
      const bankId = await makeBank('oversize');
      const bytes = oversizeWorkbook(6_000);
      expect(bytes.byteLength, 'the fixture must actually exceed 5 MB').toBeGreaterThan(
        5 * 1024 * 1024,
      );

      const dry = await dryRunImport(examiner, {
        bankId,
        file: { name: 'huge.xlsx', bytes },
      });
      if ('error' in dry) throw new Error(dry.error);

      expect(dry.result.clean).toBe(false);
      expect(dry.result.fileIssues[0]?.message).toMatch(/the limit is 5 MB/iu);
      expect(dry.result.rows, 'nothing was parsed').toHaveLength(0);
    }, 120_000);

    it('refuses a zip bomb from its declared sizes, not by inflating it', async () => {
      const bankId = await makeBank('bomb');
      const bytes = zipBombWorkbook();
      /* The attack's whole shape: tiny on disk, enormous when expanded. */
      expect(bytes.byteLength).toBeLessThan(200 * 1024);

      const dry = await dryRunImport(examiner, { bankId, file: { name: 'bomb.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);

      expect(dry.result.clean).toBe(false);
      expect(dry.result.fileIssues[0]?.message).toMatch(/refused|could not be read/iu);
      expect(dry.result.rows).toHaveLength(0);
    }, 60_000);

    it('refuses an archive with far more entries than a question sheet has', async () => {
      const bankId = await makeBank('entries');
      const dry = await dryRunImport(examiner, {
        bankId,
        file: { name: 'many.xlsx', bytes: manyEntryWorkbook() },
      });
      if ('error' in dry) throw new Error(dry.error);

      expect(dry.result.clean).toBe(false);
      expect(dry.result.fileIssues[0]?.message).toMatch(/files; the limit is/iu);
    }, 60_000);

    it('refuses a macro-bearing workbook NAMED .xlsx', async () => {
      /* The extension check cannot catch this one — that is the point. */
      const bankId = await makeBank('macro');
      const dry = await dryRunImport(examiner, {
        bankId,
        file: { name: 'paper.xlsx', bytes: macroWorkbook() },
      });
      if ('error' in dry) throw new Error(dry.error);

      expect(dry.result.clean).toBe(false);
      expect(dry.result.fileIssues[0]?.message).toMatch(/contains macros/iu);
    }, 60_000);

    it('refuses .xlsm and .xls by name, and names the format in the refusal', () => {
      /* Cheap, and the half an author actually hits: the picker offered .xlsm
         until this change, so the message has to tell them what to do. */
      const xlsm = validateUpload({ name: 'paper.xlsm', bytes: new Uint8Array([1, 2, 3]) });
      expect(xlsm[0]?.message).toMatch(/macro-enabled/iu);
      expect(xlsm[0]?.message).toMatch(/save the sheet as \.xlsx or CSV UTF-8/iu);

      const xls = validateUpload({ name: 'paper.xls', bytes: new Uint8Array([1, 2, 3]) });
      expect(xls[0]?.message).toMatch(/legacy Excel file/iu);

      expect(validateUpload({ name: 'paper.docx', bytes: new Uint8Array([1, 2, 3]) })[0]?.message)
        .toMatch(/not an \.xlsx or \.csv file/iu);

      /* And the two that ARE accepted pass the name gate. */
      expect(validateUpload({ name: 'paper.xlsx', bytes: new Uint8Array([1, 2, 3]) })).toEqual([]);
      expect(validateUpload({ name: 'paper.csv', bytes: new Uint8Array([1, 2, 3]) })).toEqual([]);
    });
  });
});
