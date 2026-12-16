import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { createClient } from '@supabase/supabase-js';
import {
  ANON_KEY,
  DOMAIN,
  hasLocalSupabase,
  PASSWORD,
  serviceClient,
  signInAs,
  signOutLocal,
  SUPABASE_URL,
} from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import {
  loadAttemptQuestions,
  saveResponse,
  startAttempt,
  submitAttempt,
} from '@/lib/services/attempts';
import { gradeAttemptById, loadGradingInputs } from '@/lib/services/grading';
import {
  listMyResults,
  loadAttemptResult,
  loadAttemptReview,
  releaseScheduleResults,
  scheduleResultsSummary,
} from '@/lib/services/results';
import { deliverResultEmail } from '@/lib/services/results/delivery';
import { computeScheduleAnalytics, refreshScheduleAnalytics } from '@/lib/services/analytics';
import { createCatcherProvider } from '@/lib/services/email/providers/catcher';
import { gradeAttempt, isOk } from '@/lib/engine';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Pass 4 — grading, release and results delivery, against local Supabase.
 *
 * The claims under test are the ones an examination board would ask about:
 *
 *   * marks match what the pure engine says, to the thousandth;
 *   * a result is INVISIBLE before release — not hidden by the UI, refused by
 *     the database, to the candidate who owns it;
 *   * re-running grading changes nothing;
 *   * a candidate cannot be emailed twice about the same result;
 *   * answer keys stay unreadable until the exam opts in AND nobody is still
 *     sitting.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** Signs in a client and answers a paper deliberately: some right, some wrong, some blank. */
async function answerPaper(
  student: SupabaseClient<Database>,
  examiner: SupabaseClient<Database>,
  service: SupabaseClient<Database>,
  attemptId: string,
) {
  const loaded = await loadAttemptQuestions(student, attemptId);
  if ('error' in loaded) throw new Error(`questions: ${loaded.error}`);

  const { data: items } = await service
    .from('attempt_items')
    .select('id, position, question_version_id')
    .eq('attempt_id', attemptId)
    .order('position');

  const answers: Array<{ position: number; intent: 'correct' | 'wrong' | 'blank' }> = [];

  for (const question of loaded.questions) {
    const item = (items ?? []).find((row) => row.id === question.attemptItemId);
    if (!item) continue;

    // Every third question is left blank, so unanswered items are exercised too.
    if (question.position % 3 === 0) {
      answers.push({ position: question.position, intent: 'blank' });
      continue;
    }

    // The key is read as the EXAMINER, through the one audited path. The test
    // needs to know the right answer; the candidate's client never does.
    const { data: key, error } = await examiner.rpc('get_answer_key', {
      p_question_version_id: item.question_version_id,
    });
    if (error) throw new Error(`answer key: ${error.message}`);

    const correct = question.position % 2 === 1;
    const options = ((question.payload as { options?: Array<{ id: string }> }).options ?? []).map(
      (option) => option.id,
    );

    let value: unknown = null;

    if (question.type === 'mcq_multi') {
      const ids = (key as { correctOptionIds?: string[] }).correctOptionIds ?? [];
      value = correct
        ? { selectedOptionIds: ids }
        : { selectedOptionIds: options.filter((id) => !ids.includes(id)).slice(0, 1) };
    } else if (question.type === 'numeric') {
      const expected = (key as { expected?: number }).expected ?? 0;
      value = { value: correct ? expected : expected + 10_000 };
    } else {
      const id = (key as { correctOptionId?: string }).correctOptionId ?? options[0];
      value = correct
        ? { selectedOptionId: id }
        : { selectedOptionId: options.find((option) => option !== id) ?? id };
    }

    const saved = await saveResponse(student, {
      attemptId,
      attemptItemId: question.attemptItemId,
      input: {
        value,
        seq: 1,
        idempotencyKey: `grade-test-${attemptId}-${question.position}`,
        visited: true,
      },
    });
    if ('error' in saved) throw new Error(`save: ${saved.error}`);

    answers.push({ position: question.position, intent: correct ? 'correct' : 'wrong' });
  }

  return answers;
}

