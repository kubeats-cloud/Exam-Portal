import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';

/**
 * Pass 1 carry-over (B): the reviewer role is read-only but org-wide.
 *
 * Before this fix a reviewer could never satisfy the bank-access half of
 * get_answer_key, so the role was inert. It now reads every bank in its org —
 * and writes nothing, anywhere. Both halves are asserted.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();

describeDb('Pass 1 fix (B) · reviewer access', () => {
  let examiner: SupabaseClient<Database>;
  let reviewer: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let bankId = '';
  let questionId = '';
  let versionId = '';
  let orgId = '';

  beforeAll(async () => {
    [examiner, reviewer, student] = await Promise.all([
      signInAs('examiner'),
      signInAs('reviewer'),
      signInAs('student'),
    ]);

    const {
      data: { user },
    } = await examiner.auth.getUser();
    const { data: profile } = await examiner
      .from('profiles')
      .select('org_id')
      .eq('id', user!.id)
      .single();
    orgId = profile!.org_id!;

    // A bank owned by the EXAMINER, not the reviewer: the whole point is that a
    // reviewer reaches banks it does not own.
    const { data: bank, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: orgId,
        name: `Reviewer probe ${RUN}`,
        owner_id: user!.id,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(error.message);
    bankId = bank.id;

    const { data: question } = await examiner
      .from('questions')
      .insert({ bank_id: bankId, tags: ['review'], status: 'draft', created_by: user!.id })
      .select('id')
      .single();
    questionId = question!.id;

    const { data: version } = await examiner
      .from('question_versions')
      .insert({
        question_id: questionId,
        version: 1,
        type: 'mcq_single',
        stem_rich: 'Reviewer probe question',
        payload_jsonb: {
          options: [
            { id: 'A', text: 'One' },
            { id: 'B', text: 'Two' },
          ],
        },
        answer_key_jsonb: { correctOptionId: 'B' },
        default_marks: 4,
        negative_marks: 1,
        created_by: user!.id,
      })
      .select('id')
      .single();
    versionId = version!.id;
  });

  afterAll(async () => {
    if (bankId) await serviceClient().from('question_banks').delete().eq('id', bankId);
    await Promise.all([signOutLocal(examiner), signOutLocal(reviewer), signOutLocal(student)]);
  });

  describe('can read, org-wide', () => {
    it('sees a bank it does not own', async () => {
      const { data, error } = await reviewer
        .from('question_banks')
        .select('id, name, owner_id')
        .eq('id', bankId)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBe(bankId);

      const {
        data: { user },
      } = await reviewer.auth.getUser();
      expect(data?.owner_id).not.toBe(user?.id); // owned by the examiner
    });

    it('sees the questions in that bank', async () => {
      const { data, error } = await reviewer.from('questions').select('id').eq('bank_id', bankId);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    });

    it('sees the safe columns of a question version', async () => {
      const { data, error } = await reviewer
        .from('question_versions')
        .select('id, type, stem_rich, payload_jsonb, default_marks')
        .eq('id', versionId)
        .single();
      expect(error).toBeNull();
      expect(data?.stem_rich).toBe('Reviewer probe question');
    });

    it('still cannot select the answer-key column directly', async () => {
      const { error } = await reviewer.from('question_versions').select('answer_key_jsonb');
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/permission denied/i);
    });

    it('reads an answer key through get_answer_key', async () => {
      const { data, error } = await reviewer.rpc('get_answer_key', {
        p_question_version_id: versionId,
      });
      expect(error).toBeNull();
      expect(data).toEqual({ correctOptionId: 'B' });
    });
  });

  describe('writes nothing, anywhere', () => {
    it('cannot create a bank', async () => {
      const { data: profile } = await reviewer.from('profiles').select('id').single();
      const { error } = await reviewer.from('question_banks').insert({
        org_id: orgId,
        name: `Reviewer bank ${RUN}`,
        owner_id: profile!.id,
        status: 'active',
      });
      expect(error).not.toBeNull();
    });

    it('cannot edit a bank it can read', async () => {
      const { error, count } = await reviewer
        .from('question_banks')
        .update({ name: `Renamed by reviewer ${RUN}` }, { count: 'exact' })
        .eq('id', bankId);
      // RLS silently matches zero rows for an UPDATE the policy forbids.
      expect(error).toBeNull();
      expect(count).toBe(0);

      const { data } = await serviceClient()
        .from('question_banks')
        .select('name')
        .eq('id', bankId)
        .single();
      expect(data?.name).toBe(`Reviewer probe ${RUN}`);
    });

    it('cannot insert a question', async () => {
      const { error } = await reviewer
        .from('questions')
        .insert({ bank_id: bankId, tags: [], status: 'draft' });
      expect(error).not.toBeNull();
    });

    it('cannot insert a question version', async () => {
      const { error } = await reviewer.from('question_versions').insert({
        question_id: questionId,
        version: 2,
        type: 'mcq_single',
        stem_rich: 'Injected by reviewer',
        payload_jsonb: { options: [{ id: 'A', text: 'x' }, { id: 'B', text: 'y' }] },
        answer_key_jsonb: { correctOptionId: 'A' },
        default_marks: 1,
        negative_marks: 0,
      });
      expect(error).not.toBeNull();
    });

    it('cannot delete a question', async () => {
      const { error, count } = await reviewer
        .from('questions')
        .delete({ count: 'exact' })
        .eq('id', questionId);
      expect(error).toBeNull();
      expect(count).toBe(0);

      const { data } = await serviceClient().from('questions').select('id').eq('id', questionId);
      expect(data).toHaveLength(1);
    });

    it('cannot run the batch import', async () => {
      const { error } = await reviewer.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: [
          {
            external_ref: `REV-${RUN}`,
            tags: [],
            type: 'mcq_single',
            stem_rich: 'Injected',
            payload: { options: [{ id: 'A', text: 'x' }, { id: 'B', text: 'y' }] },
            answer_key: { correctOptionId: 'A' },
            default_marks: 1,
            negative_marks: 0,
          },
        ] as never,
      });
      expect(error).not.toBeNull();
    });
  });

  describe('every answer-key read is audited', () => {
    it('records who read which key', async () => {
      const service = serviceClient();
      const { count: before } = await service
        .from('audit_log')
        .select('id', { count: 'exact', head: true })
        .eq('action', 'question.answer_key_read')
        .eq('entity_id', versionId);

      await reviewer.rpc('get_answer_key', { p_question_version_id: versionId });

      const { data: events, count: after } = await service
        .from('audit_log')
        .select('actor_id, action, entity, entity_id', { count: 'exact' })
        .eq('action', 'question.answer_key_read')
        .eq('entity_id', versionId)
        .order('id', { ascending: false })
        .limit(1);

      expect(after).toBe((before ?? 0) + 1);

      const {
        data: { user },
      } = await reviewer.auth.getUser();
      expect(events?.[0]).toMatchObject({
        actor_id: user!.id,
        entity: 'question_version',
        entity_id: versionId,
      });
    });

    it('records a refused read as no read at all', async () => {
      const service = serviceClient();
      const { count: before } = await service
        .from('audit_log')
        .select('id', { count: 'exact', head: true })
        .eq('action', 'question.answer_key_read')
        .eq('entity_id', versionId);

      const { error } = await student.rpc('get_answer_key', {
        p_question_version_id: versionId,
      });
      expect(error).not.toBeNull();

      const { count: after } = await service
        .from('audit_log')
        .select('id', { count: 'exact', head: true })
        .eq('action', 'question.answer_key_read')
        .eq('entity_id', versionId);
      expect(after).toBe(before);
    });
  });

  describe('examiner and admin reach is unchanged', () => {
    it('the owning examiner still reads and writes', async () => {
      const { error: readError } = await examiner
        .from('question_banks')
        .select('id')
        .eq('id', bankId)
        .single();
      expect(readError).toBeNull();

      const { error: writeError, count } = await examiner
        .from('question_banks')
        .update({ description: 'touched by owner' }, { count: 'exact' })
        .eq('id', bankId);
      expect(writeError).toBeNull();
      expect(count).toBe(1);
    });

    it('an org admin still reads the bank', async () => {
      const admin = await signInAs('admin');
      const { data, error } = await admin
        .from('question_banks')
        .select('id')
        .eq('id', bankId)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBe(bankId);
      await signOutLocal(admin);
    });

    it('a student still sees nothing', async () => {
      const { data } = await student.from('question_banks').select('id').eq('id', bankId);
      expect(data ?? []).toHaveLength(0);
    });
  });
});
