import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { commitImport, dryRunImport } from '@/lib/services/imports';
import { sheetToBytes, SAMPLE_HEADERS, SAMPLE_ROWS } from '@/tests/fixtures/workbooks';

/**
 * Pass 1 carry-over (A): the import is atomic.
 *
 * The RPC is called directly here with rows that pass application validation but
 * violate a database constraint, which is the only honest way to simulate an
 * infrastructure failure part-way through a write. The claim under test is that
 * such a failure leaves ZERO rows behind — not a partially imported bank.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();

function goodRow(ref: string, overrides: Record<string, unknown> = {}) {
  return {
    external_ref: ref,
    tags: ['atomic'],
    difficulty: 2,
    type: 'mcq_single',
    stem_rich: `Question ${ref}`,
    payload: {
      options: [
        { id: 'A', text: 'One' },
        { id: 'B', text: 'Two' },
      ],
    },
    answer_key: { correctOptionId: 'A' },
    default_marks: 4,
    negative_marks: 1,
    ...overrides,
  };
}

describeDb('Pass 1 fix (A) · atomic import', () => {
  let examiner: SupabaseClient<Database>;
  let bankId = '';
  const extraBanks: string[] = [];

  beforeAll(async () => {
    examiner = await signInAs('examiner');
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
        name: `Atomic probe ${RUN}`,
        owner_id: user!.id,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(error.message);
    bankId = data.id;
  });

  afterAll(async () => {
    const service = serviceClient();
    for (const id of [bankId, ...extraBanks]) {
      if (id) await service.from('question_banks').delete().eq('id', id);
    }
    await signOutLocal(examiner);
  });

  /**
   * Counts with the service-role client so the assertion sees the true table
   * contents, not an RLS-filtered view. Versions are counted via their question
   * ids rather than an embedded filter, which PostgREST does not apply to a
   * head-only count.
   */
  async function countRows(id = bankId) {
    const service = serviceClient();
    const { data: questions } = await service.from('questions').select('id').eq('bank_id', id);
    const ids = (questions ?? []).map((q) => q.id);

    if (ids.length === 0) return { questions: 0, versions: 0 };

    const { count: versions } = await service
      .from('question_versions')
      .select('id', { count: 'exact', head: true })
      .in('question_id', ids);

    return { questions: ids.length, versions: versions ?? 0 };
  }

  it('writes a clean batch in one call', async () => {
    const { data, error } = await examiner.rpc('import_questions_batch', {
      p_bank_id: bankId,
      p_rows: [goodRow(`OK-${RUN}-1`), goodRow(`OK-${RUN}-2`), goodRow(`OK-${RUN}-3`)] as never,
      p_file_name: 'atomic.xlsx',
      p_fingerprint: 'a'.repeat(64),
    });

    expect(error).toBeNull();
    expect(data).toMatchObject({ questionsCreated: 3, versionsCreated: 3 });
    expect((data as { auditEventId: number }).auditEventId).toEqual(expect.any(Number));

    const counts = await countRows();
    expect(counts).toEqual({ questions: 3, versions: 3 });
  });

  /** The headline: a failure on the LAST row must undo the first ones. */
  it('writes nothing when the final row violates a constraint', async () => {
    const before = await countRows();

    const { error } = await examiner.rpc('import_questions_batch', {
      p_bank_id: bankId,
      p_rows: [
        goodRow(`FAIL-${RUN}-1`),
        goodRow(`FAIL-${RUN}-2`),
        goodRow(`FAIL-${RUN}-3`),
        // type is constrained to the four MVP types: this row cannot insert.
        goodRow(`FAIL-${RUN}-4`, { type: 'not_a_type' }),
      ] as never,
      p_file_name: 'broken.xlsx',
      p_fingerprint: 'b'.repeat(64),
    });

    expect(error).not.toBeNull();

    const after = await countRows();
    expect(after).toEqual(before); // the three good rows were rolled back
  });

  it('writes nothing when a mid-batch row duplicates an external_ref', async () => {
    const before = await countRows();

    const { error } = await examiner.rpc('import_questions_batch', {
      p_bank_id: bankId,
      p_rows: [
        goodRow(`DUP-${RUN}-1`),
        goodRow(`DUP-${RUN}-2`),
        goodRow(`DUP-${RUN}-1`), // collides with row 1 → unique (bank_id, external_ref)
        goodRow(`DUP-${RUN}-3`),
      ] as never,
    });

    expect(error).not.toBeNull();
    expect(error?.message).toMatch(/duplicate key|unique/i);
    expect(await countRows()).toEqual(before);
  });

  it('writes nothing when a row has marks the CHECK constraint rejects', async () => {
    const before = await countRows();

    const { error } = await examiner.rpc('import_questions_batch', {
      p_bank_id: bankId,
      p_rows: [
        goodRow(`CHK-${RUN}-1`),
        goodRow(`CHK-${RUN}-2`, { default_marks: 0 }), // default_marks > 0
      ] as never,
    });

    expect(error).not.toBeNull();
    expect(await countRows()).toEqual(before);
  });

  it('rolls back the audit entry too', async () => {
    const service = serviceClient();
    const { count: before } = await service
      .from('audit_log')
      .select('id', { count: 'exact', head: true })
      .eq('entity_id', bankId)
      .eq('action', 'import.commit');

    await examiner.rpc('import_questions_batch', {
      p_bank_id: bankId,
      p_rows: [
        goodRow(`AUD-${RUN}-1`),
        goodRow(`AUD-${RUN}-2`, { type: 'not_a_type' }),
      ] as never,
    });

    const { count: after } = await service
      .from('audit_log')
      .select('id', { count: 'exact', head: true })
      .eq('entity_id', bankId)
      .eq('action', 'import.commit');

    // Audit is written inside the same transaction, so a failed import leaves none.
    expect(after).toBe(before);
  });

  describe('input guards', () => {
    it('rejects a non-array payload', async () => {
      const { error } = await examiner.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: { not: 'an array' } as never,
      });
      expect(error?.message).toMatch(/must be a JSON array/i);
    });

    it('rejects an empty batch', async () => {
      const { error } = await examiner.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: [] as never,
      });
      expect(error?.message).toMatch(/empty/i);
    });

    it('rejects a row with no answer key', async () => {
      const before = await countRows();
      const { error } = await examiner.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: [goodRow(`NK-${RUN}`, { answer_key: null })] as never,
      });
      expect(error?.message).toMatch(/answer_key is required/i);
      expect(await countRows()).toEqual(before);
    });

    it('rejects a row with no stem', async () => {
      const { error } = await examiner.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: [goodRow(`NS-${RUN}`, { stem_rich: '' })] as never,
      });
      expect(error?.message).toMatch(/stem_rich are required/i);
    });

    it('refuses a bank the caller cannot reach', async () => {
      const student = await signInAs('student');
      const { error } = await student.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: [goodRow(`FOREIGN-${RUN}`)] as never,
      });
      // RLS hides the bank, so the RPC reports it as absent.
      expect(error?.message).toMatch(/not found|not active/i);
      await signOutLocal(student);
    });
  });

  describe('the import service still behaves', () => {
    it('commits a clean sheet through the RPC', async () => {
      const {
        data: { user },
      } = await examiner.auth.getUser();
      const { data: profile } = await examiner
        .from('profiles')
        .select('org_id')
        .eq('id', user!.id)
        .single();
      const { data: bank } = await examiner
        .from('question_banks')
        .insert({
          org_id: profile!.org_id!,
          name: `Atomic service ${RUN}`,
          owner_id: user!.id,
          status: 'active',
        })
        .select('id')
        .single();
      extraBanks.push(bank!.id);

      const bytes = sheetToBytes([SAMPLE_HEADERS, ...SAMPLE_ROWS]);
      const dry = await dryRunImport(examiner, { bankId: bank!.id, file: { name: 's.xlsx', bytes } });
      if ('error' in dry) throw new Error(dry.error);

      const outcome = await commitImport(examiner, {
        bankId: bank!.id,
        file: { name: 's.xlsx', bytes },
        fingerprint: dry.result.fingerprint,
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.questionsCreated).toBe(SAMPLE_ROWS.length);
      expect(outcome.result.versionsCreated).toBe(SAMPLE_ROWS.length);
      expect(outcome.result.auditEventId).toEqual(expect.any(Number));

      expect(await countRows(bank!.id)).toEqual({
        questions: SAMPLE_ROWS.length,
        versions: SAMPLE_ROWS.length,
      });

      // Every question still points at its published version 1.
      const { data: questions } = await examiner
        .from('questions')
        .select('status, current_version_id')
        .eq('bank_id', bank!.id);
      expect(questions?.every((q) => q.status === 'published' && q.current_version_id)).toBe(true);
    });
  });
});
