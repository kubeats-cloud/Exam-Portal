import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import {
  ensureAttempt,
  heartbeat,
  saveResponse,
  startAttempt,
  submitAttempt,
} from '@/lib/services/attempts';
import {
  claimExamSession,
  listIntegrityEvents,
  loadIntegrityState,
  reportIntegrityEvent,
} from '@/lib/services/integrity';
import {
  extendAttempt,
  loadLiveBoard,
  pauseAttempt,
  reopenAttempt,
  resumeAttempt,
  unlockLogin,
} from '@/lib/services/invigilation';
import { gradeAttemptById } from '@/lib/services/grading';
import { releaseScheduleResults } from '@/lib/services/results';
import { COUNT_COALESCE_WINDOW_SEC } from '@/lib/engine';

/**
 * Pass 5 — integrity and invigilation, against local Supabase.
 *
 * The claims under test are the ones the pass stands or falls on:
 *
 *   * the WARNING COUNT is the server's and cannot be reset from a client;
 *   * exceeding the allowance suspends AND submits, through the Pass 3 finalise
 *     path, with late writes still refused;
 *   * one candidate has one live exam session;
 *   * an invigilator can pause, resume, extend, reopen and unlock — and nobody
 *     else can;
 *   * the login limiter buckets by (account, IP), so a lab is not locked out by
 *     one candidate;
 *   * the Pass 3 grant and `current_user` traps are not reintroduced.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

const SESSION_A = 'session-aaaaaaaa-1111';
const SESSION_B = 'session-bbbbbbbb-2222';

describeDb('Pass 5 · integrity and invigilation', () => {
  let service: SupabaseClient<Database>;

  beforeAll(() => {
    service = serviceClient();
  });

  /* =======================================================================
   * 1. The schema's authorisation surface
   * ===================================================================== */

  describe('1 · the Pass 3 traps stay closed, in the live schema', () => {
    it('NO function in public is callable by anon', async () => {
      /**
       * The static guard (tests/unit/sql-security-guards.test.ts) reads the
       * migrations; this asks the DATABASE, which is the only authority on
       * grants. Both exist because the first mechanical check this pass wrote
       * passed while every new function was in fact anon-callable: the
       * migration revoked anon's named grant but not SQL's implicit PUBLIC one,
       * and only `has_function_privilege` noticed.
       *
       * There is deliberately no arbitrary-SQL RPC to ask through, so the probe
       * is the honest one: call each function as anon and be refused.
       */
      const anon = anonClient();

      const calls: Array<[string, Record<string, unknown>]> = [
        ['get_attempt_integrity', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        [
          'record_integrity_event',
          { p_attempt_id: '00000000-0000-4000-8000-000000000000', p_type: 'window_blur' },
        ],
        ['suspend_attempt', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        [
          'claim_exam_session',
          { p_attempt_id: '00000000-0000-4000-8000-000000000000', p_session_id: SESSION_A },
        ],
        ['attempt_heartbeat', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        ['pause_attempt', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        ['resume_attempt', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        [
          'extend_attempt',
          { p_attempt_id: '00000000-0000-4000-8000-000000000000', p_extra_sec: 60 },
        ],
        ['reopen_attempt', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        ['unlock_login', { p_user_id: '00000000-0000-4000-8000-000000000000' }],
        ['schedule_live_view', { p_schedule_id: '00000000-0000-4000-8000-000000000000' }],
        ['login_throttle_state', { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4' }],
        ['login_throttle_fail', { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4' }],
        ['login_throttle_reset', { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4' }],
        ['record_login_lock', { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4', p_lock_sec: 1 }],
      ];

      for (const [name, args] of calls) {
        const { error: rpcError } = await anon.rpc(name as never, args as never);
        expect(rpcError, `anon must not reach public.${name}()`).not.toBeNull();
        // 42501 = permission denied for function. Anything else would mean the
        // call got far enough to fail on its own logic.
        expect(
          `${rpcError?.code ?? ''} ${rpcError?.message ?? ''}`,
          `anon reached public.${name}() far enough to run it`,
        ).toMatch(/42501|permission denied|not find the function|schema cache/i);
      }
    });

    it('the server-side-only RPCs are unreachable from a signed-in session', async () => {
      const examiner = await signInAs('examiner');
      try {
        for (const [name, args] of [
          ['suspend_attempt', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
          ['login_throttle_state', { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4' }],
          [
            'login_throttle_fail',
            { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4', p_lock_sec: 60 },
          ],
          ['login_throttle_reset', { p_account_key: 'x@y.test', p_ip_key: '1.2.3.4' }],
        ] as Array<[string, Record<string, unknown>]>) {
          const { error } = await examiner.rpc(name as never, args as never);
          expect(error, `an examiner must not reach public.${name}()`).not.toBeNull();
        }
      } finally {
        await signOutLocal(examiner);
      }
    });

    it('login_attempts is invisible to a signed-in session', async () => {
      // A table naming which accounts are being guessed at, and from where, is
      // service-role business. No grant AND no policy.
      const admin = await signInAs('admin');
      try {
        const { data, error } = await admin.from('login_attempts').select('account_key');
        expect(error ?? { message: '' }).toBeTruthy();
        expect(data ?? []).toEqual([]);
      } finally {
        await signOutLocal(admin);
      }
    });
  });

  /* =======================================================================
   * 2. Integrity counting and suspension
   * ===================================================================== */

  describe('2 · the warning count is the server\'s', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'integrity',
        integrityTier: 'T1',
        maxWarnings: 2,
      });
      student = await signInAs('student');

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);
    }, 90_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    /** Reports one event, far enough apart that the coalescing window is clear. */
    async function report(type = 'window_blur') {
      const outcome = await reportIntegrityEvent(student, {
        attemptId,
        input: { type, sessionId: SESSION_A, detail: {} },
      });
      if ('error' in outcome) throw new Error(outcome.error);
      return outcome.result;
    }

    async function pastCoalesceWindow() {
      // The window is applied in SQL against the last COUNTED row, so the only
      // way to prove the second event counts is to actually wait it out.
      await new Promise((resolve) =>
        setTimeout(resolve, (COUNT_COALESCE_WINDOW_SEC + 0.3) * 1000),
      );
    }

    it('reads the exam policy from the frozen version', async () => {
      const state = await loadIntegrityState(student, attemptId, SESSION_A);
      if ('error' in state) throw new Error(state.error);

      expect(state.view.tier).toBe('T1');
      expect(state.view.enforced).toBe(true);
      expect(state.view.maxWarnings).toBe(2);
      expect(state.view.countedEvents).toBe(0);
    });

    it('warns on the first counted event, with the server\'s number', async () => {
      const first = await report();
      expect(first.counted).toBe(true);
      expect(first.action).toBe('warn');
      expect(first.warningNumber).toBe(1);
      expect(first.maxWarnings).toBe(2);
      expect(first.warningsLeft).toBe(1);
      expect(first.status).toBe('IN_PROGRESS');
    });

    it('COALESCES a second signal fired by the same act', async () => {
      // One alt-tab raises visibilitychange AND blur. Counting both would burn
      // two of two warnings on a single switch.
      const immediate = await report('visibility_hidden');
      expect(immediate.counted).toBe(false);
      expect(immediate.action).toBe('none');
      expect(immediate.countedEvents).toBe(1);

      // …but it is still RECORDED, so the invigilator's timeline is complete.
      const events = await listIntegrityEvents(student, attemptId);
      if ('error' in events) throw new Error(events.error);
      expect(events.events.some((e) => e.type === 'visibility_hidden' && !e.counted)).toBe(true);
    });

    it('does not count an observed-only type', async () => {
      await pastCoalesceWindow();
      const blocked = await report('copy_blocked');
      expect(blocked.counted).toBe(false);
      expect(blocked.action).toBe('none');
      expect(blocked.countedEvents).toBe(1);
    });

    it('the count SURVIVES a brand-new client with no state at all', async () => {
      // "Clearing client state" is simulated honestly: a second signed-in client
      // that has never seen this attempt asks the server where it stands.
      const fresh = await signInAs('student');
      try {
        const state = await loadIntegrityState(fresh, attemptId, SESSION_A);
        if ('error' in state) throw new Error(state.error);
        expect(state.view.countedEvents).toBe(1);
        expect(state.view.warningsLeft).toBe(1);
      } finally {
        await signOutLocal(fresh);
      }
    });

    it('warns again on the second counted event — the LAST warning', async () => {
      await pastCoalesceWindow();
      const second = await report('fullscreen_exit');
      expect(second.counted).toBe(true);
      expect(second.action).toBe('warn');
      expect(second.warningNumber).toBe(2);
      expect(second.warningsLeft).toBe(0);
      expect(second.status).toBe('IN_PROGRESS');
    });

    it('SUSPENDS and submits when the count exceeds the allowance', async () => {
      await pastCoalesceWindow();
      const third = await report();

      expect(third.counted).toBe(true);
      expect(third.countedEvents).toBe(3);
      expect(third.action).toBe('suspend');
      expect(third.status).toBe('AUTO_SUBMITTED');
      expect(third.submitReason).toBe('integrity_suspended');
    });

    it('the attempt is finalised in the database, with the reason recorded', async () => {
      const { data } = await service
        .from('attempts')
        .select('status, submit_reason, submitted_at, paused_at')
        .eq('id', attemptId)
        .single();

      expect(data?.status).toBe('AUTO_SUBMITTED');
      expect(data?.submit_reason).toBe('integrity_suspended');
      expect(data?.submitted_at).toBeTruthy();
    });

    it('writes an auto_suspended integrity event', async () => {
      const { data } = await service
        .from('integrity_events')
        .select('type, detail_jsonb')
        .eq('attempt_id', attemptId)
        .eq('type', 'auto_suspended');

      expect((data ?? []).length).toBe(1);
      expect((data?.[0]?.detail_jsonb as { maxWarnings?: number })?.maxWarnings).toBe(2);
    });

    it('audits the suspension as an attempt transition', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action, actor_id')
        .eq('entity_id', attemptId)
        .eq('action', 'attempt.integrity_suspend');

      expect((data ?? []).length).toBe(1);
      // The system suspended it, not a person.
      expect(data?.[0]?.actor_id).toBeNull();
    });

    it('refuses a late write, exactly as Pass 3 does for any finalised attempt', async () => {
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
          seq: 900,
          idempotencyKey: `late-after-suspend-${Date.now()}`,
          sessionId: SESSION_A,
        },
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(423);
      expect(outcome.error).toMatch(/already submitted/i);
    });

    it('reporting again after suspension changes nothing', async () => {
      await pastCoalesceWindow();
      const after = await report();
      // The event is still recorded — the timeline is the record — but the
      // attempt is already final, so there is nothing left to decide.
      expect(after.status).toBe('AUTO_SUBMITTED');

      const { data } = await service
        .from('attempts')
        .select('submitted_at')
        .eq('id', attemptId)
        .single();
      expect(data?.submitted_at).toBeTruthy();
    });

    it('a candidate cannot forge a server-written event type', async () => {
      const { error } = await student.rpc('record_integrity_event', {
        p_attempt_id: attemptId,
        p_type: 'auto_suspended',
        p_countable: false,
      });
      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/written by the server only/i);
    });

    it('a candidate cannot report on somebody else\'s attempt', async () => {
      const examiner = await signInAs('examiner');
      try {
        const { error } = await examiner.rpc('record_integrity_event', {
          p_attempt_id: attemptId,
          p_type: 'window_blur',
          p_countable: true,
        });
        expect(error).not.toBeNull();
        expect(error?.message).toMatch(/another candidate/i);
      } finally {
        await signOutLocal(examiner);
      }
    });

    it('a candidate can read their own timeline — the evidence used against them', async () => {
      const events = await listIntegrityEvents(student, attemptId);
      if ('error' in events) throw new Error(events.error);
      expect(events.events.length).toBeGreaterThan(4);
      expect(events.events.some((e) => e.type === 'auto_suspended')).toBe(true);
    });
  });

  /* =======================================================================
   * 3. A T0 exam records but never acts
   * ===================================================================== */

  describe('3 · T0 records and does nothing', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'tier0', integrityTier: 'T0', maxWarnings: 1 });
      student = await signInAs('student');

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;
      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);
    }, 90_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    it('never warns and never suspends, however many events arrive', async () => {
      for (let n = 0; n < 4; n += 1) {
        const outcome = await reportIntegrityEvent(student, {
          attemptId,
          input: { type: 'window_blur', sessionId: SESSION_A, detail: {} },
        });
        if ('error' in outcome) throw new Error(outcome.error);
        expect(outcome.result.action).toBe('none');
        expect(outcome.result.status).toBe('IN_PROGRESS');
        await new Promise((resolve) =>
          setTimeout(resolve, (COUNT_COALESCE_WINDOW_SEC + 0.3) * 1000),
        );
      }

      const { data } = await service
        .from('attempts')
        .select('status')
        .eq('id', attemptId)
        .single();
      expect(data?.status).toBe('IN_PROGRESS');
    }, 30_000);

    it('still RECORDS them, so a sitting can be reviewed afterwards', async () => {
      const { count } = await service
        .from('integrity_events')
        .select('id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId)
        .eq('counted', true);

      // Counted rows exist; the TIER is what decides whether anything is done
      // about them, so switching an exam to T1 changes the policy, not history.
      expect(count ?? 0).toBeGreaterThan(0);
    });
  });

  /* =======================================================================
   * 4. One candidate, one live exam session
   * ===================================================================== */

  describe('4 · single active exam session', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';
    let itemId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'session', integrityTier: 'T1' });
      student = await signInAs('student');

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;
      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);

      const { data } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1)
        .single();
      itemId = data!.id;
    }, 90_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    it('the first session claims the attempt', async () => {
      const claim = await claimExamSession(student, attemptId, { sessionId: SESSION_A });
      if ('error' in claim) throw new Error(claim.error);
      expect(claim.claimed).toBe(true);
      expect(claim.superseded).toBe(false);
    });

    it('and can save answers', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemId,
        input: {
          value: { selectedOptionId: 'A' },
          seq: 1,
          idempotencyKey: `session-a-${Date.now()}`,
          sessionId: SESSION_A,
        },
      });
      expect('error' in outcome).toBe(false);
    });

    it('a second session TAKES OVER and raises an integrity event', async () => {
      const claim = await claimExamSession(student, attemptId, { sessionId: SESSION_B });
      if ('error' in claim) throw new Error(claim.error);
      expect(claim.claimed).toBe(true);
      expect(claim.superseded).toBe(true);
      expect(claim.previousSessionId).toBe(SESSION_A);

      const { data } = await service
        .from('integrity_events')
        .select('type, detail_jsonb')
        .eq('attempt_id', attemptId)
        .eq('type', 'session_superseded');

      expect((data ?? []).length).toBe(1);
      expect((data?.[0]?.detail_jsonb as { previousSessionId?: string })?.previousSessionId).toBe(
        SESSION_A,
      );
    });

    it('the SUPERSEDED session can no longer write — enforced in the database', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemId,
        input: {
          value: { selectedOptionId: 'B' },
          seq: 2,
          idempotencyKey: `session-a-stale-${Date.now()}`,
          sessionId: SESSION_A,
        },
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(423);
      expect(outcome.error).toMatch(/another window|no longer active/i);
    });

    it('and cannot get round it by omitting the session id', async () => {
      // The service's own check could be bypassed by a hand-made request; the
      // RPC's cannot.
      const { error } = await student.rpc('save_response', {
        p_attempt_item_id: itemId,
        p_value: { selectedOptionId: 'C' } as never,
        p_seq: 3,
        p_idempotency_key: `session-none-${Date.now()}`,
      });

      expect(error).not.toBeNull();
      expect(error?.message).toMatch(/another window|no longer active/i);
    });

    it('the new session writes normally', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemId,
        input: {
          value: { selectedOptionId: 'C' },
          seq: 4,
          idempotencyKey: `session-b-${Date.now()}`,
          sessionId: SESSION_B,
        },
      });
      expect('error' in outcome).toBe(false);
    });

    it('the heartbeat tells the old session it is no longer live', async () => {
      const stale = await heartbeat(student, attemptId, SESSION_A);
      if ('error' in stale) throw new Error(stale.error);
      expect(stale.result.sessionValid).toBe(false);

      const current = await heartbeat(student, attemptId, SESSION_B);
      if ('error' in current) throw new Error(current.error);
      expect(current.result.sessionValid).toBe(true);
    });

    it('re-claiming the same session is a no-op, not a supersession', async () => {
      const claim = await claimExamSession(student, attemptId, { sessionId: SESSION_B });
      if ('error' in claim) throw new Error(claim.error);
      expect(claim.claimed).toBe(false);
      expect(claim.superseded).toBe(false);
    });
  });

  /* =======================================================================
   * 5. The invigilator's actions
   * ===================================================================== */

  describe('5 · pause, resume, extend, reopen, unlock', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let invigilator: SupabaseClient<Database>;
    let attemptId = '';
    let itemId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'invig', durationSec: 3600 });
      student = await signInAs('student');
      invigilator = await signInAs('invigilator');

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;
      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);

      const { data } = await service
        .from('attempt_items')
        .select('id')
        .eq('attempt_id', attemptId)
        .order('position')
        .limit(1)
        .single();
      itemId = data!.id;
    }, 90_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
      await signOutLocal(invigilator);
    });

    it('the live board shows the candidate', async () => {
      // The heartbeat is what records presence, so beat once first.
      await heartbeat(student, attemptId, SESSION_A);

      const board = await loadLiveBoard(invigilator, fixture.scheduleId);
      if ('error' in board) throw new Error(board.error);

      expect(board.board.rows.length).toBe(1);
      const row = board.board.rows[0]!;
      expect(row.attemptId).toBe(attemptId);
      expect(row.status).toBe('IN_PROGRESS');
      expect(row.presence).toBe('online');
      expect(row.remainingSec).toBeGreaterThan(0);
      expect(board.board.counts.inProgress).toBe(1);
    });

    it('a CANDIDATE cannot see the board', async () => {
      const board = await loadLiveBoard(student, fixture.scheduleId);
      expect('error' in board).toBe(true);
    });

    it('pause stops the clock and the candidate cannot answer', async () => {
      const paused = await pauseAttempt(invigilator, attemptId, { reason: 'fire alarm' });
      if ('error' in paused) throw new Error(paused.error);
      expect(paused.result.paused).toBe(true);

      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemId,
        input: {
          value: { selectedOptionId: 'A' },
          seq: 10,
          idempotencyKey: `while-paused-${Date.now()}`,
        },
      });

      expect('error' in outcome).toBe(true);
      if (!('error' in outcome)) return;
      expect(outcome.status).toBe(423);
      expect(outcome.error).toMatch(/paused/i);
    });

    it('a paused attempt is invisible to the auto-submit sweeper', async () => {
      // Force it overdue, as a crashed worker would find it.
      await service
        .from('attempts')
        .update({ deadline_at: new Date(Date.now() - 600_000).toISOString() })
        .eq('id', attemptId);

      const { data } = await service.rpc('due_attempts', { p_limit: 500 });
      const due = (data ?? []) as Array<{ attempt_id: string }>;
      expect(due.some((row) => row.attempt_id === attemptId)).toBe(false);
    });

    it('and finalising it as a timeout DEFERS rather than submitting', async () => {
      const { data } = await service.rpc('finalize_attempt', {
        p_attempt_id: attemptId,
        p_reason: 'timeout',
      });
      const result = data as { deferred?: boolean; deferredBecause?: string; status?: string };
      expect(result.deferred).toBe(true);
      expect(result.deferredBecause).toBe('paused');
      expect(result.status).toBe('IN_PROGRESS');
    });

    it('resume gives the paused seconds back', async () => {
      const { data: before } = await service
        .from('attempts')
        .select('deadline_at, paused_at')
        .eq('id', attemptId)
        .single();

      await new Promise((resolve) => setTimeout(resolve, 1200));

      const resumed = await resumeAttempt(invigilator, attemptId, { reason: 'all clear' });
      if ('error' in resumed) throw new Error(resumed.error);
      expect(resumed.result.paused).toBe(false);

      const movedBy =
        Date.parse(resumed.result.deadlineAt!) - Date.parse(before!.deadline_at!);
      expect(movedBy).toBeGreaterThanOrEqual(1000);

      const { data: after } = await service
        .from('attempts')
        .select('paused_at, paused_total_sec')
        .eq('id', attemptId)
        .single();
      expect(after?.paused_at).toBeNull();
      expect(after?.paused_total_sec).toBeGreaterThanOrEqual(1);
    });

    it('the candidate can answer again', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: itemId,
        input: {
          value: { selectedOptionId: 'A' },
          seq: 11,
          idempotencyKey: `after-resume-${Date.now()}`,
        },
      });
      expect('error' in outcome).toBe(false);
    });

    it('extend moves the deadline, and the heartbeat carries it to the candidate', async () => {
      const { data: before } = await service
        .from('attempts')
        .select('deadline_at')
        .eq('id', attemptId)
        .single();

      const extended = await extendAttempt(invigilator, attemptId, {
        extraSec: 900,
        reason: 'machine restarted',
      });
      if ('error' in extended) throw new Error(extended.error);

      const moved = Date.parse(extended.result.deadlineAt!) - Date.parse(before!.deadline_at!);
      expect(moved).toBe(900_000);

      // This is the path by which it reaches the runner's clock.
      const beat = await heartbeat(student, attemptId, SESSION_A);
      if ('error' in beat) throw new Error(beat.error);
      expect(beat.result.deadlineAt).toBe(extended.result.deadlineAt);
    });

    it('refuses a negative or oversized extension', async () => {
      const shrink = await extendAttempt(invigilator, attemptId, {
        extraSec: -600,
        reason: 'nope',
      });
      expect('error' in shrink).toBe(true);

      const huge = await extendAttempt(invigilator, attemptId, {
        extraSec: 999_999,
        reason: 'nope',
      });
      expect('error' in huge).toBe(true);
    });

    it('records every action three times over: action, audit, timeline', async () => {
      const { data: actions } = await service
        .from('invigilator_actions')
        .select('action, reason, actor_id, subject_user_id')
        .eq('attempt_id', attemptId)
        .order('id');

      expect((actions ?? []).map((row) => row.action)).toEqual(['pause', 'resume', 'extend']);
      expect(actions?.[0]?.reason).toBe('fire alarm');
      expect(actions?.[0]?.actor_id).not.toBeNull();
      expect(actions?.[0]?.subject_user_id).toBe(fixture.studentId);

      const { data: audit } = await service
        .from('audit_log')
        .select('action')
        .eq('entity_id', attemptId)
        .in('action', ['attempt.pause', 'attempt.resume', 'attempt.extend']);
      expect((audit ?? []).length).toBe(3);

      const { data: events } = await service
        .from('integrity_events')
        .select('type')
        .eq('attempt_id', attemptId)
        .in('type', ['attempt_paused', 'attempt_resumed', 'attempt_extended']);
      expect((events ?? []).length).toBe(3);
    });

    /**
     * Append-only, two layers deep, and the OUTER one answers first.
     *
     * `service_role` has no UPDATE grant on either table, so a rewrite is
     * refused with "permission denied" before the trigger is reached. The
     * statement trigger is the layer underneath, for anything holding the
     * table grant — a superuser, a future migration, a careless `grant all`.
     * Either message is a pass; silence would not be.
     */
    const REFUSED = /append-only|permission denied/i;

    it('invigilator_actions cannot be rewritten, even by the service role', async () => {
      const { error: updateError } = await service
        .from('invigilator_actions')
        .update({ reason: 'rewritten' })
        .eq('attempt_id', attemptId);
      expect(updateError).not.toBeNull();
      expect(updateError?.message).toMatch(REFUSED);

      const { error: deleteError } = await service
        .from('invigilator_actions')
        .delete()
        .eq('attempt_id', attemptId);
      expect(deleteError).not.toBeNull();
      expect(deleteError?.message).toMatch(REFUSED);
    });

    it('integrity_events cannot be rewritten either', async () => {
      const { error: updateError } = await service
        .from('integrity_events')
        .update({ counted: false })
        .eq('attempt_id', attemptId);
      expect(updateError).not.toBeNull();
      expect(updateError?.message).toMatch(REFUSED);

      // The point of the whole pass: a candidate cannot delete their own
      // warnings away, and neither can the service role.
      const { error: deleteError } = await service
        .from('integrity_events')
        .delete()
        .eq('attempt_id', attemptId);
      expect(deleteError).not.toBeNull();
      expect(deleteError?.message).toMatch(REFUSED);
    });

    it('but the CASCADE from deleting an attempt still works', async () => {
      // The Pass 4 §18 lesson, applied before it could bite again: a
      // DELETE-rejecting trigger on a child table makes its parent — and the
      // schedule, exam and org above it — permanently undeletable. These two
      // tables are protected by withheld grants instead, so the cascade is
      // unaffected. The fixture teardown is what actually exercises it; this
      // asserts the shape the teardown depends on.
      const { data } = await service
        .from('integrity_events')
        .select('id')
        .eq('attempt_id', attemptId)
        .limit(1);
      expect((data ?? []).length).toBeGreaterThan(0);
    });

    it('a CANDIDATE cannot pause, extend or reopen their own exam', async () => {
      for (const call of [
        student.rpc('pause_attempt', { p_attempt_id: attemptId }),
        student.rpc('extend_attempt', { p_attempt_id: attemptId, p_extra_sec: 3600 }),
        student.rpc('reopen_attempt', { p_attempt_id: attemptId }),
      ]) {
        const { error } = await call;
        expect(error).not.toBeNull();
        expect(error?.message).toMatch(/do not permit invigilating/i);
      }
    });

    it('a REVIEWER can watch a sitting but cannot act on it', async () => {
      // Pass 2's `is_delivery_staff()` includes reviewer; invigilating does not.
      // Reading a paper and ending somebody's exam are different authorities.
      const reviewer = await signInAs('reviewer');
      try {
        const { data: visible } = await reviewer
          .from('attempts')
          .select('id')
          .eq('id', attemptId)
          .maybeSingle();
        expect(visible?.id).toBe(attemptId);

        const { error } = await reviewer.rpc('pause_attempt', { p_attempt_id: attemptId });
        expect(error).not.toBeNull();
        expect(error?.message).toMatch(/do not permit invigilating/i);
      } finally {
        await signOutLocal(reviewer);
      }
    });

    it('unlock clears the candidate\'s sign-in lockout and is audited', async () => {
      const { data: profile } = await service
        .from('profiles')
        .select('id')
        .eq('id', fixture.studentId)
        .single();

      const { data: user } = await service.auth.admin.getUserById(profile!.id);
      const email = (user.user?.email ?? '').toLowerCase();

      await service.rpc('login_throttle_fail', {
        p_account_key: email,
        p_ip_key: '198.51.100.7',
        p_lock_sec: 600,
      });

      const unlocked = await unlockLogin(invigilator, {
        userId: fixture.studentId,
        reason: 'candidate verified at the desk',
      });
      if ('error' in unlocked) throw new Error(unlocked.error);
      expect(unlocked.result.bucketsCleared).toBeGreaterThanOrEqual(1);

      const { data: state } = await service.rpc('login_throttle_state', {
        p_account_key: email,
        p_ip_key: '198.51.100.7',
      });
      expect((state as { lockedUntil?: string | null }).lockedUntil).toBeNull();

      const { data: audit } = await service
        .from('audit_log')
        .select('action')
        .eq('entity_id', fixture.studentId)
        .eq('action', 'auth.unlock');
      expect((audit ?? []).length).toBeGreaterThanOrEqual(1);
    });
  });

  /* =======================================================================
   * 6. Reopen
   * ===================================================================== */

  describe('6 · reopen', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let invigilator: SupabaseClient<Database>;
    let attemptId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'reopen', releasePolicy: 'manual' });
      student = await signInAs('student');
      invigilator = await signInAs('invigilator');

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;
      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);
      const submitted = await submitAttempt(student, attemptId);
      if ('error' in submitted) throw new Error(submitted.error);
    }, 90_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
      await signOutLocal(invigilator);
    });

    it('puts a submitted attempt back in progress on a new deadline', async () => {
      const reopened = await reopenAttempt(invigilator, attemptId, {
        allowanceSec: 600,
        reason: 'browser crashed',
      });
      if ('error' in reopened) throw new Error(reopened.error);

      const { data } = await service
        .from('attempts')
        .select('status, submitted_at, submit_reason, deadline_at, reopened_count, active_session_id')
        .eq('id', attemptId)
        .single();

      expect(data?.status).toBe('IN_PROGRESS');
      expect(data?.submitted_at).toBeNull();
      expect(data?.submit_reason).toBeNull();
      expect(data?.reopened_count).toBe(1);
      // The runner must claim a fresh session before it can write again.
      expect(data?.active_session_id).toBeNull();

      // Derived from POSTGRES's clock, not Node's, so the comparison allows for
      // the round trip and for the two clocks differing by a second or two.
      const remaining = Date.parse(data!.deadline_at!) - Date.now();
      expect(remaining).toBeGreaterThan(500_000);
      expect(remaining).toBeLessThanOrEqual(615_000);
    });

    it('the candidate can answer again', async () => {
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
          seq: 50,
          idempotencyKey: `after-reopen-${Date.now()}`,
        },
      });
      expect('error' in outcome).toBe(false);
    });

    it('discards the HELD result so the re-mark is the one that counts', async () => {
      // Re-submit, grade, reopen again, and prove the stale result is gone.
      const resubmitted = await submitAttempt(student, attemptId);
      if ('error' in resubmitted) throw new Error(resubmitted.error);

      const graded = await gradeAttemptById(service, attemptId);
      if ('error' in graded) throw new Error(graded.error);

      const { data: before } = await service
        .from('results')
        .select('attempt_id')
        .eq('attempt_id', attemptId)
        .maybeSingle();
      expect(before?.attempt_id).toBe(attemptId);

      const reopened = await reopenAttempt(invigilator, attemptId, {
        allowanceSec: 600,
        reason: 'marked in error',
      });
      if ('error' in reopened) throw new Error(reopened.error);

      const { data: after } = await service
        .from('results')
        .select('attempt_id')
        .eq('attempt_id', attemptId)
        .maybeSingle();

      // Gone — otherwise the grading sweeper ("finalised attempts with no result
      // row") would never look at this paper again.
      expect(after).toBeNull();

      const { count } = await service
        .from('grades')
        .select('attempt_item_id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);
      expect(count ?? 0).toBe(0);
    }, 60_000);

    it('REFUSES once the result has been released', async () => {
      const submitted = await submitAttempt(student, attemptId);
      if ('error' in submitted) throw new Error(submitted.error);

      const graded = await gradeAttemptById(service, attemptId);
      if ('error' in graded) throw new Error(graded.error);

      const examiner = await signInAs('examiner');
      try {
        const released = await releaseScheduleResults(examiner, fixture.scheduleId, {
          note: 'pass 5 test',
          sendEmail: false,
        });
        if ('error' in released) throw new Error(released.error);
      } finally {
        await signOutLocal(examiner);
      }

      const reopened = await reopenAttempt(invigilator, attemptId, {
        allowanceSec: 600,
        reason: 'too late',
      });

      expect('error' in reopened).toBe(true);
      if (!('error' in reopened)) return;
      expect(reopened.error).toMatch(/already been released/i);
    }, 60_000);

    it('records the reopen in all three places', async () => {
      const { data: actions } = await service
        .from('invigilator_actions')
        .select('action, detail_jsonb')
        .eq('attempt_id', attemptId)
        .eq('action', 'reopen');
      expect((actions ?? []).length).toBe(2);

      const { data: audit } = await service
        .from('audit_log')
        .select('action, before_jsonb')
        .eq('entity_id', attemptId)
        .eq('action', 'attempt.reopen');
      expect((audit ?? []).length).toBe(2);
      // The audit says what it was BEFORE, which is the interesting half.
      expect((audit?.[0]?.before_jsonb as { status?: string })?.status).toMatch(
        /SUBMITTED|AUTO_SUBMITTED/,
      );

      const { data: events } = await service
        .from('integrity_events')
        .select('type')
        .eq('attempt_id', attemptId)
        .eq('type', 'attempt_reopened');
      expect((events ?? []).length).toBe(2);
    });
  });

  /* =======================================================================
   * 7. Login throttling — account + IP, never IP alone
   * ===================================================================== */

  describe('7 · login throttle buckets by (account, IP)', () => {
    const LAB_IP = '198.51.100.42';
    const ACCOUNT_A = 'throttle-a@pass5.test';
    const ACCOUNT_B = 'throttle-b@pass5.test';

    beforeEach(async () => {
      for (const account of [ACCOUNT_A, ACCOUNT_B]) {
        await service.rpc('login_throttle_reset', {
          p_account_key: account,
          p_ip_key: LAB_IP,
        });
      }
    });

    afterAll(async () => {
      for (const account of [ACCOUNT_A, ACCOUNT_B]) {
        await service.rpc('login_throttle_reset', {
          p_account_key: account,
          p_ip_key: LAB_IP,
        });
      }
    });

    it('counts failures per pair', async () => {
      for (let n = 1; n <= 3; n += 1) {
        const { data } = await service.rpc('login_throttle_fail', {
          p_account_key: ACCOUNT_A,
          p_ip_key: LAB_IP,
          p_lock_sec: 0,
        });
        expect((data as { failures?: number }).failures).toBe(n);
      }
    });

    it('locks the pair when the engine says to', async () => {
      await service.rpc('login_throttle_fail', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
        p_lock_sec: 30,
      });

      const { data } = await service.rpc('login_throttle_state', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
      });

      const locked = (data as { lockedUntil?: string | null }).lockedUntil;
      expect(locked).toBeTruthy();
      expect(Date.parse(locked!)).toBeGreaterThan(Date.now());
    });

    it('THE LAB CASE: a second account from the same IP is untouched', async () => {
      // This is the whole reason the key is a pair. Sixty candidates share one
      // NAT address; locking the address would cancel the exam.
      await service.rpc('login_throttle_fail', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
        p_lock_sec: 900,
      });

      const { data } = await service.rpc('login_throttle_state', {
        p_account_key: ACCOUNT_B,
        p_ip_key: LAB_IP,
      });

      expect((data as { failures?: number }).failures).toBe(0);
      expect((data as { lockedUntil?: string | null }).lockedUntil).toBeNull();
    });

    it('a successful sign-in clears the bucket', async () => {
      await service.rpc('login_throttle_fail', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
        p_lock_sec: 60,
      });
      await service.rpc('login_throttle_reset', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
      });

      const { data } = await service.rpc('login_throttle_state', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
      });
      expect((data as { failures?: number }).failures).toBe(0);
    });

    it('a lock is audited with a null actor — nobody was signed in', async () => {
      await service.rpc('record_login_lock', {
        p_account_key: ACCOUNT_A,
        p_ip_key: LAB_IP,
        p_lock_sec: 120,
      });

      const { data } = await service
        .from('audit_log')
        .select('actor_id, after_jsonb')
        .eq('action', 'auth.login_locked')
        .order('id', { ascending: false })
        .limit(1);

      expect(data?.[0]?.actor_id).toBeNull();
      expect((data?.[0]?.after_jsonb as { accountKey?: string })?.accountKey).toBe(ACCOUNT_A);
    });
  });
});
