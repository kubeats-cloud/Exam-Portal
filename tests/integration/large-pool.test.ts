import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { composePaper } from '@/lib/engine';
import {
  createExam,
  createSection,
  createSectionRule,
  loadBlueprint,
  resolvePool,
} from '@/lib/services/exams';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { dropFixtureBank, sqlAvailable } from './helpers-sql';

/**
 * "Pick at random" draws from the WHOLE matching set.
 *
 * PostgREST cuts a response at 1,000 rows without saying so, and the pool used to
 * be one response. Every other fixture bank is far below the cap, which is why no
 * test noticed. This one crosses it more than once, with and without filters.
 */
const describeDb = hasLocalSupabase && sqlAvailable() ? describe : describe.skip;

const RUN = Date.now();
const SIZE = 2300;
const BATCH = 1150;

describeDb('a random draw over a bank larger than one response', () => {
  let examiner: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let orgId = '';
  let actorId = '';
  let bankId = '';
  let examId = '';

  const filter = (patch: Record<string, unknown> = {}) => ({
    bankId,
    tags: [],
    tagsMode: 'any',
    difficultyMin: null,
    difficultyMax: null,
    types: [],
    ...patch,
  });

  async function pool(client: SupabaseClient<Database>, patch?: Record<string, unknown>) {
    const outcome = await resolvePool(client, filter(patch));
    if ('error' in outcome) throw new Error(outcome.error);
    return outcome.pool;
  }

  beforeAll(async () => {
    [examiner, student] = await Promise.all([signInAs('examiner'), signInAs('student')]);
    actorId = (await examiner.auth.getUser()).data.user!.id;
    const { data: profile } = await examiner
      .from('profiles')
      .select('org_id')
      .eq('id', actorId)
      .single();
    orgId = profile!.org_id!;

    const { data: bank, error } = await examiner
      .from('question_banks')
      .insert({ org_id: orgId, name: `Large pool ${RUN}`, owner_id: actorId, status: 'active' })
      .select('id')
      .single();
    if (error) throw new Error(error.message);
    bankId = bank.id;

    // Two thirds multiple choice, one third true/false; half carry the tag.
    const rows = Array.from({ length: SIZE }, (_, index) => {
      const mcq = index % 3 !== 0;
      const options = mcq
        ? ['a', 'b', 'c', 'd'].map((id) => ({ id, text: id }))
        : ['true', 'false'].map((id) => ({ id, text: id }));
      return {
        type: mcq ? 'mcq_single' : 'true_false',
        stem_rich: `Large pool question ${index}`,
        payload: { options },
        answer_key: { correct: [options[0]!.id] },
        default_marks: 2,
        negative_marks: 0,
        difficulty: 3,
        tags: index % 2 === 0 ? ['half'] : [],
        external_ref: `LP-${index}`,
      };
    });
    for (let start = 0; start < SIZE; start += BATCH) {
      const { error: importError } = await examiner.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: rows.slice(start, start + BATCH) as never,
      });
      if (importError) throw new Error(importError.message);
    }
  });

  afterAll(async () => {
    if (examId) await serviceClient().from('exams').delete().eq('id', examId);
    if (bankId) dropFixtureBank(bankId);
    await Promise.all([signOutLocal(examiner), signOutLocal(student)]);
  });

  it('resolves every matching question exactly once', async () => {
    const candidates = await pool(examiner);
    expect(candidates).toHaveLength(SIZE);
    expect(new Set(candidates.map((candidate) => candidate.questionId)).size).toBe(SIZE);
    expect(new Set(candidates.map((candidate) => candidate.key)).size).toBe(SIZE);
  });

  it('applies the filters to the whole bank, not to its first 1,000 questions', async () => {
    expect(await pool(examiner, { tags: ['half'] })).toHaveLength(SIZE / 2);
    const mcq = await pool(examiner, { types: ['mcq_single'] });
    expect(mcq).toHaveLength(SIZE - Math.ceil(SIZE / 3));
    expect(new Set(mcq.map((candidate) => candidate.optionCount))).toEqual(new Set([4]));
    expect(await pool(examiner, { difficultyMin: 4 })).toHaveLength(0);
  });

  it('gives the worker the same set the author saw, and a student nothing', async () => {
    const keys = async (client: SupabaseClient<Database>) =>
      (await pool(client)).map((candidate) => candidate.key);
    expect(await keys(serviceClient())).toEqual(await keys(examiner));
    expect(await keys(student)).toEqual([]);
  });

  it('puts questions from the whole bank on candidates’ papers', async () => {
    const exam = await createExam(examiner, orgId, actorId, { title: `Large pool exam ${RUN}` });
    if ('error' in exam) throw new Error(exam.error);
    examId = exam.examId;
    const section = await createSection(examiner, exam.examVersionId, {
      title: 'Drawn',
      durationSec: null,
    });
    if ('error' in section) throw new Error(section.error);
    const rule = await createSectionRule(examiner, section.sectionId, {
      kind: 'draw',
      drawCount: 100,
      marksOverride: null,
      poolFilter: filter(),
    });
    if ('error' in rule) throw new Error(rule.error);
    expect(rule.poolSize).toBe(SIZE);

    const loaded = await loadBlueprint(examiner, exam.examVersionId);
    if ('error' in loaded) throw new Error(loaded.error);

    // 40 papers of 100 reach about 1,900 different questions. A pool cut at
    // 1,000 could never show more than 1,000, whatever the seeds.
    const seen = new Set<string>();
    for (let seed = 0; seed < 40; seed += 1) {
      const paper = composePaper(loaded.blueprint, `candidate-${seed}`);
      if (!paper.ok) throw new Error(JSON.stringify(paper.errors));
      for (const part of paper.value.sections) {
        for (const item of part.items) seen.add(item.questionVersionId);
      }
    }
    expect(seen.size).toBeGreaterThan(1500);
  });
});
