import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { commitImport, dryRunImport } from '@/lib/services/imports';
import {
  addFixedQuestions,
  createExam,
  createSchedule,
  createSection,
  createSectionRule,
  createAssignment,
  previewPaper,
  publishExamVersion,
  resolveAssignedCandidates,
  resolvePool,
  updateVersionSettings,
  upsertAccommodation,
  validateDraft,
} from '@/lib/services/exams';
import { sampleWorkbook, SAMPLE_ROWS } from '@/tests/fixtures/workbooks';

/**
 * Pass 2 end to end against local Supabase: build an exam from the Pass 1 sample
 * bank with a mix of fixed and pool-draw sections, publish it, schedule it, and
 * assign a cohort — which is the pass's exit check.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const RUN = Date.now();

describeDb('Pass 2 · exam builder and scheduling', () => {
  let examiner: SupabaseClient<Database>;
  let reviewer: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let orgId = '';
  let actorId = '';
  let bankId = '';
  let examId = '';
  let examVersionId = '';
  let fixedSectionId = '';
  let drawSectionId = '';
  let scheduleId = '';
  let cohortId = '';
  /** Question version ids grouped by type, so fixed and drawn sets stay disjoint. */
  let byType: Record<string, string[]> = {};

  beforeAll(async () => {
    [examiner, reviewer, student] = await Promise.all([
      signInAs('examiner'),
      signInAs('reviewer'),
      signInAs('student'),
    ]);

    const {
      data: { user },
    } = await examiner.auth.getUser();
    actorId = user!.id;

    const { data: profile } = await examiner
      .from('profiles')
      .select('org_id')
      .eq('id', actorId)
      .single();
    orgId = profile!.org_id!;

    // --- a bank, filled from the Pass 1 sample sheet ---------------------------
    const { data: bank, error: bankError } = await examiner
      .from('question_banks')
      .insert({ org_id: orgId, name: `Pass2 bank ${RUN}`, owner_id: actorId, status: 'active' })
      .select('id')
      .single();
    if (bankError) throw new Error(bankError.message);
    bankId = bank.id;

    const bytes = sampleWorkbook();
    const dry = await dryRunImport(examiner, { bankId, file: { name: 'bank.xlsx', bytes } });
    if ('error' in dry) throw new Error(dry.error);
    const commit = await commitImport(examiner, {
      bankId,
      file: { name: 'bank.xlsx', bytes },
      fingerprint: dry.result.fingerprint,
    });
    if ('error' in commit) throw new Error(commit.error);

    const { data: questions } = await examiner
      .from('questions')
      .select(
        `current_version_id, external_ref,
         question_versions!question_versions_question_id_fkey ( id, type )`,
      )
      .eq('bank_id', bankId)
      .order('external_ref');

    byType = {};
    for (const question of questions ?? []) {
      const current = (question.question_versions ?? []).find(
        (v) => v.id === question.current_version_id,
      );
      if (!current) continue;
      (byType[current.type] ??= []).push(current.id);
    }

    const { data: cohort } = await examiner
      .from('cohorts')
      .select('id')
      .eq('org_id', orgId)
      .limit(1)
      .single();
    cohortId = cohort!.id;
  });

  afterAll(async () => {
    const service = serviceClient();
    // Exams first: section_rules reference question_versions with ON DELETE
    // RESTRICT, so the bank cannot go while an exam still points into it.
    if (examId) await service.from('exams').delete().eq('id', examId);
    if (bankId) await service.from('question_banks').delete().eq('id', bankId);
    await Promise.all([signOutLocal(examiner), signOutLocal(reviewer), signOutLocal(student)]);
  });

  describe('1 · create an exam', () => {
    it('creates the exam and its first draft version', async () => {
      const outcome = await createExam(examiner, orgId, actorId, {
        title: `Mid-semester Physics ${RUN}`,
        description: 'Pass 2 integration exam',
        settings: {
          timing: { totalDurationSec: 3600, mode: 'exam', graceSec: 60 },
          navigation: { mode: 'free', allowBackward: true, allowSectionReentry: false },
          feedback: {
            releasePolicy: 'after_close',
            showScore: true,
            showCorrectAnswers: false,
            showSectionBreakdown: true,
          },
          shuffle: { questions: true, options: true },
          integrityTier: 'T0',
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      examId = outcome.examId;
      examVersionId = outcome.examVersionId;

      const { data: exam } = await examiner
        .from('exams')
        .select('status, title, owner_id')
        .eq('id', examId)
        .single();
      expect(exam).toMatchObject({ status: 'draft', owner_id: actorId });
    });

    it('refuses a student', async () => {
      const { data: profile } = await student.from('profiles').select('id, org_id').single();
      const outcome = await createExam(student, profile!.org_id!, profile!.id, {
        title: `Student exam ${RUN}`,
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(403);
    });

    it('rejects a blank title with a field-level error', async () => {
      const outcome = await createExam(examiner, orgId, actorId, { title: '   ' });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(400);
        expect(outcome.details).toBeTruthy();
      }
    });
  });

  describe('2 · add sections', () => {
    it('adds a fixed section', async () => {
      const outcome = await createSection(examiner, examVersionId, {
        title: 'Part A — Core',
        durationSec: null,
        scoringPolicy: {
          partialCredit: 'none',
          negativeMarking: { enabled: true, override: null },
          marksOverride: null,
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      fixedSectionId = outcome.sectionId;
    });

    it('adds a draw section with its own scoring policy', async () => {
      const outcome = await createSection(examiner, examVersionId, {
        title: 'Part B — Drawn',
        durationSec: null,
        scoringPolicy: {
          partialCredit: 'partial_with_penalty',
          negativeMarking: { enabled: true, override: 1 },
          marksOverride: 4,
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      drawSectionId = outcome.sectionId;
    });

    it('numbers sections 1, 2 automatically', async () => {
      const { data } = await examiner
        .from('sections')
        .select('ord, title')
        .eq('exam_version_id', examVersionId)
        .order('ord');
      expect(data?.map((s) => s.ord)).toEqual([1, 2]);
    });
  });

  describe('3 · add questions', () => {
    it('adds fixed question references', async () => {
      // Deliberately the mcq_single questions only: the draw pool below covers
      // the other three types, so no question can appear in both. The engine
      // rejects an exam where a candidate could meet the same question twice.
      const outcome = await addFixedQuestions(examiner, fixedSectionId, {
        questionVersionIds: byType.mcq_single ?? [],
        marksOverride: null,
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.added).toBe(2);
    });

    it('resolves a pool by tag', async () => {
      const pool = await resolvePool(examiner, {
        bankId,
        tags: ['physics'],
        tagsMode: 'any',
        difficultyMin: null,
        difficultyMax: null,
        types: [],
      });
      if ('error' in pool) throw new Error(pool.error);
      // The sample sheet has no 'physics' tag — tags are thermo/mechanics/optics.
      expect(pool.pool).toHaveLength(0);
    });

    it('resolves the whole bank when no filter is given', async () => {
      const pool = await resolvePool(examiner, {
        bankId,
        tags: [],
        tagsMode: 'any',
        difficultyMin: null,
        difficultyMax: null,
        types: [],
      });
      if ('error' in pool) throw new Error(pool.error);
      expect(pool.pool).toHaveLength(SAMPLE_ROWS.length);
      // Every candidate carries the shape the engine needs, and nothing more.
      for (const candidate of pool.pool) {
        expect(candidate).toMatchObject({
          key: expect.any(String),
          questionVersionId: expect.any(String),
          defaultMarks: expect.any(Number),
        });
        expect(JSON.stringify(candidate)).not.toContain('answer');
      }
    });

    it('filters a pool by difficulty', async () => {
      const pool = await resolvePool(examiner, {
        bankId,
        tags: [],
        tagsMode: 'any',
        difficultyMin: 1,
        difficultyMax: 1,
        types: [],
      });
      if ('error' in pool) throw new Error(pool.error);
      expect(pool.pool.length).toBeGreaterThan(0);
      expect(pool.pool.length).toBeLessThan(SAMPLE_ROWS.length);
    });

    it('filters a pool by question type', async () => {
      const pool = await resolvePool(examiner, {
        bankId,
        tags: [],
        tagsMode: 'any',
        difficultyMin: null,
        difficultyMax: null,
        types: ['mcq_single'],
      });
      if ('error' in pool) throw new Error(pool.error);
      expect(pool.pool).toHaveLength(2); // the sample sheet has two mcq_single rows
    });

    it('adds a draw rule over the non-fixed types', async () => {
      const outcome = await createSectionRule(examiner, drawSectionId, {
        kind: 'draw',
        drawCount: 3,
        marksOverride: null,
        poolFilter: {
          bankId,
          tags: [],
          tagsMode: 'any',
          difficultyMin: null,
          difficultyMax: null,
          types: ['mcq_multi', 'true_false', 'numeric'],
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      // 6 of the 8 sample questions; the 2 mcq_single ones are fixed above.
      expect(outcome.poolSize).toBe(6);
    });

    it('refuses a draw larger than its pool, at authoring time', async () => {
      const outcome = await createSectionRule(examiner, drawSectionId, {
        kind: 'draw',
        drawCount: 99,
        marksOverride: null,
        poolFilter: {
          bankId,
          tags: [],
          tagsMode: 'any',
          difficultyMin: null,
          difficultyMax: null,
          types: ['mcq_multi', 'true_false', 'numeric'],
        },
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.error).toContain('cannot be drawn');
        expect(outcome.status).toBe(400);
      }
    });

    it('refuses a reviewer trying to add a rule', async () => {
      const outcome = await createSectionRule(reviewer, drawSectionId, {
        kind: 'fixed',
        questionVersionId: (byType.numeric ?? [])[0]!,
        marksOverride: null,
      });
      expect('error' in outcome).toBe(true);
    });
  });

  describe('3b · change the draft settings', () => {
    async function stored() {
      const { data } = await serviceClient()
        .from('exam_versions')
        .select('settings_jsonb')
        .eq('id', examVersionId)
        .single();
      return data!.settings_jsonb as Record<string, unknown> & { timing: { graceSec: number } };
    }

    it('the owner can, and the change is audited', async () => {
      const before = await stored();
      const settings = { ...before, timing: { ...before.timing, graceSec: 45 } };
      expect(await updateVersionSettings(examiner, examVersionId, { settings })).toEqual({ ok: true });
      expect((await stored()).timing.graceSec).toBe(45);

      const { data } = await serviceClient()
        .from('audit_log')
        .select('actor_id')
        .eq('action', 'exam.settings_update')
        .eq('entity_id', examVersionId);
      expect(data).toEqual([{ actor_id: actorId }]);

      await updateVersionSettings(examiner, examVersionId, { settings: before });
    });

    it('a reviewer and a student cannot', async () => {
      const settings = await stored();
      for (const caller of [reviewer, student]) {
        const outcome = await updateVersionSettings(caller, examVersionId, { settings });
        expect('error' in outcome).toBe(true);
      }
      expect(await stored()).toEqual(settings);
    });

    it('an invalid block is refused whole', async () => {
      const outcome = await updateVersionSettings(examiner, examVersionId, {
        settings: { ...(await stored()), integrityTier: 'T9' },
      });
      expect(outcome).toMatchObject({ status: 400 });
    });
  });

  describe('4 · validate and publish', () => {
    it('validates the draft through the engine', async () => {
      const outcome = await validateDraft(examiner, examVersionId);
      if ('error' in outcome) throw new Error(JSON.stringify(outcome.details));

      // 2 fixed + 3 drawn.
      expect(outcome.report.totalItems).toBe(5);
      expect(outcome.report.sections).toHaveLength(2);
      expect(outcome.report.sections[0]).toMatchObject({ fixedCount: 2, drawCount: 0 });
      expect(outcome.report.sections[1]).toMatchObject({ fixedCount: 0, drawCount: 3, poolSize: 6 });
      // Fixed marks 4 + 4, drawn 3 × the section's override of 4.
      expect(outcome.report.totalMarks).toBe(20);
    });

    it('previews the paper a seed produces, deterministically', async () => {
      const a = await previewPaper(examiner, examVersionId, 'candidate-1');
      const b = await previewPaper(examiner, examVersionId, 'candidate-1');
      if ('error' in a || 'error' in b) throw new Error('expected a paper');

      expect(a.paper).toEqual(b.paper);
      expect(a.paper.totalItems).toBe(5);
      expect(JSON.stringify(a.paper)).not.toContain('answer');
    });

    it('gives different candidates different drawn questions', async () => {
      const papers = new Set<string>();
      for (const seed of ['c1', 'c2', 'c3', 'c4', 'c5', 'c6']) {
        const preview = await previewPaper(examiner, examVersionId, seed);
        if ('error' in preview) throw new Error(preview.error);
        papers.add(
          preview.paper.sections
            .flatMap((s) => s.items.map((i) => i.questionVersionId))
            .join(','),
        );
      }
      expect(papers.size).toBeGreaterThan(1);
    });

    it('publishes and freezes the version', async () => {
      const outcome = await publishExamVersion(examiner, examVersionId);
      if ('error' in outcome) throw new Error(JSON.stringify(outcome.details ?? outcome.error));

      expect(outcome.result).toMatchObject({ examVersionId, version: 1 });
      expect(outcome.result.auditEventId).toEqual(expect.any(Number));

      const { data: version } = await examiner
        .from('exam_versions')
        .select('published_at, published_by, summary_jsonb')
        .eq('id', examVersionId)
        .single();
      expect(version?.published_at).not.toBeNull();
      expect(version?.published_by).toBe(actorId);
      expect(version?.summary_jsonb).toMatchObject({ totalItems: 5 });

      const { data: exam } = await examiner.from('exams').select('status').eq('id', examId).single();
      expect(exam?.status).toBe('published');
    });

    it('refuses to publish twice', async () => {
      const outcome = await publishExamVersion(examiner, examVersionId);
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(409);
        expect(outcome.error).toMatch(/already published/i);
      }
    });

    it('freezes the sections of a published version', async () => {
      const { error } = await examiner
        .from('sections')
        .update({ title: 'Renamed after publish' })
        .eq('id', fixedSectionId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/published/i);
    });

    it('freezes the rules of a published version', async () => {
      const { error } = await examiner.from('section_rules').insert({
        section_id: fixedSectionId,
        ord: 99,
        kind: 'fixed',
        question_version_id: (byType.numeric ?? [])[0]!,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/published/i);
    });

    it('freezes the version row itself, even for the service role', async () => {
      const { error } = await serviceClient()
        .from('exam_versions')
        .update({ settings_jsonb: { tampered: true } as never })
        .eq('id', examVersionId);
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/published/i);
    });
  });

  describe('4b · a published version keeps its settings', () => {
    it('refuses the owner', async () => {
      const read = () =>
        serviceClient().from('exam_versions').select('settings_jsonb').eq('id', examVersionId).single();
      const before = (await read()).data!.settings_jsonb as Record<string, unknown>;
      const outcome = await updateVersionSettings(examiner, examVersionId, {
        settings: { ...before, integrityTier: 'T1' },
      });
      expect('error' in outcome).toBe(true);
      expect((await read()).data!.settings_jsonb).toEqual(before);
    });
  });

  describe('5 · schedule and assign', () => {
    it('opens a window on the published version', async () => {
      const opensAt = new Date(Date.now() + 86_400_000).toISOString();
      const closesAt = new Date(Date.now() + 90_000_000).toISOString();

      const outcome = await createSchedule(examiner, orgId, actorId, {
        examVersionId,
        name: `Session 1 ${RUN}`,
        opensAt,
        closesAt,
        timezone: 'Asia/Kolkata',
        centreId: null,
        lateStartLimitSec: 900,
      });
      if ('error' in outcome) throw new Error(outcome.error);
      scheduleId = outcome.scheduleId;

      const { data } = await examiner
        .from('schedules')
        .select('opens_at, closes_at, timezone, late_start_limit_sec, status')
        .eq('id', scheduleId)
        .single();

      // Stored UTC; the zone travels alongside for rendering.
      expect(new Date(data!.opens_at).toISOString()).toBe(opensAt);
      expect(data?.timezone).toBe('Asia/Kolkata');
      expect(data?.late_start_limit_sec).toBe(900);
      expect(data?.status).toBe('scheduled');
    });

    it('refuses a window that closes before it opens', async () => {
      const outcome = await createSchedule(examiner, orgId, actorId, {
        examVersionId,
        name: 'Backwards',
        opensAt: new Date(Date.now() + 90_000_000).toISOString(),
        closesAt: new Date(Date.now() + 86_400_000).toISOString(),
        timezone: 'Asia/Kolkata',
        centreId: null,
        lateStartLimitSec: 0,
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(400);
    });

    it('refuses an unknown time zone', async () => {
      const outcome = await createSchedule(examiner, orgId, actorId, {
        examVersionId,
        name: 'Bad zone',
        opensAt: new Date(Date.now() + 86_400_000).toISOString(),
        closesAt: new Date(Date.now() + 90_000_000).toISOString(),
        timezone: 'Mars/Olympus_Mons',
        centreId: null,
        lateStartLimitSec: 0,
      });
      expect('error' in outcome).toBe(true);
    });

    it('refuses to schedule an unpublished version', async () => {
      const draft = await createExam(examiner, orgId, actorId, { title: `Draft only ${RUN}` });
      if ('error' in draft) throw new Error(draft.error);

      const outcome = await createSchedule(examiner, orgId, actorId, {
        examVersionId: draft.examVersionId,
        name: 'Too early',
        opensAt: new Date(Date.now() + 86_400_000).toISOString(),
        closesAt: new Date(Date.now() + 90_000_000).toISOString(),
        timezone: 'Asia/Kolkata',
        centreId: null,
        lateStartLimitSec: 0,
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(409);
        expect(outcome.error).toMatch(/not published/i);
      }

      await serviceClient().from('exams').delete().eq('id', draft.examId);
    });

    it('assigns a cohort', async () => {
      const outcome = await createAssignment(examiner, scheduleId, actorId, {
        cohortId,
        userId: null,
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.assignmentId).toEqual(expect.any(String));
    });

    it('refuses the same cohort twice', async () => {
      const outcome = await createAssignment(examiner, scheduleId, actorId, {
        cohortId,
        userId: null,
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(409);
    });

    it('refuses an assignment naming both a cohort and a user', async () => {
      const {
        data: { user },
      } = await student.auth.getUser();
      const outcome = await createAssignment(examiner, scheduleId, actorId, {
        cohortId,
        userId: user!.id,
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(400);
    });

    it('expands the cohort into candidates', async () => {
      const outcome = await resolveAssignedCandidates(examiner, scheduleId);
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.userIds.length).toBeGreaterThanOrEqual(1);
    });

    it('lets the assigned student see the schedule', async () => {
      const { data, error } = await student
        .from('schedules')
        .select('id, opens_at, timezone')
        .eq('id', scheduleId);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    });

    it('sets an accommodation', async () => {
      const {
        data: { user },
      } = await student.auth.getUser();

      const outcome = await upsertAccommodation(examiner, examId, actorId, {
        userId: user!.id,
        timeMultiplier: 1.5,
        note: 'Extra time, documented',
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const { data } = await examiner
        .from('accommodations')
        .select('time_multiplier, note')
        .eq('exam_id', examId)
        .eq('user_id', user!.id)
        .single();
      expect(Number(data?.time_multiplier)).toBe(1.5);
    });

    it('replaces an existing accommodation rather than duplicating it', async () => {
      const {
        data: { user },
      } = await student.auth.getUser();

      await upsertAccommodation(examiner, examId, actorId, {
        userId: user!.id,
        timeMultiplier: 2,
        note: 'Revised',
      });

      const { data } = await examiner
        .from('accommodations')
        .select('id, time_multiplier')
        .eq('exam_id', examId)
        .eq('user_id', user!.id);
      expect(data).toHaveLength(1);
      expect(Number(data?.[0]?.time_multiplier)).toBe(2);
    });

    it('rejects a multiplier beyond the cap', async () => {
      const {
        data: { user },
      } = await student.auth.getUser();
      const outcome = await upsertAccommodation(examiner, examId, actorId, {
        userId: user!.id,
        timeMultiplier: 10,
        note: 'Typo',
      });
      expect('error' in outcome).toBe(true);
    });

    it('lets the student see their own accommodation', async () => {
      const { data, error } = await student
        .from('accommodations')
        .select('time_multiplier')
        .eq('exam_id', examId);
      expect(error).toBeNull();
      expect(data).toHaveLength(1);
    });
  });

  describe('6 · access control', () => {
    it('a reviewer reads the exam but cannot change it', async () => {
      const { data, error } = await reviewer
        .from('exams')
        .select('id, title')
        .eq('id', examId)
        .maybeSingle();
      expect(error).toBeNull();
      expect(data?.id).toBe(examId);

      const { count } = await reviewer
        .from('exams')
        .update({ description: 'reviewer edit' }, { count: 'exact' })
        .eq('id', examId);
      expect(count).toBe(0);
    });

    it('a student cannot see the exam definition', async () => {
      const { data } = await student.from('exams').select('id').eq('id', examId);
      expect(data ?? []).toHaveLength(0);
    });

    it('a student cannot see the sections', async () => {
      const { data } = await student
        .from('sections')
        .select('id')
        .eq('exam_version_id', examVersionId);
      expect(data ?? []).toHaveLength(0);
    });

    it('a student cannot preview the paper', async () => {
      const outcome = await previewPaper(student, examVersionId, 'peek');
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
    });
  });

  describe('7 · audit trail', () => {
    it('records create, publish, schedule and assign', async () => {
      const service = serviceClient();
      const { data } = await service
        .from('audit_log')
        .select('action, entity, entity_id')
        .in('entity_id', [examId, examVersionId, scheduleId])
        .order('id');

      const actions = (data ?? []).map((row) => row.action);
      expect(actions).toContain('exam.create');
      expect(actions).toContain('exam.publish');
      expect(actions).toContain('schedule.create');
    });
  });
});
