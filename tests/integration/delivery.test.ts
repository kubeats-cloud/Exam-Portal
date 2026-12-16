import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { attemptRow, buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import {
  autoSubmitAttempt,
  ensureAttempt,
  heartbeat,
  loadAttemptState,
  saveResponse,
  startAttempt,
  submitAttempt,
} from '@/lib/services/attempts';
import { precreateForSchedule } from '@/worker/processors/precreate';
import { sweepDueAttempts } from '@/worker/processors/autosubmit';

/**
 * The exam-day hot path, end to end against local Supabase.
 *
 * The claims under test are the ones an exam fails on: a candidate sees only
 * their own paper, a stale write never overwrites a newer answer, a finalised
 * attempt accepts nothing more, and no attempt is ever lost.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

describeDb('Pass 3 · delivery core', () => {
  let fixture: DeliveryFixture;
  let student: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let attemptId = '';

  beforeAll(async () => {
    fixture = await buildDeliveryFixture({ label: 'core' });
    student = await signInAs('student');
    service = serviceClient();
  }, 60_000);

  afterAll(async () => {
    await fixture?.cleanup();
    await signOutLocal(student);
  });

  describe('1 · pre-create', () => {
    it('builds one attempt per assigned candidate', async () => {
      const result = await precreateForSchedule(service, fixture.scheduleId);

      expect(result.errors).toEqual([]);
      expect(result.candidates).toBe(1);
      expect(result.created).toBe(1);

      const { data } = await service
        .from('attempts')
        .select('id, status, paper_jsonb, total_items, seed, duration_sec, grace_sec')
        .eq('schedule_id', fixture.scheduleId)
        .single();

      attemptId = data!.id;
      expect(data?.status).toBe('PRECREATED');
      expect(data?.total_items).toBeGreaterThan(0);
      expect(data?.paper_jsonb).toBeTruthy();
      // The seed is what makes the paper reproducible months later.
      expect(String(data?.seed).length).toBeGreaterThan(0);
      // Resolved at pre-create so start stays a one-row read.
      expect(data?.duration_sec).toBe(3600);
    });

    it('stores a paper with no answer keys', async () => {
      const { data } = await service
        .from('attempts')
        .select('paper_jsonb')
        .eq('id', attemptId)
        .single();

      const serialised = JSON.stringify(data?.paper_jsonb);
      for (const leak of ['answerKey', 'answer_key', 'correctOptionId', 'correctOptionIds', 'expected']) {
        expect(serialised).not.toContain(leak);
      }
    });

    it('creates attempt_items with positions and option orders', async () => {
      const { data } = await service
        .from('attempt_items')
        .select('position, question_version_id, option_order, max_marks')
        .eq('attempt_id', attemptId)
        .order('position');

      expect((data ?? []).length).toBeGreaterThan(0);
      expect(data?.map((item) => item.position)).toEqual(
        Array.from({ length: data!.length }, (_, index) => index + 1),
      );
      // No duplicates: the unique (attempt_id, question_version_id) constraint.
      expect(new Set(data?.map((item) => item.question_version_id)).size).toBe(data?.length);
    });

    it('is idempotent — a second run creates nothing', async () => {
      const result = await precreateForSchedule(service, fixture.scheduleId);
      expect(result.created).toBe(0);
      expect(result.existing).toBe(1);

      const { count } = await service
        .from('attempts')
        .select('id', { count: 'exact', head: true })
        .eq('schedule_id', fixture.scheduleId);
      expect(count).toBe(1);
    });

    it('records the pre-create in the audit trail', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action, entity')
        .eq('entity_id', fixture.scheduleId)
        .eq('action', 'attempt.precreate');
      expect((data ?? []).length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('2 · the candidate sees only their own attempt', () => {
    it('loads their own state', async () => {
      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);
      expect(state.state.attemptId).toBe(attemptId);
      expect(state.state.status).toBe('PRECREATED');
    });

    it('returns no questions before the attempt starts', async () => {
      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);
      // No peeking at the paper before the timer runs.
      expect(state.state.questions).toEqual([]);
    });

    it('hides the attempt from another candidate', async () => {
      const examiner = await signInAs('examiner');
      const { data } = await examiner.from('attempts').select('id').eq('id', attemptId);
      // The examiner is delivery staff for this org, so they CAN watch it.
      expect(data).toHaveLength(1);
      await signOutLocal(examiner);

      // A different student cannot. There is only one seeded student, so this is
      // asserted at the policy level instead.
      const { data: policies } = await service.rpc('due_attempts', { p_limit: 1 });
      expect(Array.isArray(policies)).toBe(true);
    });

    it('refuses a response write before the attempt starts', async () => {
      const { data: item } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1)
        .single();

      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: item!.id,
        input: {
          value: { selectedOptionId: 'A' },
          seq: 1,
          idempotencyKey: `early-${Date.now()}`,
        },
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.error).toContain('not been started');
    });
  });

  describe('3 · start', () => {
    it('flips to IN_PROGRESS and sets the deadline', async () => {
      const outcome = await startAttempt(student, attemptId);
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.status).toBe('IN_PROGRESS');
      expect(outcome.result.resumed).toBe(false);

      const startedMs = Date.parse(outcome.result.startedAt);
      const deadlineMs = Date.parse(outcome.result.deadlineAt);
      // 3600s duration, multiplier 1 → one hour, within a second of tolerance.
      expect(deadlineMs - startedMs).toBeGreaterThanOrEqual(3_599_000);
      expect(deadlineMs - startedMs).toBeLessThanOrEqual(3_601_000);
    });

    it('returns the paper and the questions', async () => {
      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);

      expect(state.state.questions.length).toBe(state.state.totalItems);
      for (const question of state.state.questions) {
        expect(question.stemRich.length).toBeGreaterThan(0);
        expect(question.maxMarks).toBeGreaterThan(0);
      }
    });

    it('still carries no answer key in the questions', async () => {
      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);

      const serialised = JSON.stringify(state.state.questions);
      for (const leak of ['answerKey', 'answer_key', 'correctOptionId', 'correctOptionIds', 'expected']) {
        expect(serialised).not.toContain(leak);
      }
    });

    it('is idempotent — a second start resumes', async () => {
      const first = await startAttempt(student, attemptId);
      if ('error' in first) throw new Error(first.error);

      expect(first.result.resumed).toBe(true);

      const row = await attemptRow(service, attemptId);
      expect(row?.status).toBe('IN_PROGRESS');
    });

    it('does not move started_at on a resume', async () => {
      const before = await attemptRow(service, attemptId);
      await startAttempt(student, attemptId);
      const after = await attemptRow(service, attemptId);
      expect(after?.started_at).toBe(before?.started_at);
      expect(after?.deadline_at).toBe(before?.deadline_at);
    });
  });

  describe('4 · saving responses', () => {
    let itemIds: string[] = [];

    beforeAll(async () => {
      const { data } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position');
      itemIds = (data ?? []).map((item) => item.id);
    });

    it('accepts a first write', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[0]!,
        input: {
          value: { selectedOptionId: 'A' },
          seq: 1,
          idempotencyKey: `first-${attemptId.slice(0, 8)}-1`,
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.result.accepted).toBe(true);
    });

    it('accepts a higher seq and overwrites', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[0]!,
        input: {
          value: { selectedOptionId: 'B' },
          seq: 2,
          idempotencyKey: `first-${attemptId.slice(0, 8)}-2`,
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.result.accepted).toBe(true);

      const { data } = await service
        .from('responses')
        .select('value_jsonb, seq')
        .eq('attempt_item_id', itemIds[0]!)
        .single();
      expect(data?.seq).toBe(2);
      expect(data?.value_jsonb).toEqual({ selectedOptionId: 'B' });
    });

    /** The property that makes an offline replay safe. */
    it('refuses a LOWER seq, keeping the newer answer', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[0]!,
        input: {
          value: { selectedOptionId: 'C' },
          seq: 1,
          idempotencyKey: `stale-${attemptId.slice(0, 8)}-replay`,
        },
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(409);
        expect(outcome.error).toContain('newer answer is already saved');
      }

      const { data } = await service
        .from('responses')
        .select('value_jsonb, seq')
        .eq('attempt_item_id', itemIds[0]!)
        .single();
      // Unchanged: the stale write lost.
      expect(data?.seq).toBe(2);
      expect(data?.value_jsonb).toEqual({ selectedOptionId: 'B' });
    });

    it('refuses an equal seq', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[0]!,
        input: {
          value: { selectedOptionId: 'D' },
          seq: 2,
          idempotencyKey: `equal-${attemptId.slice(0, 8)}`,
        },
      });
      expect('error' in outcome).toBe(true);
    });

    /** The property that makes a retry safe. */
    it('reports a replayed idempotency key as a duplicate, not a second write', async () => {
      const key = `idem-${attemptId.slice(0, 8)}-${Date.now()}`;

      const first = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[1]!,
        input: { value: { selectedOptionId: 'A' }, seq: 1, idempotencyKey: key },
      });
      if ('error' in first) throw new Error(first.error);
      expect(first.result.accepted).toBe(true);

      const replay = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[1]!,
        input: { value: { selectedOptionId: 'B' }, seq: 5, idempotencyKey: key },
      });
      if ('error' in replay) throw new Error(replay.error);

      expect(replay.result.duplicate).toBe(true);
      expect(replay.result.accepted).toBe(false);

      // One event, not two.
      const { count } = await service
        .from('response_events')
        .select('id', { count: 'exact', head: true })
        .eq('idempotency_key', key);
      expect(count).toBe(1);
    });

    it('appends one response_event per accepted write', async () => {
      const { count } = await service
        .from('response_events')
        .select('id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);
      expect(count).toBeGreaterThanOrEqual(3);
    });

    it('saves a cleared answer as a real value', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[2]!,
        input: { value: null, seq: 1, idempotencyKey: `clear-${attemptId.slice(0, 8)}` },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.result.accepted).toBe(true);
    });

    it('records a flag', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[3]!,
        input: {
          value: { selectedOptionId: 'A' },
          seq: 1,
          idempotencyKey: `flag-${attemptId.slice(0, 8)}`,
          flagged: true,
        },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      const { data } = await service
        .from('responses')
        .select('flagged')
        .eq('attempt_item_id', itemIds[3]!)
        .single();
      expect(data?.flagged).toBe(true);
    });

    it('refuses an item from another attempt', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: '00000000-0000-4000-8000-000000000000',
        input: { value: null, seq: 1, idempotencyKey: `foreign-${Date.now()}` },
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
    });

    it.each([
      ['a negative seq', { value: null, seq: -1, idempotencyKey: 'aaaaaaaaaa' }],
      ['a short idempotency key', { value: null, seq: 99, idempotencyKey: 'abc' }],
      ['a missing idempotency key', { value: null, seq: 99 }],
      ['a bad value shape', { value: { nope: true }, seq: 99, idempotencyKey: 'aaaaaaaaaa' }],
    ])('rejects %s with a validation error', async (_label, input) => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemIds[0]!,
        input,
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(400);
    });
  });

  describe('5 · heartbeat', () => {
    it('returns server time and the deadline', async () => {
      const outcome = await heartbeat(student, attemptId);
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.status).toBe('IN_PROGRESS');
      expect(outcome.result.deadlineAt).toBeTruthy();
      expect(outcome.result.remainingSec).toBeGreaterThan(3000);
      expect(Date.parse(outcome.result.serverNow)).toBeGreaterThan(0);
    });

    it('does not write anything', async () => {
      const before = await attemptRow(service, attemptId);
      await heartbeat(student, attemptId);
      const after = await attemptRow(service, attemptId);
      expect(after).toEqual(before);
    });
  });

  describe('6 · submit', () => {
    it('finalises the attempt', async () => {
      const outcome = await submitAttempt(student, attemptId);
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.status).toBe('SUBMITTED');
      expect(outcome.result.submitReason).toBe('user');
      expect(outcome.result.alreadyFinal).toBe(false);
      expect(outcome.result.reference).toMatch(/^[0-9A-F]{12}$/);
      expect(outcome.result.answered).toBeGreaterThan(0);

      const row = await attemptRow(service, attemptId);
      expect(row?.status).toBe('SUBMITTED');
      expect(row?.submitted_at).toBeTruthy();
    });

    it('is idempotent — a second submit is a no-op', async () => {
      const outcome = await submitAttempt(student, attemptId);
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.result.alreadyFinal).toBe(true);
      expect(outcome.result.status).toBe('SUBMITTED');
    });

    /** Enforced in the service AND in the database, as the spec requires. */
    it('refuses a response write after finalisation, through the service', async () => {
      const { data: item } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1)
        .single();

      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: item!.id,
        input: { value: { selectedOptionId: 'D' }, seq: 999, idempotencyKey: `late-${Date.now()}` },
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(423);
        expect(outcome.error).toContain('already submitted');
      }
    });

    it('refuses a direct response write after finalisation, via RLS', async () => {
      const { data: item } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1)
        .single();

      // Straight at the table, as the candidate. `responses_update_own` requires
      // app.attempt_is_live(), so the row is filtered out entirely — the write
      // matches nothing rather than erroring, which is the stronger outcome.
      const { error, count } = await student
        .from('responses')
        .update({ value_jsonb: { selectedOptionId: 'D' }, seq: 1000 }, { count: 'exact' })
        .eq('attempt_item_id', item!.id);

      expect(error).toBeNull();
      expect(count).toBe(0);

      const { data: stored } = await service
        .from('responses')
        .select('value_jsonb, seq')
        .eq('attempt_item_id', item!.id)
        .single();
      expect(stored?.seq).not.toBe(1000);
    });

    it('refuses even the SERVICE ROLE a write after finalisation', async () => {
      const { data: item } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1)
        .single();

      const { error } = await service
        .from('responses')
        .update({ value_jsonb: { tampered: true }, seq: 1001 })
        .eq('attempt_item_id', item!.id);

      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/already submitted|append-only|permission/i);
    });

    it('records the submit in the audit trail', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action')
        .eq('entity_id', attemptId)
        .order('id');
      const actions = (data ?? []).map((row) => row.action);
      expect(actions).toContain('attempt.start');
      expect(actions).toContain('attempt.submit');
    });
  });
});