describeDb('Pass 4 · grading + results', () => {
  let fixture: DeliveryFixture;
  let student: SupabaseClient<Database>;
  let examiner: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let attemptId = '';
  /** The engine's own verdict, recomputed independently of what was stored. */
  let expectedTotal = 0;
  let expectedMax = 0;

  beforeAll(async () => {
    fixture = await buildDeliveryFixture({
      label: 'grading',
      questionCount: 8,
      // Default policy: hold until the window closes. The window stays open for
      // this whole suite, so "held" is the natural state until we release.
      closesInMs: 4 * 3_600_000,
    });

    student = await signInAs('student');
    examiner = await signInAs('examiner');
    service = serviceClient();

    const ensured = await service
      .from('attempts')
      .select('id')
      .eq('schedule_id', fixture.scheduleId)
      .maybeSingle();

    if (ensured.data) {
      attemptId = ensured.data.id;
    } else {
      // No pre-create ran in this suite; build through the lazy path.
      const { ensureAttempt } = await import('@/lib/services/attempts');
      const built = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in built) throw new Error(`ensure: ${built.error}`);
      attemptId = built.attemptId;
    }

    const started = await startAttempt(student, attemptId);
    if ('error' in started) throw new Error(`start: ${started.error}`);

    await answerPaper(student, examiner, service, attemptId);

    const submitted = await submitAttempt(student, attemptId);
    if ('error' in submitted) throw new Error(`submit: ${submitted.error}`);
  }, 120_000);

  afterAll(async () => {
    await fixture?.cleanup();
    await signOutLocal(student);
    await signOutLocal(examiner);
  });

  /* ======================================================================= */
  describe('1 · auto-grading', () => {
    it('grades every item of a submitted attempt', async () => {
      const outcome = await gradeAttemptById(service, attemptId);
      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;

      expect(outcome.outcome.items).toBeGreaterThan(0);
      expect(outcome.outcome.regraded).toBe(false);

      const { count } = await service
        .from('grades')
        .select('attempt_item_id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);

      expect(count).toBe(outcome.outcome.items);
    });

    it('agrees with the pure engine, to the thousandth', async () => {
      // Recompute independently from the same inputs and compare. This is the
      // assertion that matters: the stored mark IS lib/engine's mark, not a
      // second implementation that happens to agree today.
      const inputs = await loadGradingInputs(service, attemptId);
      expect('error' in inputs ? inputs.error : null).toBeNull();
      if ('error' in inputs) return;

      const recomputed = gradeAttempt({ items: inputs.items, sections: inputs.sections });
      expect(isOk(recomputed)).toBe(true);
      if (!isOk(recomputed)) return;

      expectedTotal = recomputed.value.total;
      expectedMax = recomputed.value.maxTotal;

      const { data: result } = await service
        .from('results')
        .select('total, max_total, item_count, answered, correct, unanswered, engine_version')
        .eq('attempt_id', attemptId)
        .single();

      expect(Number(result!.total)).toBe(recomputed.value.total);
      expect(Number(result!.max_total)).toBe(recomputed.value.maxTotal);
      expect(result!.item_count).toBe(recomputed.value.itemCount);
      expect(result!.answered).toBe(recomputed.value.answered);
      expect(result!.correct).toBe(recomputed.value.correct);
      expect(result!.unanswered).toBe(recomputed.value.unanswered);
      expect(result!.engine_version).toBeTruthy();

      // Per-item too, not just the total: a total can be right by accident.
      const { data: grades } = await service
        .from('grades')
        .select('attempt_item_id, score, max_marks')
        .eq('attempt_id', attemptId);

      const byItem = new Map((grades ?? []).map((row) => [row.attempt_item_id, row]));
      for (const item of recomputed.value.items) {
        const stored = byItem.get(item.attemptItemId);
        expect(stored, `grade for item ${item.position}`).toBeTruthy();
        expect(Number(stored!.score)).toBe(item.score);
        expect(Number(stored!.max_marks)).toBe(item.maxMarks);
      }
    });

    it('records a section breakdown that sums to the total', async () => {
      const { data: result } = await service
        .from('results')
        .select('total, section_scores_jsonb')
        .eq('attempt_id', attemptId)
        .single();

      const sections = result!.section_scores_jsonb as Array<{ score: number; maxMarks: number }>;
      expect(sections.length).toBeGreaterThan(0);

      const summed = sections.reduce((total, section) => total + Number(section.score), 0);
      expect(Math.round(summed * 1000) / 1000).toBe(Number(result!.total));
    });

    it('keeps a rubric explaining each mark', async () => {
      const { data: grades } = await service
        .from('grades')
        .select('rubric_jsonb')
        .eq('attempt_id', attemptId);

      for (const grade of grades ?? []) {
        const rubric = grade.rubric_jsonb as {
          engineVersion?: string;
          type?: string;
          answered?: boolean;
          correct?: boolean;
        };
        expect(rubric.engineVersion).toBeTruthy();
        expect(rubric.type).toBeTruthy();
        expect(typeof rubric.answered).toBe('boolean');
        expect(typeof rubric.correct).toBe('boolean');
      }
    });

    it('is idempotent: re-running changes no mark and adds no row', async () => {
      const { count: before } = await service
        .from('grades')
        .select('attempt_item_id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);

      const again = await gradeAttemptById(service, attemptId);
      expect('error' in again ? again.error : null).toBeNull();
      if ('error' in again) return;

      // A second run is a RE-grade, and reports itself as one.
      expect(again.outcome.regraded).toBe(true);
      expect(again.outcome.total).toBe(expectedTotal);

      const { count: after } = await service
        .from('grades')
        .select('attempt_item_id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);

      expect(after).toBe(before);

      const { data: result } = await service
        .from('results')
        .select('total')
        .eq('attempt_id', attemptId)
        .single();

      // Nothing accumulated: the result row is a total, never a running sum.
      expect(Number(result!.total)).toBe(expectedTotal);
    });

    it('refuses to grade an attempt that has not been submitted', async () => {
      const second = await buildDeliveryFixture({ label: 'ungraded', questionCount: 2 });
      try {
        const { ensureAttempt } = await import('@/lib/services/attempts');
        const built = await ensureAttempt(student, {
          scheduleId: second.scheduleId,
          userId: second.studentId,
        });
        if ('error' in built) throw new Error(built.error);

        const outcome = await gradeAttemptById(service, built.attemptId);
        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.error).toMatch(/not been submitted/i);
      } finally {
        await second.cleanup();
      }
    }, 90_000);

    it('audits the result as it is generated', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action, entity, entity_id')
        .eq('entity', 'result')
        .eq('entity_id', attemptId)
        .order('id');

      const actions = (data ?? []).map((row) => row.action);
      expect(actions).toContain('result.generate');
      // The second grading run above.
      expect(actions).toContain('result.regrade');
    });
  });

  /* ======================================================================= */
  describe('2 · held until release', () => {
    it('the candidate cannot read their own result row', async () => {
      const { data, error } = await student
        .from('results')
        .select('attempt_id, total')
        .eq('attempt_id', attemptId);

      // RLS filters it out rather than erroring: it simply does not exist for them.
      expect(error).toBeNull();
      expect(data).toEqual([]);
    });

    it('the candidate cannot read their own per-item marks', async () => {
      const { data } = await student
        .from('grades')
        .select('attempt_item_id, score')
        .eq('attempt_id', attemptId);
      expect(data).toEqual([]);
    });

    it('"My results" is empty', async () => {
      const outcome = await listMyResults(student);
      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;
      expect(outcome.results.some((row) => row.attemptId === attemptId)).toBe(false);
    });

    it('the receipt says held, and carries no score field at all', async () => {
      const outcome = await loadAttemptResult(student, attemptId);
      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;

      expect(outcome.view.released).toBe(false);
      // Not "a score of null" — the field is absent from the held shape, so a
      // client bug cannot reveal one.
      expect('total' in outcome.view).toBe(false);
      if (!outcome.view.released) {
        expect(outcome.view.reference).toHaveLength(12);
        // Both are the same instant; Postgres renders the offset as +00:00.
        expect(Date.parse(outcome.view.expectedAt!)).toBe(Date.parse(fixture.closesAt));
      }
    });

    it('the answer review is refused', async () => {
      const outcome = await loadAttemptReview(student, attemptId);
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(403);
        expect(outcome.error).toMatch(/not been released/i);
      }
    });

    it('staff can see the held result, because somebody has to', async () => {
      const summary = await scheduleResultsSummary(examiner, fixture.scheduleId);
      expect('error' in summary ? summary.error : null).toBeNull();
      if ('error' in summary) return;

      expect(summary.summary.graded).toBe(1);
      expect(summary.summary.released).toBe(0);
      expect(summary.summary.held).toBe(1);
    });
  });

  /* ======================================================================= */
  describe('3 · release', () => {
    it('a staff release publishes every held result and audits it', async () => {
      const outcome = await releaseScheduleResults(examiner, fixture.scheduleId, {
        note: 'released by the integration suite',
        sendEmail: false,
      });

      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;

      expect(outcome.outcome.released).toBe(1);
      expect(outcome.outcome.releasedAt).toBeTruthy();

      const { data: audit } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('entity', 'schedule')
        .eq('entity_id', fixture.scheduleId)
        .eq('action', 'result.release');

      expect((audit ?? []).length).toBeGreaterThanOrEqual(1);
      expect(
        (audit ?? []).some(
          (row) => (row.after_jsonb as { note?: string } | null)?.note?.includes('integration'),
        ),
      ).toBe(true);
    });

    it('the candidate now sees their score', async () => {
      const outcome = await loadAttemptResult(student, attemptId);
      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;
      expect(outcome.view.released).toBe(true);
      if (outcome.view.released) {
        expect(outcome.view.total).toBe(expectedTotal);
        expect(outcome.view.maxTotal).toBe(expectedMax);
        expect(outcome.view.sections.length).toBeGreaterThan(0);
      }
    });

    it('"My results" now lists it, with the exam title', async () => {
      const outcome = await listMyResults(student);
      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;

      const row = outcome.results.find((result) => result.attemptId === attemptId);
      expect(row).toBeTruthy();
      expect(row!.total).toBe(expectedTotal);
      // A candidate cannot read `exams`; the title comes through get_my_results().
      expect(row!.examTitle).toContain('grading exam');
    });

    it('the per-item marks become readable too', async () => {
      const { data } = await student
        .from('grades')
        .select('attempt_item_id, score')
        .eq('attempt_id', attemptId);
      expect((data ?? []).length).toBeGreaterThan(0);
    });

    it('releasing again is a harmless no-op', async () => {
      const { data: before } = await service
        .from('results')
        .select('released_at')
        .eq('attempt_id', attemptId)
        .single();

      const outcome = await releaseScheduleResults(examiner, fixture.scheduleId, {
        sendEmail: false,
      });
      expect('error' in outcome ? outcome.error : null).toBeNull();
      if ('error' in outcome) return;
      expect(outcome.outcome.released).toBe(0);

      const { data: after } = await service
        .from('results')
        .select('released_at')
        .eq('attempt_id', attemptId)
        .single();

      // The original timestamp survives: "when did this cohort learn its marks"
      // must stay true.
      expect(after!.released_at).toBe(before!.released_at);
    });

    it('an attempt with saved answers can still be deleted, cascade and all', async () => {
      /**
       * Pass 3 carry-over, fixed in 0007 §18. The finalise guard fires on the
       * cascade DELETE onto `responses`, looks up an attempt the same statement
       * has already removed, and aborted with "attempt … does not exist" — so
       * any attempt with a single saved answer was undeletable by anyone,
       * service_role included, and with it the schedule, the exam and the org.
       *
       * Deleting an attempt wholesale and editing a submitted paper's answers
       * are different acts; only the second is what the guard exists to stop.
       */
      const removable = await buildDeliveryFixture({ label: 'erasable', questionCount: 2 });
      try {
        const { ensureAttempt } = await import('@/lib/services/attempts');
        const built = await ensureAttempt(student, {
          scheduleId: removable.scheduleId,
          userId: removable.studentId,
        });
        if ('error' in built) throw new Error(built.error);
        await startAttempt(student, built.attemptId);
        await answerPaper(student, examiner, service, built.attemptId);
        await submitAttempt(student, built.attemptId);
        await gradeAttemptById(service, built.attemptId);

        /**
         * Tampering with a submitted paper's answers is still refused, twice
         * over: `service_role` has no DELETE grant on `responses` at all (that
         * is the error seen here), and behind the grant the finalise trigger
         * rejects a targeted delete whose attempt is still present — which is
         * what a direct superuser connection runs into.
         */
        const tamper = await service
          .from('responses')
          .delete()
          .eq('attempt_id', built.attemptId);
        expect(tamper.error).toBeTruthy();
        expect(tamper.error!.message).toMatch(/permission denied|already submitted/i);

        // Removing the sitting entirely is allowed, and takes everything with it.
        const { error } = await service.from('attempts').delete().eq('id', built.attemptId);
        expect(error).toBeNull();

        const { data: gone } = await service
          .from('results')
          .select('attempt_id')
          .eq('attempt_id', built.attemptId);
        expect(gone).toEqual([]);
      } finally {
        await removable.cleanup();
      }
    }, 90_000);

    it('a released result cannot be un-released, even by service_role', async () => {
      const { error } = await service
        .from('results')
        .update({ released_at: null })
        .eq('attempt_id', attemptId);

      expect(error).toBeTruthy();
      expect(error!.message).toMatch(/cannot be un-released/i);
    });

    it('a candidate cannot release anything', async () => {
      const { error } = await student.rpc('release_schedule_results', {
        p_schedule_id: fixture.scheduleId,
        p_trigger: 'manual',
      });
      expect(error).toBeTruthy();
      expect(error!.message).toMatch(/do not permit|not permit/i);
    });

    it('a candidate cannot claim the system triggers', async () => {
      const { error } = await examiner.rpc('release_schedule_results', {
        p_schedule_id: fixture.scheduleId,
        p_trigger: 'window_close',
      });
      expect(error).toBeTruthy();
      expect(error!.message).toMatch(/only the system/i);
    });
  });

  /* ======================================================================= */
  describe('4 · answer keys stay confidential', () => {
    it('the grading inputs RPC refuses a signed-in caller', async () => {
      // The one path to a delivered paper's answer keys. Granted to service_role
      // alone, so an examiner is refused outright — the key read a staff member
      // IS allowed is the audited get_answer_key(), per question, not a whole
      // paper's worth in one call.
      for (const client of [student, examiner]) {
        const { error } = await client.rpc('get_attempt_grading_inputs', {
          p_attempt_id: attemptId,
        });
        expect(error).toBeTruthy();
        expect(error!.message).toMatch(/grading worker only|permission denied/i);
      }
    });

    it('the worker-only RPCs are unreachable from a signed-in session', async () => {
      /**
       * Supabase's default privileges grant EXECUTE on every new function in
       * `public` to anon and authenticated BY NAME, so `revoke … from public`
       * does not make a function worker-only. Migration 0007 §17 revokes the
       * named grants; this is the assertion that keeps it that way.
       */
      const calls: Array<[string, Record<string, unknown>]> = [
        ['apply_attempt_grade', { p_attempt_id: attemptId, p_items: [], p_result: {} }],
        ['due_result_releases', { p_limit: 10 }],
        ['pending_result_emails', { p_limit: 10 }],
        ['claim_result_email', { p_attempt_id: attemptId, p_recipient: 'x@test.local' }],
        ['mark_result_email', { p_attempt_id: attemptId, p_status: 'sent' }],
        ['release_failed_result_email', { p_attempt_id: attemptId }],
        [
          'upsert_schedule_analytics',
          { p_schedule_id: fixture.scheduleId, p_kind: 'score_distribution', p_status: 'ready' },
        ],
        // Pass 3 carry-over: every overdue attempt in every org.
        ['due_attempts', { p_limit: 10 }],
      ];

      for (const [name, args] of calls) {
        const { error } = await examiner.rpc(name as never, args as never);
        expect(error, `${name} must be refused`).toBeTruthy();
        expect(error!.message, name).toMatch(/permission denied|worker only/i);
      }
    });

    it('no RPC in this system is reachable without a session', async () => {
      /**
       * The serious case this guards is `finalize_attempt`. Without an
       * `auth.uid()` its ownership check is skipped BY DESIGN — that is how the
       * worker auto-submits — so an anon grant meant anyone could submit a
       * candidate's exam mid-sitting. `current_user` could not catch it: inside
       * a SECURITY DEFINER function it is the owner, not the caller.
       */
      const { anonClient } = await import('./helpers');
      const anon = anonClient();

      const calls: Array<[string, Record<string, unknown>]> = [
        ['finalize_attempt', { p_attempt_id: attemptId, p_reason: 'timeout' }],
        ['start_attempt', { p_attempt_id: attemptId, p_allowance_sec: 60 }],
        ['get_attempt_questions', { p_attempt_id: attemptId }],
        ['get_attempt_review', { p_attempt_id: attemptId }],
        ['get_my_results', {}],
        ['release_schedule_results', { p_schedule_id: fixture.scheduleId }],
        ['get_answer_key', { p_question_version_id: attemptId }],
      ];

      for (const [name, args] of calls) {
        const { error } = await anon.rpc(name as never, args as never);
        expect(error, `${name} must be refused to anon`).toBeTruthy();
        expect(error!.message, name).toMatch(/permission denied/i);
      }

      // And the attempt is still exactly as the candidate left it.
      const { data: attempt } = await service
        .from('attempts')
        .select('status, submit_reason')
        .eq('id', attemptId)
        .single();
      expect(attempt!.status).toBe('SUBMITTED');
      expect(attempt!.submit_reason).toBe('user');
    });

    it('the review is still refused: this exam does not publish answers', async () => {
      // Released, but `showCorrectAnswers` is false — the default.
      const outcome = await loadAttemptReview(student, attemptId);
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.error).toMatch(/not available/i);
    });

    it('publishes the review once the exam opts in and nobody is still sitting', async () => {
      /**
       * `manual`, not `instant`. Pass 2's publish validation already refuses
       * `showCorrectAnswers` with an `immediate` policy — "candidates still
       * sitting the exam would receive them" — which is the same concern this
       * pass enforces again at read time. The two layers agree, so an exam that
       * publishes answers must hold them for a release.
       */
      const open = await buildDeliveryFixture({
        label: 'review',
        questionCount: 3,
        showCorrectAnswers: true,
        releasePolicy: 'manual',
      });

      try {
        const { ensureAttempt } = await import('@/lib/services/attempts');
        const built = await ensureAttempt(student, {
          scheduleId: open.scheduleId,
          userId: open.studentId,
        });
        if ('error' in built) throw new Error(built.error);

        const started = await startAttempt(student, built.attemptId);
        if ('error' in started) throw new Error(started.error);

        await answerPaper(student, examiner, service, built.attemptId);
        const submitted = await submitAttempt(student, built.attemptId);
        if ('error' in submitted) throw new Error(submitted.error);

        // A 'manual' exam holds at grading time, by policy.
        const graded = await gradeAttemptById(service, built.attemptId);
        expect('error' in graded ? graded.error : null).toBeNull();
        if ('error' in graded) return;
        expect(graded.outcome.released).toBe(false);

        const released = await releaseScheduleResults(examiner, open.scheduleId, {
          sendEmail: false,
        });
        expect('error' in released ? released.error : null).toBeNull();

        // The only attempt on this schedule is finalised, so nobody is sitting.
        const review = await loadAttemptReview(student, built.attemptId);
        expect('error' in review ? review.error : null).toBeNull();
        if ('error' in review) return;

        expect(review.items.length).toBeGreaterThan(0);
        expect(review.items.every((item) => item.correctAnswer !== null)).toBe(true);
        // Options are in the candidate's own order, and marks line up.
        for (const item of review.items) {
          expect(item.maxMarks).toBeGreaterThan(0);
          if (item.answered) expect(item.score).not.toBeNull();
        }
      } finally {
        await open.cleanup();
      }
    }, 120_000);

    it('withholds the review while another candidate is still sitting', async () => {
      const busy = await buildDeliveryFixture({
        label: 'stillsitting',
        questionCount: 3,
        showCorrectAnswers: true,
        releasePolicy: 'manual',
      });

      try {
        const { ensureAttempt } = await import('@/lib/services/attempts');
        const built = await ensureAttempt(student, {
          scheduleId: busy.scheduleId,
          userId: busy.studentId,
        });
        if ('error' in built) throw new Error(built.error);

        const started = await startAttempt(student, built.attemptId);
        if ('error' in started) throw new Error(started.error);
        await answerPaper(student, examiner, service, built.attemptId);
        await submitAttempt(student, built.attemptId);
        await gradeAttemptById(service, built.attemptId);
        const released = await releaseScheduleResults(examiner, busy.scheduleId, {
          sendEmail: false,
        });
        expect('error' in released ? released.error : null).toBeNull();

        // Now a second candidate who has NOT finished: the examiner's own
        // precreated attempt on the same schedule is enough.
        const { data: profile } = await examiner
          .from('profiles')
          .select('id')
          .eq('id', (await examiner.auth.getUser()).data.user!.id)
          .single();

        const { loadScheduleContext, buildAttempt } = await import(
          '@/lib/services/attempts/build'
        );
        const context = await loadScheduleContext(service, busy.scheduleId);
        if ('error' in context) throw new Error(context.error);
        const second = await buildAttempt(service, {
          context: context.context,
          userId: profile!.id,
        });
        if ('error' in second) throw new Error(second.error);

        // The score is already out; the KEY must not be.
        const result = await loadAttemptResult(student, built.attemptId);
        expect('error' in result ? result.error : null).toBeNull();
        if (!('error' in result)) {
          expect(result.view.released).toBe(true);
          if (result.view.released) expect(result.view.canReviewAnswers).toBe(false);
        }

        const review = await loadAttemptReview(student, built.attemptId);
        expect('error' in review).toBe(true);
      } finally {
        await busy.cleanup();
      }
    }, 120_000);
  });

  /* ======================================================================= */
  describe('5 · email delivery', () => {
    it('sends exactly one email per result, however many times it is asked', async () => {
      const mailbox = mkdtempSync(join(tmpdir(), 'exam-mailbox-'));
      const previous = process.env.MAILBOX_DIR;
      process.env.MAILBOX_DIR = mailbox;

      try {
        const settings = {
          provider: createCatcherProvider(),
          from: 'Exams <exams@test.local>',
          replyTo: undefined,
          institutionName: 'Test Institute',
          baseUrl: 'http://127.0.0.1:3000',
          supportEmail: undefined,
        };

        const first = await deliverResultEmail(service, attemptId, settings);
        expect(first.status).toBe('sent');
        expect(first.recipient).toContain('student@');

        // Twice, three times, from two workers — the ledger claim is the gate.
        const second = await deliverResultEmail(service, attemptId, settings);
        const third = await deliverResultEmail(service, attemptId, settings);
        expect(second.status).toBe('duplicate');
        expect(third.status).toBe('duplicate');

        const files = readdirSync(mailbox);
        expect(files).toHaveLength(1);

        const message = JSON.parse(readFileSync(join(mailbox, files[0]!), 'utf8')) as {
          subject: string;
          text: string;
          toEmail: string;
        };
        expect(message.subject).toContain('Your result');
        expect(message.toEmail).toContain('student@');
        expect(message.text).toContain(String(expectedTotal));

        const { data: ledger } = await service
          .from('result_deliveries')
          .select('status, provider, recipient')
          .eq('attempt_id', attemptId)
          .eq('channel', 'email')
          .single();

        expect(ledger!.status).toBe('sent');
        expect(ledger!.provider).toBe('catcher');
      } finally {
        if (previous === undefined) delete process.env.MAILBOX_DIR;
        else process.env.MAILBOX_DIR = previous;
      }
    });

    it('records a skip rather than retrying forever when email is switched off', async () => {
      /**
       * A production deployment with no EMAIL_PROVIDER configured must not leave
       * a `failed` claim nothing clears, nor have the sweeper re-queue an
       * impossible send every tick. It records the decision and settles.
       */
      const off = await buildDeliveryFixture({ label: 'nomail', questionCount: 2 });
      try {
        const { ensureAttempt } = await import('@/lib/services/attempts');
        const built = await ensureAttempt(student, {
          scheduleId: off.scheduleId,
          userId: off.studentId,
        });
        if ('error' in built) throw new Error(built.error);
        await startAttempt(student, built.attemptId);
        await submitAttempt(student, built.attemptId);
        await gradeAttemptById(service, built.attemptId);
        await releaseScheduleResults(examiner, off.scheduleId, { sendEmail: false });

        const { createNullProvider } = await import('@/lib/services/email');
        const outcome = await deliverResultEmail(service, built.attemptId, {
          provider: createNullProvider('switched off for this test'),
          from: 'Exams <exams@test.local>',
          replyTo: undefined,
          institutionName: 'Test Institute',
          baseUrl: 'http://127.0.0.1:3000',
          supportEmail: undefined,
        });

        expect(outcome.status).toBe('skipped');

        const { data: ledger } = await service
          .from('result_deliveries')
          .select('status, provider')
          .eq('attempt_id', built.attemptId)
          .eq('channel', 'email')
          .single();

        expect(ledger!.status).toBe('skipped');
        expect(ledger!.provider).toBe('none');

        // Claimed, so the sweeper no longer considers it pending.
        const { data: pending } = await service.rpc('pending_result_emails', { p_limit: 500 });
        expect(
          ((pending ?? []) as Array<{ attempt_id: string }>).some(
            (row) => row.attempt_id === built.attemptId,
          ),
        ).toBe(false);
      } finally {
        await off.cleanup();
      }
    }, 90_000);

    it('refuses to email a result that is not released', async () => {
      const held = await buildDeliveryFixture({ label: 'heldemail', questionCount: 2 });
      try {
        const { ensureAttempt } = await import('@/lib/services/attempts');
        const built = await ensureAttempt(student, {
          scheduleId: held.scheduleId,
          userId: held.studentId,
        });
        if ('error' in built) throw new Error(built.error);
        await startAttempt(student, built.attemptId);
        await submitAttempt(student, built.attemptId);
        await gradeAttemptById(service, built.attemptId);

        const { error } = await service.rpc('claim_result_email', {
          p_attempt_id: built.attemptId,
          p_recipient: 'nobody@test.local',
        });
        expect(error).toBeTruthy();
        expect(error!.message).toMatch(/not released/i);
      } finally {
        await held.cleanup();
      }
    }, 90_000);

    it('keeps the delivery ledger unreadable to a candidate', async () => {
      const { error } = await student.from('result_deliveries').select('attempt_id').limit(1);
      // No grant at all for `authenticated`, so this is a hard permission error.
      expect(error).toBeTruthy();
    });

    it('reports delivery stats to staff in aggregate', async () => {
      const summary = await scheduleResultsSummary(examiner, fixture.scheduleId);
      expect('error' in summary ? summary.error : null).toBeNull();
      if ('error' in summary) return;
      expect(summary.summary.emailsSent).toBe(1);
      expect(summary.summary.emailsFailed).toBe(0);
    });
  });

  /* ======================================================================= */
  describe('6 · analytics', () => {
    it('computes a distribution and a difficulty report', async () => {
      const computed = await computeScheduleAnalytics(service, fixture.scheduleId);
      expect('error' in computed ? computed.error : null).toBeNull();
      if ('error' in computed) return;

      const payload = computed.payload;
      expect(payload.sampleSize).toBe(1);
      expect(payload.scoreDistribution.count).toBe(1);
      expect(payload.scoreDistribution.mean).toBe(expectedTotal);
      expect(payload.itemDifficulty.length).toBeGreaterThan(0);

      // Each item was sat exactly once, so p is 0 or 1 and nothing else.
      for (const item of payload.itemDifficulty) {
        expect(item.seen).toBe(1);
        expect([0, 1]).toContain(item.pValue);
      }

      // The number of fully-correct items agrees with the stored result.
      const { data: result } = await service
        .from('results')
        .select('correct')
        .eq('attempt_id', attemptId)
        .single();
      expect(payload.itemDifficulty.filter((item) => item.correct === 1)).toHaveLength(
        result!.correct,
      );
    });

    it('caches both reports for staff to read', async () => {
      const refreshed = await refreshScheduleAnalytics(service, fixture.scheduleId);
      expect('error' in refreshed ? refreshed.error : null).toBeNull();

      const { data } = await examiner
        .from('schedule_analytics')
        .select('kind, status, sample_size, payload_jsonb')
        .eq('schedule_id', fixture.scheduleId);

      const kinds = (data ?? []).map((row) => row.kind).sort();
      expect(kinds).toEqual(['item_difficulty', 'score_distribution']);
      expect((data ?? []).every((row) => row.status === 'ready')).toBe(true);
    });

    it('lets a grader read the marks they exist to work with', async () => {
      /**
       * `grader` holds `app.is_results_staff()` but is NOT delivery staff, so
       * reusing Pass 3's `can_watch_attempt()` for the grades policy would have
       * given a grader a total with no way to see the per-item marks it is made
       * of. `app.can_read_grades()` is the org-scoped results-staff predicate
       * instead.
       *
       * A throwaway user is created for this rather than borrowing a seeded one:
       * every seeded staff account is already delivery staff, and the candidate
       * would pass through `grades_select_own` once the result is released — so
       * neither could tell the two predicates apart.
       */
      const { data: profile } = await examiner
        .from('profiles')
        .select('org_id')
        .eq('id', (await examiner.auth.getUser()).data.user!.id)
        .single();

      const email = `grader-${Date.now()}@${DOMAIN}`;
      const { data: created, error: createError } = await service.auth.admin.createUser({
        email,
        password: PASSWORD,
        email_confirm: true,
        user_metadata: { full_name: 'Throwaway Grader', org_id: profile!.org_id },
      });
      if (createError) throw new Error(`create grader: ${createError.message}`);
      const graderId = created.user!.id;

      try {
        await service.from('profiles').update({ status: 'active' }).eq('id', graderId);
        const { error: roleError } = await service.from('user_roles').insert({
          user_id: graderId,
          role_key: 'grader',
          scope_type: 'org',
          scope_id: profile!.org_id,
        });
        if (roleError) throw new Error(`grant grader: ${roleError.message}`);

        const grader = createClient<Database>(SUPABASE_URL, ANON_KEY, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const { error: signInError } = await grader.auth.signInWithPassword({
          email,
          password: PASSWORD,
        });
        if (signInError) throw new Error(`sign in grader: ${signInError.message}`);

        try {
          const { data: grades } = await grader
            .from('grades')
            .select('attempt_item_id, score')
            .eq('attempt_id', attemptId);
          expect((grades ?? []).length).toBeGreaterThan(0);

          const { data: results } = await grader
            .from('results')
            .select('attempt_id, total')
            .eq('attempt_id', attemptId);
          expect((results ?? []).length).toBe(1);

          // Reading marks is not releasing them.
          const { error: releaseError } = await grader.rpc('release_schedule_results', {
            p_schedule_id: fixture.scheduleId,
            p_trigger: 'manual',
          });
          expect(releaseError).toBeTruthy();
        } finally {
          await signOutLocal(grader);
        }
      } finally {
        await service.auth.admin.deleteUser(graderId);
      }
    }, 60_000);

    it('keeps analytics away from candidates', async () => {
      const { data } = await student
        .from('schedule_analytics')
        .select('kind')
        .eq('schedule_id', fixture.scheduleId);
      expect(data).toEqual([]);
    });

    it('a candidate cannot request a computation', async () => {
      const { error } = await student.rpc('request_schedule_analytics', {
        p_schedule_id: fixture.scheduleId,
      });
      expect(error).toBeTruthy();
    });
  });
});
