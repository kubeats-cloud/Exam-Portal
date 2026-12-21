import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { commitImport, dryRunImport, fingerprintOf } from '@/lib/services/imports';
import {
  aliasedWorkbook,
  duplicateHeaderWorkbook,
  emptyWorkbook,
  malformedWorkbook,
  missingColumnWorkbook,
  sampleWorkbook,
  SAMPLE_HEADERS,
  SAMPLE_ROWS,
} from '@/tests/fixtures/workbooks';

/**
 * The XLSX import, end to end against local Supabase.
 *
 * The two claims that matter: a clean sheet imports completely, and a malformed
 * sheet is rejected at dry-run with per-row errors and writes NOTHING.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();

async function createBank(client: SupabaseClient<Database>, name: string): Promise<string> {
  const {
    data: { user },
  } = await client.auth.getUser();
  const { data: profile } = await client
    .from('profiles')
    .select('org_id')
    .eq('id', user!.id)
    .single();

  const { data, error } = await client
    .from('question_banks')
    .insert({
      org_id: profile!.org_id!,
      name,
      description: 'import integration suite',
      owner_id: user!.id,
      status: 'active',
    })
    .select('id')
    .single();
  if (error) throw new Error(`could not create bank "${name}": ${error.message}`);
  return data.id;
}

async function countQuestions(bankId: string): Promise<number> {
  const { count } = await serviceClient()
    .from('questions')
    .select('id', { count: 'exact', head: true })
    .eq('bank_id', bankId);
  return count ?? 0;
}

describeDb('Pass 1 · XLSX import', () => {
  let examiner: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  const bankIds: string[] = [];

  beforeAll(async () => {
    [examiner, student] = await Promise.all([signInAs('examiner'), signInAs('student')]);
  });

  afterAll(async () => {
    const service = serviceClient();
    for (const id of bankIds) {
      await service.from('question_banks').delete().eq('id', id);
    }
    await Promise.all([signOutLocal(examiner), signOutLocal(student)]);
  });

  async function freshBank(label: string): Promise<string> {
    const id = await createBank(examiner, `Import ${label} ${RUN}`);
    bankIds.push(id);
    return id;
  }

  describe('dry run · a clean sheet', () => {
    it('validates every row and writes nothing', async () => {
      const bankId = await freshBank('clean');
      const bytes = sampleWorkbook();

      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'sample-bank.xlsx', bytes },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const { result } = outcome;
      expect(result.clean).toBe(true);
      expect(result.totalRows).toBe(SAMPLE_ROWS.length);
      expect(result.validRows).toBe(SAMPLE_ROWS.length);
      expect(result.invalidRows).toBe(0);
      expect(result.fileIssues).toEqual([]);
      expect(result.sheetName).toBe('Questions');
      expect(result.fingerprint).toBe(fingerprintOf(bytes));

      // The crucial half: a preview writes nothing.
      expect(await countQuestions(bankId)).toBe(0);
    });

    it('covers every question type in the preview', async () => {
      const bankId = await freshBank('types');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'sample-bank.xlsx', bytes: sampleWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const types = new Set(outcome.result.rows.map((row) => row.type));
      expect([...types].sort()).toEqual([
        // Pass 7 added the last two.
        'matching',
        'mcq_multi',
        'mcq_single',
        'numeric',
        'ordering',
        'true_false',
      ]);
    });

    it('summarises each parsed answer for the reviewer', async () => {
      const bankId = await freshBank('summary');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'sample-bank.xlsx', bytes: sampleWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const summaries = outcome.result.rows.map((row) => row.answerSummary);
      expect(summaries).toContain('A');
      expect(summaries).toContain('B, D');
      expect(summaries).toContain('true');
      expect(summaries.some((s) => s.includes('9.8 ±0.1'))).toBe(true);
    });

    it('matches columns by header even when they are reordered and renamed', async () => {
      const bankId = await freshBank('aliased');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'aliased.xlsx', bytes: aliasedWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.clean).toBe(true);
      expect(outcome.result.totalRows).toBe(2);
      expect(outcome.result.columnMap).toMatchObject({
        'Question Type': 'type',
        'Question Text': 'stem',
        'Answer Key': 'correct',
        'Positive Marks': 'marks',
        A: 'optionA',
        B: 'optionB',
      });
      // 'Sr. No.' and 'Notes' are unknown columns and are simply ignored.
      expect(outcome.result.columnMap['Notes']).toBeUndefined();
    });
  });

  describe('dry run · a malformed sheet', () => {
    it('reports per-row errors and writes nothing', async () => {
      const bankId = await freshBank('malformed');

      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'malformed.xlsx', bytes: malformedWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const { result } = outcome;
      expect(result.clean).toBe(false);
      expect(result.invalidRows).toBeGreaterThanOrEqual(12);
      expect(result.validRows).toBe(1); // the single good row at the end

      // Errors are anchored to the row number as it appears in the spreadsheet.
      const byRow = new Map(result.rows.map((row) => [row.rowNumber, row]));
      expect(byRow.get(2)?.issues.map((i) => i.column)).toContain('type');
      expect(byRow.get(3)?.issues.map((i) => i.column)).toContain('stem');
      expect(byRow.get(4)?.issues.map((i) => i.column)).toContain('correct');
      expect(byRow.get(5)?.issues.map((i) => i.column)).toContain('optionA');
      expect(byRow.get(6)?.issues.map((i) => i.column)).toContain('marks');
      expect(byRow.get(7)?.issues.map((i) => i.column)).toContain('negative');
      expect(byRow.get(10)?.issues.map((i) => i.column)).toContain('tolerance');
      expect(byRow.get(11)?.issues.map((i) => i.column)).toContain('difficulty');
      expect(byRow.get(13)?.issues.map((i) => i.column)).toContain('externalRef');
      // Pass 7's three: a matching key with too few answers, an ordering key
      // that leaves an item out, and an image reference that resolves to nothing.
      expect(byRow.get(14)?.issues.map((i) => i.column)).toContain('correct');
      expect(byRow.get(15)?.issues.map((i) => i.column)).toContain('correct');
      expect(byRow.get(16)?.issues.map((i) => i.column)).toContain('stemImage');
      // Row 17 is the single valid row among the broken ones.
      expect(byRow.get(17)?.issues).toEqual([]);

      // Every message is a sentence an author can act on, not a stack trace.
      for (const row of result.rows) {
        for (const issue of row.issues) {
          expect(issue.message.length).toBeGreaterThan(5);
          expect(issue.message).not.toMatch(/undefined|\[object/i);
        }
      }

      expect(await countQuestions(bankId)).toBe(0);
    });

    it('rejects a sheet with a missing required column before reading rows', async () => {
      const bankId = await freshBank('missing-col');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'missing.xlsx', bytes: missingColumnWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.clean).toBe(false);
      expect(outcome.result.rows).toHaveLength(0);
      expect(outcome.result.fileIssues.some((i) => i.column === 'correct')).toBe(true);
    });

    it('refuses a duplicated header rather than guessing', async () => {
      const bankId = await freshBank('dup-header');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'dup.xlsx', bytes: duplicateHeaderWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.clean).toBe(false);
      expect(outcome.result.fileIssues.some((i) => i.message.includes('duplicate'))).toBe(true);
    });

    it('reports a sheet with headers but no rows', async () => {
      const bankId = await freshBank('empty');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'empty.xlsx', bytes: emptyWorkbook() },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.clean).toBe(false);
      expect(outcome.result.fileIssues.some((i) => i.message.includes('no data rows'))).toBe(true);
    });

    it('rejects a file that is not a spreadsheet', async () => {
      const bankId = await freshBank('not-xlsx');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'notes.txt', bytes: new TextEncoder().encode('hello') },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.clean).toBe(false);
      /* The wording moved when CSV became a second accepted format: the gate now
         names both. The claim is unchanged — a .txt is refused by extension,
         before a byte is parsed. `tests/integration/import-csv.test.ts` §3 pins
         the rest of the vocabulary, .xlsm and .xls included. */
      expect(
        outcome.result.fileIssues.some((i) => i.message.includes('not an .xlsx or .csv file')),
      ).toBe(true);
    });

    it('rejects an empty upload', async () => {
      const bankId = await freshBank('zero-bytes');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'empty.xlsx', bytes: new Uint8Array(0) },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.result.fileIssues.some((i) => i.message.includes('empty'))).toBe(true);
    });

    it('rejects a sheet name that does not exist', async () => {
      const bankId = await freshBank('bad-sheet');
      const outcome = await dryRunImport(examiner, {
        bankId,
        file: { name: 'sample.xlsx', bytes: sampleWorkbook() },
        sheetName: 'Sheet42',
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.clean).toBe(false);
      expect(outcome.result.fileIssues[0]?.message).toContain('Sheet42');
      expect(outcome.result.fileIssues[0]?.message).toContain('Questions');
    });
  });

  describe('commit', () => {
    it('writes versioned questions when the preview is clean', async () => {
      const bankId = await freshBank('commit-clean');
      const bytes = sampleWorkbook();

      const dry = await dryRunImport(examiner, { bankId, file: { name: 'sample.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);
      expect(dry.result.clean).toBe(true);

      const outcome = await commitImport(examiner, {
        bankId,
        file: { name: 'sample.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.questionsCreated).toBe(SAMPLE_ROWS.length);
      expect(outcome.result.versionsCreated).toBe(SAMPLE_ROWS.length);
      expect(outcome.result.auditEventId).toEqual(expect.any(Number));

      expect(await countQuestions(bankId)).toBe(SAMPLE_ROWS.length);

      // Each question points at its version 1 and is published.
      const { data: questions } = await examiner
        .from('questions')
        .select('id, status, current_version_id, tags, difficulty, external_ref')
        .eq('bank_id', bankId);

      expect(questions).toHaveLength(SAMPLE_ROWS.length);
      for (const question of questions ?? []) {
        expect(question.current_version_id).not.toBeNull();
        expect(question.status).toBe('published');
      }
      expect(questions?.map((q) => q.external_ref).sort()).toEqual(
        SAMPLE_ROWS.map((row) => row[SAMPLE_HEADERS.indexOf('externalRef')]).sort(),
      );
    });

    it('stores answer keys that only get_answer_key can read back', async () => {
      const bankId = await freshBank('commit-keys');
      const bytes = sampleWorkbook();

      const dry = await dryRunImport(examiner, { bankId, file: { name: 's.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);
      const outcome = await commitImport(examiner, {
        bankId,
        file: { name: 's.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const { data: questions } = await examiner
        .from('questions')
        .select('current_version_id, external_ref')
        .eq('bank_id', bankId);

      const gk = questions?.find((q) => q.external_ref === 'GK-001');
      expect(gk?.current_version_id).toBeTruthy();

      const { data: key, error } = await examiner.rpc('get_answer_key', {
        p_question_version_id: gk!.current_version_id!,
      });
      expect(error).toBeNull();
      expect(key).toEqual({ correctOptionId: 'A' });

      // …and a student is refused the same key.
      const { error: studentError } = await student.rpc('get_answer_key', {
        p_question_version_id: gk!.current_version_id!,
      });
      expect(studentError).not.toBeNull();
    });

    it('stores the numeric tolerance in the payload', async () => {
      const bankId = await freshBank('commit-numeric');
      const bytes = sampleWorkbook();
      const dry = await dryRunImport(examiner, { bankId, file: { name: 's.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);
      await commitImport(examiner, {
        bankId,
        file: { name: 's.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });

      const { data: questions } = await examiner
        .from('questions')
        .select('current_version_id, external_ref')
        .eq('bank_id', bankId);
      const numeric = questions?.find((q) => q.external_ref === 'PH-002');

      const { data: version } = await examiner
        .from('question_versions')
        .select('type, payload_jsonb, default_marks, negative_marks')
        .eq('id', numeric!.current_version_id!)
        .single();

      expect(version?.type).toBe('numeric');
      expect(version?.payload_jsonb).toEqual({
        tolerance: { mode: 'absolute', value: 0.1 },
        unit: 'm/s²',
      });
      expect(Number(version?.default_marks)).toBe(4);
      expect(Number(version?.negative_marks)).toBe(1);
    });

    it('refuses a malformed sheet and writes nothing', async () => {
      const bankId = await freshBank('commit-malformed');
      const bytes = malformedWorkbook();

      const outcome = await commitImport(examiner, {
        bankId,
        file: { name: 'malformed.xlsx', bytes },
        fingerprint: fingerprintOf(bytes),
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(400);
        expect(outcome.error).toContain('nothing was imported');
        expect(Array.isArray(outcome.details)).toBe(true);
      }

      expect(await countQuestions(bankId)).toBe(0);
    });

    it('refuses when the file does not match the previewed fingerprint', async () => {
      const bankId = await freshBank('commit-fingerprint');
      const bytes = sampleWorkbook();

      const outcome = await commitImport(examiner, {
        bankId,
        file: { name: 'sample.xlsx', bytes },
        fingerprint: 'f'.repeat(64),
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(409);
        expect(outcome.error).toContain('does not match');
      }
      expect(await countQuestions(bankId)).toBe(0);
    });

    it('refuses a bank the caller cannot reach', async () => {
      const bankId = await freshBank('commit-foreign');
      const bytes = sampleWorkbook();

      // The student can see no banks at all, so this is indistinguishable from 404.
      const outcome = await commitImport(student, {
        bankId,
        file: { name: 'sample.xlsx', bytes },
        fingerprint: fingerprintOf(bytes),
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
      expect(await countQuestions(bankId)).toBe(0);
    });

    it('refuses a dry run for a bank the caller cannot reach', async () => {
      const bankId = await freshBank('dry-foreign');
      const outcome = await dryRunImport(student, {
        bankId,
        file: { name: 'sample.xlsx', bytes: sampleWorkbook() },
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
    });
  });

  describe('audit trail', () => {
    it('records the dry run and the commit', async () => {
      const bankId = await freshBank('audit');
      const bytes = sampleWorkbook();

      const dry = await dryRunImport(examiner, { bankId, file: { name: 'audit.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);
      await commitImport(examiner, {
        bankId,
        file: { name: 'audit.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });

      const { data: events } = await examiner
        .from('audit_log')
        .select('action, entity, entity_id')
        .eq('entity_id', bankId)
        .order('id', { ascending: true });

      const actions = (events ?? []).map((e) => e.action);
      expect(actions).toContain('import.dry_run');
      expect(actions).toContain('import.commit');
      for (const event of events ?? []) {
        expect(event.entity).toBe('import');
      }
    });
  });
});