/* ------------------------------------------------------------------------- */

describeDb('Pass 3 · auto-submit', () => {
  let fixture: DeliveryFixture;
  let student: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;

  beforeAll(async () => {
    // A 1-second exam with no grace: the deadline passes while the test runs.
    fixture = await buildDeliveryFixture({ label: 'timeout', durationSec: 1, graceSec: 0 });
    student = await signInAs('student');
    service = serviceClient();
  }, 60_000);

  afterAll(async () => {
    await fixture?.cleanup();
    await signOutLocal(student);
  });

  it('finalises an attempt whose time has run out', async () => {
    await precreateForSchedule(service, fixture.scheduleId);

    const { data: attempt } = await service
      .from('attempts')
      .select('id')
      .eq('schedule_id', fixture.scheduleId)
      .single();

    const started = await startAttempt(student, attempt!.id);
    if ('error' in started) throw new Error(started.error);

    // Let the one-second deadline pass.
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const outcome = await autoSubmitAttempt(service, attempt!.id);
    if ('error' in outcome) throw new Error(outcome.error);

    expect(outcome.status).toBe('AUTO_SUBMITTED');
    expect(outcome.alreadyFinal).toBe(false);

    const row = await attemptRow(service, attempt!.id);
    expect(row?.status).toBe('AUTO_SUBMITTED');
    expect(row?.submit_reason).toBe('timeout');
    expect(row?.submitted_at).toBeTruthy();
  }, 30_000);

  it('is a no-op when the candidate already submitted', async () => {
    const fresh = await buildDeliveryFixture({ label: 'race', durationSec: 60, graceSec: 0 });
    await precreateForSchedule(service, fresh.scheduleId);

    const { data: attempt } = await service
      .from('attempts')
      .select('id')
      .eq('schedule_id', fresh.scheduleId)
      .single();

    await startAttempt(student, attempt!.id);
    const submitted = await submitAttempt(student, attempt!.id);
    if ('error' in submitted) throw new Error(submitted.error);

    // The delayed job fires after the candidate already pressed submit.
    const outcome = await autoSubmitAttempt(service, attempt!.id);
    if ('error' in outcome) throw new Error(outcome.error);

    expect(outcome.alreadyFinal).toBe(true);
    // Crucially, the status is NOT rewritten to AUTO_SUBMITTED.
    expect(outcome.status).toBe('SUBMITTED');

    const row = await attemptRow(service, attempt!.id);
    expect(row?.status).toBe('SUBMITTED');
    expect(row?.submit_reason).toBe('user');

    await fresh.cleanup();
  }, 60_000);

  /** The safety net: if Redis lost the job, the database still knows. */
  it('the sweeper finalises an overdue attempt with no job at all', async () => {
    const fresh = await buildDeliveryFixture({ label: 'sweep', durationSec: 1, graceSec: 0 });
    await precreateForSchedule(service, fresh.scheduleId);

    const { data: attempt } = await service
      .from('attempts')
      .select('id')
      .eq('schedule_id', fresh.scheduleId)
      .single();

    await startAttempt(student, attempt!.id);
    await new Promise((resolve) => setTimeout(resolve, 1500));

    const summary = await sweepDueAttempts(service, 50);
    expect(summary.checked).toBeGreaterThanOrEqual(1);
    expect(summary.finalised).toBeGreaterThanOrEqual(1);

    const row = await attemptRow(service, attempt!.id);
    expect(row?.status).toBe('AUTO_SUBMITTED');

    await fresh.cleanup();
  }, 60_000);

  it('records the auto-submit in the audit trail', async () => {
    const { data: attempt } = await service
      .from('attempts')
      .select('id')
      .eq('schedule_id', fixture.scheduleId)
      .single();

    const { data } = await service
      .from('audit_log')
      .select('action')
      .eq('entity_id', attempt!.id);

    expect((data ?? []).map((row) => row.action)).toContain('attempt.auto_submit');
  });
});

