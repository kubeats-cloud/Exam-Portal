import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';

/**
 * RLS and the answer-key guarantee for the Pass 1 tables.
 *
 * The headline claim being tested: answer_key_jsonb cannot be selected through
 * the table API by anybody — `authenticated` simply has no SELECT grant on that
 * column (migration 0002 §5). Authoring roles read a key only through
 * public.get_answer_key(), which checks role AND bank access.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();
const BANK_NAME = `RLS probe ${RUN}`;

describeDb('Pass 1 · question bank RLS', () => {
  let examiner: SupabaseClient<Database>;
  let admin: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let bankId = '';
  let questionId = '';
  let versionId = '';

  beforeAll(async () => {
    [examiner, admin, student] = await Promise.all([
      signInAs('examiner'),
      signInAs('admin'),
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

    const { data: bank, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: profile!.org_id!,
        name: BANK_NAME,
        description: 'created by the RLS integration suite',
        owner_id: user!.id,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`examiner could not create a bank: ${error.message}`);
    bankId = bank.id;

    const { data: question, error: questionError } = await examiner
      .from('questions')
      .insert({ bank_id: bankId, tags: ['probe'], difficulty: 2, status: 'draft', created_by: user!.id })
      .select('id')
      .single();
    if (questionError) throw new Error(`question insert failed: ${questionError.message}`);
    questionId = question.id;

    const { data: version, error: versionError } = await examiner
      .from('question_versions')
      .insert({
        question_id: questionId,
        version: 1,
        type: 'mcq_single',
        stem_rich: 'Probe question',
        payload_jsonb: { options: [{ id: 'A', text: 'One' }, { id: 'B', text: 'Two' }] },
        answer_key_jsonb: { correctOptionId: 'A' },
        default_marks: 4,
        negative_marks: 1,
        created_by: user!.id,
      })
      .select('id')
      .single();
    if (versionError) throw new Error(`version insert failed: ${versionError.message}`);
    versionId = version.id;
  });

  afterAll(async () => {
    // Cascades to questions and question_versions. Qualified delete, as the rule requires.
    if (bankId) {
      const service = serviceClient();
      await service.from('question_banks').delete().eq('id', bankId);
    }
    await Promise.all([signOutLocal(examiner), signOutLocal(admin), signOutLocal(student)]);
  });

  describe('bank visibility', () => {
    it('the owning examiner sees their bank', async () => {
      const { data, error } = await examiner
        .from('question_banks')
        .select('id, name')
        .eq('id', bankId)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.name).toBe(BANK_NAME);
    });

    it('an org admin sees a bank owned by someone else in the org', async () => {
      const { data, error } = await admin
        .from('question_banks')
        .select('id')
        .eq('id', bankId)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBe(bankId);
    });

    it('a student sees no banks at all', async () => {
      const { data } = await student.from('question_banks').select('id');
      expect(data ?? []).toHaveLength(0);
    });

    it('a student cannot create a bank', async () => {
      const { data: profile } = await student.from('profiles').select('id, org_id').single();
      const { error } = await student.from('question_banks').insert({
        org_id: profile!.org_id!,
        name: `student bank ${RUN}`,
        owner_id: profile!.id,
        status: 'active',
      });
      expect(error).not.toBeNull();
    });

    it('an examiner cannot create a bank owned by somebody else', async () => {
      const { data: profile } = await examiner.from('profiles').select('org_id').limit(1).single();
      const { data: others } = await serviceClient().from('profiles').select('id');
      const {
        data: { user },
      } = await examiner.auth.getUser();
      const someoneElse = (others ?? []).find((p) => p.id !== user?.id);

      const { error } = await examiner.from('question_banks').insert({
        org_id: profile!.org_id!,
        name: `spoofed bank ${RUN}`,
        owner_id: someoneElse!.id,
        status: 'active',
      });
      expect(error).not.toBeNull();
    });
  });

  describe('questions inherit the bank reach', () => {
    it('the examiner sees their questions', async () => {
      const { data, error } = await examiner.from('questions').select('id').eq('bank_id', bankId);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    });

    it('an org admin sees them too', async () => {
      const { data } = await admin.from('questions').select('id').eq('bank_id', bankId);
      expect(data).toHaveLength(1);
    });

    it('a student sees none', async () => {
      const { data } = await student.from('questions').select('id').eq('bank_id', bankId);
      expect(data ?? []).toHaveLength(0);
    });

    it('a student cannot insert a question into the bank', async () => {
      const { error } = await student
        .from('questions')
        .insert({ bank_id: bankId, tags: [], status: 'draft' });
      expect(error).not.toBeNull();
    });
  });

  /** The core Pass 1 guarantee. */
  describe('answer_key_jsonb is not selectable through the table API', () => {
    it('a student cannot select the column', async () => {
      const { error } = await student.from('question_versions').select('answer_key_jsonb');
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/permission denied|answer_key_jsonb/i);
    });

    it('an EXAMINER cannot select the column either', async () => {
      const { error } = await examiner.from('question_versions').select('answer_key_jsonb');
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/permission denied|answer_key_jsonb/i);
    });

    it('an org admin cannot select the column either', async () => {
      const { error } = await admin.from('question_versions').select('answer_key_jsonb');
      expect(error).not.toBeNull();
    });

    it('select(*) is refused, because it expands to every column', async () => {
      const { error } = await examiner.from('question_versions').select('*').eq('id', versionId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/permission denied/i);
    });

    it('the safe columns are readable by an authoring role', async () => {
      const { data, error } = await examiner
        .from('question_versions')
        .select('id, version, type, stem_rich, payload_jsonb, default_marks, negative_marks')
        .eq('id', versionId)
        .single();
      expect(error).toBeNull();
      expect(data).toMatchObject({ type: 'mcq_single', stem_rich: 'Probe question' });
      expect(data).not.toHaveProperty('answer_key_jsonb');
    });

    it('a student cannot read even the safe columns of another org bank', async () => {
      const { data } = await student
        .from('question_versions')
        .select('id, type')
        .eq('id', versionId);
      expect(data ?? []).toHaveLength(0);
    });
  });

  describe('get_answer_key is the only path to a key', () => {
    it('returns the key to the owning examiner', async () => {
      const { data, error } = await examiner.rpc('get_answer_key', {
        p_question_version_id: versionId,
      });
      expect(error).toBeNull();
      expect(data).toEqual({ correctOptionId: 'A' });
    });

    it('returns the key to an org admin', async () => {
      const { data, error } = await admin.rpc('get_answer_key', {
        p_question_version_id: versionId,
      });
      expect(error).toBeNull();
      expect(data).toEqual({ correctOptionId: 'A' });
    });

    it('refuses a student', async () => {
      const { data, error } = await student.rpc('get_answer_key', {
        p_question_version_id: versionId,
      });
      expect(data).toBeNull();
      expect(error).not.toBeNull();
      // 0003 widened this to include the reviewer role.
      expect(error?.message).toMatch(/authoring and review roles/i);
    });

    it('reports a missing version distinctly from a refusal', async () => {
      const { error } = await examiner.rpc('get_answer_key', {
        p_question_version_id: '00000000-0000-4000-8000-000000000000',
      });
      expect(error?.message).toMatch(/not found/i);
    });
  });

  describe('question_versions are immutable', () => {
    it('an examiner cannot update a version', async () => {
      const { error } = await examiner
        .from('question_versions')
        .update({ stem_rich: 'tampered' })
        .eq('id', versionId);
      expect(error).not.toBeNull();
    });

    it('an examiner cannot delete a version', async () => {
      const { error } = await examiner.from('question_versions').delete().eq('id', versionId);
      expect(error).not.toBeNull();
    });

    it('even the SERVICE ROLE cannot update a version', async () => {
      const { error } = await serviceClient()
        .from('question_versions')
        .update({ stem_rich: 'tampered by service role' })
        .eq('id', versionId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/append-only|permission denied/i);
    });

    it('even the SERVICE ROLE cannot delete a version', async () => {
      const { error } = await serviceClient()
        .from('question_versions')
        .delete()
        .eq('id', versionId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/append-only|permission denied/i);
    });
  });

  describe('publish_question_version', () => {
    it('points the question at its version', async () => {
      const { error } = await examiner.rpc('publish_question_version', {
        p_question_id: questionId,
        p_version_id: versionId,
      });
      expect(error).toBeNull();

      const { data } = await examiner
        .from('questions')
        .select('current_version_id, status')
        .eq('id', questionId)
        .single();
      expect(data?.current_version_id).toBe(versionId);
      expect(data?.status).toBe('published');
    });

    it('refuses a version belonging to a different question', async () => {
      const { error } = await examiner.rpc('publish_question_version', {
        p_question_id: '00000000-0000-4000-8000-000000000000',
        p_version_id: versionId,
      });
      expect(error).not.toBeNull();
    });
  });
});