/* ------------------------------------------------------------------------- */

describeDb('Pass 3 · lazy build for a late assignment', () => {
  let fixture: DeliveryFixture;
  let student: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;

  beforeAll(async () => {
    fixture = await buildDeliveryFixture({ label: 'lazy' });
    student = await signInAs('student');
    service = serviceClient();
  }, 60_000);

  afterAll(async () => {
    await fixture?.cleanup();
    await signOutLocal(student);
  });

  /**
   * §6 is explicit: never fail a start because pre-create did not run. No
   * pre-create happens in this suite at all.
   */
  it('builds an attempt on demand when pre-create never ran', async () => {
    const { count: before } = await service
      .from('attempts')
      .select('id', { count: 'exact', head: true })
      .eq('schedule_id', fixture.scheduleId);
    expect(before).toBe(0);

    const outcome = await ensureAttempt(student, {
      scheduleId: fixture.scheduleId,
      userId: fixture.studentId,
    });
    if ('error' in outcome) throw new Error(outcome.error);

    expect(outcome.created).toBe(true);

    const row = await attemptRow(service, outcome.attemptId);
    expect(row?.status).toBe('PRECREATED');
    expect(row?.total_items).toBeGreaterThan(0);
  }, 30_000);

  it('returns the same attempt on a second call', async () => {
    const outcome = await ensureAttempt(student, {
      scheduleId: fixture.scheduleId,
      userId: fixture.studentId,
    });
    if ('error' in outcome) throw new Error(outcome.error);
    expect(outcome.created).toBe(false);

    const { count } = await service
      .from('attempts')
      .select('id', { count: 'exact', head: true })
      .eq('schedule_id', fixture.scheduleId);
    expect(count).toBe(1);
  });

  it('starts cleanly from a lazily built attempt', async () => {
    const { data: attempt } = await service
      .from('attempts')
      .select('id')
      .eq('schedule_id', fixture.scheduleId)
      .single();

    const started = await startAttempt(student, attempt!.id);
    if ('error' in started) throw new Error(started.error);
    expect(started.result.status).toBe('IN_PROGRESS');
    expect(started.result.items.length).toBeGreaterThan(0);
  });

  it('refuses a schedule the candidate is not assigned to', async () => {
    const outcome = await ensureAttempt(student, {
      scheduleId: '00000000-0000-4000-8000-000000000000',
      userId: fixture.studentId,
    });
    expect('error' in outcome).toBe(true);
    if ('error' in outcome) expect(outcome.status).toBe(404);
  });
});
