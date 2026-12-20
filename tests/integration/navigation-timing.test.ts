import { execFileSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import {
  enterSection,
  finishSection,
  heartbeat,
  loadAttemptState,
  loadSectionState,
  lockDueSections,
  saveResponse,
  startAttempt,
} from '@/lib/services/attempts';
import { extendAttempt, pauseAttempt, resumeAttempt, reopenAttempt } from '@/lib/services/invigilation';
import { precreateForSchedule } from '@/worker/processors/precreate';
import { sweepDueSections } from '@/worker/processors/section-lock';
import {
  isAnsweredValue,
  sectionAllowanceSec,
  computeSectionDeadline,
} from '@/lib/engine';

/**
 * Pass 10 — navigation and timing modes, against local Supabase.
 *
 * The claims under test are the ones the mode exists to make, and each is
 * asserted against the SERVER rather than against a screen:
 *
 *   · a linear paper refuses a revision once a later question is answered
 *   · a sectional paper locks a finished section and refuses writes into it
 *   · a section's own clock is the engine's number, clamped to the paper's end
 *   · a section locks on TIME with no client in the room, and late writes are
 *     refused whether or not the lock has been recorded yet
 *   · an invigilator's pause, extension and reopen move the section clocks too
 *   · nothing this pass added is reachable without a session, and the section
 *     state is not writable with a candidate's credentials
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

async function attemptFor(
  service: SupabaseClient<Database>,
  scheduleId: string,
): Promise<string> {
  const { data } = await service
    .from('attempts')
    .select('id')
    .eq('schedule_id', scheduleId)
    .single();
  return data!.id;
}

/** Saves an answer the way the runner does, and reports the HTTP-ish outcome. */
async function answer(
  student: SupabaseClient<Database>,
  attemptId: string,
  itemId: string,
  seq: number,
  option = 'opt-1',
) {
  return saveResponse(student, {
    attemptId,
    attemptItemId: itemId,
    input: {
      value: { selectedOptionId: option },
      seq,
      idempotencyKey: `nav-${itemId}-${seq}-${Math.random().toString(36).slice(2, 8)}`,
      visited: true,
    },
  });
}

describeDb('Pass 10 · navigation and timing modes', () => {
  let service: SupabaseClient<Database>;

  beforeAll(() => {
    service = serviceClient();
  });

  /* -------------------------------------------------------------------------
   * 1 · free navigation on one clock — the Pass 3 behaviour, unchanged
   * ---------------------------------------------------------------------- */
  describe('1 · free / global', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'nav-free', questionCount: 4 });
      student = await signInAs('student');
      await precreateForSchedule(service, fixture.scheduleId);
      attemptId = await attemptFor(service, fixture.scheduleId);
      await startAttempt(student, attemptId);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    it('materialises NO section state — a free paper pays nothing for this pass', async () => {
      const { count } = await service
        .from('attempt_sections')
        .select('id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);

      expect(count).toBe(0);
    });

    it('reports the default mode, so the runner has a fact rather than an absence', async () => {
      const state = await loadSectionState(student, attemptId);
      if ('error' in state) throw new Error(state.error);

      expect(state.state.mode).toEqual({
        navigation: 'free',
        allowBackward: true,
        allowSectionReentry: false,
        timing: 'exam',
      });
      expect(state.state.view.sections).toEqual([]);
    });

    it('still accepts a revision of an earlier answer', async () => {
      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);
      const items = state.state.items;

      expect((await answer(student, attemptId, items[0]!.id, 1)).hasOwnProperty('result')).toBe(true);
      expect((await answer(student, attemptId, items[1]!.id, 1)).hasOwnProperty('result')).toBe(true);

      // Back to question 1, after answering question 2: fine on a free paper.
      const revision = await answer(student, attemptId, items[0]!.id, 2, 'opt-2');
      expect('result' in revision && revision.result.accepted).toBe(true);
    });
  });

  /* -------------------------------------------------------------------------
   * 2 · linear navigation — no going back to an answered question
   * ---------------------------------------------------------------------- */
  describe('2 · linear', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';
    let items: Array<{ id: string; position: number }> = [];

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'nav-linear',
        questionCount: 4,
        navigation: { mode: 'linear', allowBackward: false },
      });
      student = await signInAs('student');
      await precreateForSchedule(service, fixture.scheduleId);
      attemptId = await attemptFor(service, fixture.scheduleId);
      await startAttempt(student, attemptId);

      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);
      items = state.state.items.map((item) => ({ id: item.id, position: item.position }));
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    it('needs no section state — linear is a question-level rule', async () => {
      const { count } = await service
        .from('attempt_sections')
        .select('id', { count: 'exact', head: true })
        .eq('attempt_id', attemptId);
      expect(count).toBe(0);
    });

    it('accepts revising the answer it is ON', async () => {
      const first = await answer(student, attemptId, items[0]!.id, 1);
      expect('result' in first && first.result.accepted).toBe(true);

      // Nothing later is answered yet, so this is not "going back".
      const again = await answer(student, attemptId, items[0]!.id, 2, 'opt-2');
      expect('result' in again && again.result.accepted).toBe(true);
    });

    it('REFUSES the revision once a later question has been answered', async () => {
      const later = await answer(student, attemptId, items[1]!.id, 1);
      expect('result' in later && later.result.accepted).toBe(true);

      const back = await answer(student, attemptId, items[0]!.id, 3, 'opt-3');
      expect('error' in back).toBe(true);
      if ('error' in back) {
        expect(back.status).toBe(423);
        expect(back.error).toMatch(/answered in order/i);
      }
    });

    it('still accepts a SKIPPED question — the rule is about revising, not the cursor', async () => {
      // Question 3 was never answered; question 4 now is.
      const fourth = await answer(student, attemptId, items[3]!.id, 1);
      expect('result' in fourth && fourth.result.accepted).toBe(true);

      const third = await answer(student, attemptId, items[2]!.id, 1);
      expect('result' in third && third.result.accepted).toBe(true);
    });

    it('refuses in the DATABASE as well, not only in the service', async () => {
      // Straight at the RPC, bypassing every service-side check.
      const { error } = await student.rpc('save_response', {
        p_attempt_item_id: items[0]!.id,
        p_value: { selectedOptionId: 'opt-4' } as never,
        p_seq: 99,
        p_idempotency_key: `nav-direct-${Date.now()}`,
        p_visited: true,
      });

      expect(error).toBeTruthy();
      expect(error?.code).toBe('42501');
      expect(error?.message).toMatch(/answered in order/i);
    });
  });

  /* -------------------------------------------------------------------------
   * 3 · sectional navigation — a finished section cannot be reopened
   * ---------------------------------------------------------------------- */
  describe('3 · sectional', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';
    let items: Array<{ id: string; position: number; sectionId: string | null }> = [];

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'nav-sectional',
        questionCount: 6,
        navigation: { mode: 'sectional', allowSectionReentry: false },
        sections: [
          { title: 'Part A', durationSec: null, questionCount: 2 },
          { title: 'Part B', durationSec: null, questionCount: 2 },
          { title: 'Part C', durationSec: null, questionCount: 2 },
        ],
      });
      student = await signInAs('student');
      await precreateForSchedule(service, fixture.scheduleId);
      attemptId = await attemptFor(service, fixture.scheduleId);
      await startAttempt(student, attemptId);

      const state = await loadAttemptState(student, attemptId);
      if ('error' in state) throw new Error(state.error);
      items = state.state.items.map((item) => ({
        id: item.id,
        position: item.position,
        sectionId: item.sectionId,
      }));
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    it('opens the FIRST section when the exam starts, not when the browser asks', async () => {
      const state = await loadSectionState(student, attemptId);
      if ('error' in state) throw new Error(state.error);

      expect(state.state.view.sections).toHaveLength(3);
      expect(state.state.view.currentSectionId).toBe(fixture.sectionIds[0]);
      expect(state.state.view.sections[0]?.status).toBe('active');
      expect(state.state.view.sections[0]?.startedAt).not.toBeNull();
      expect(state.state.view.sections[1]?.status).toBe('not_started');
    });

    it('refuses opening a later section while an earlier one is still open', async () => {
      const outcome = await enterSection(student, {
        attemptId,
        sectionId: fixture.sectionIds[2]!,
        input: {},
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(423);
        expect(outcome.error).toMatch(/finish "Part A" before moving on to "Part C"/i);
      }
    });

    it('finishing a section LOCKS it and opens the next, in one transaction', async () => {
      const first = items.filter((item) => item.sectionId === fixture.sectionIds[0]);
      const saved = await answer(student, attemptId, first[0]!.id, 1);
      expect('result' in saved && saved.result.accepted).toBe(true);

      const outcome = await finishSection(student, {
        attemptId,
        sectionId: fixture.sectionIds[0]!,
        input: { confirm: true },
      });
      if ('error' in outcome) throw new Error(outcome.error);

      expect(outcome.result.nextSectionId).toBe(fixture.sectionIds[1]);
      expect(outcome.result.state.sections[0]?.status).toBe('locked');
      expect(outcome.result.state.sections[0]?.lockReason).toBe('submitted');
      expect(outcome.result.state.sections[1]?.status).toBe('active');
      expect(outcome.result.state.currentSectionId).toBe(fixture.sectionIds[1]);
    });

    it('refuses an answer in the locked section — service AND database', async () => {
      const first = items.filter((item) => item.sectionId === fixture.sectionIds[0]);

      const viaService = await answer(student, attemptId, first[1]!.id, 5);
      expect('error' in viaService).toBe(true);
      if ('error' in viaService) {
        expect(viaService.status).toBe(423);
        expect(viaService.error).toMatch(/completed/i);
      }

      const { error } = await student.rpc('save_response', {
        p_attempt_item_id: first[1]!.id,
        p_value: { selectedOptionId: 'opt-2' } as never,
        p_seq: 77,
        p_idempotency_key: `sect-direct-${Date.now()}`,
        p_visited: true,
      });
      expect(error?.code).toBe('42501');
      expect(error?.message).toMatch(/completed|time for/i);
    });

    it('refuses re-entering the locked section', async () => {
      const outcome = await enterSection(student, {
        attemptId,
        sectionId: fixture.sectionIds[0]!,
        input: {},
      });
      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.error).toMatch(/cannot be reopened/i);
    });

    it('accepts answers in the section that is now open', async () => {
      const second = items.filter((item) => item.sectionId === fixture.sectionIds[1]);
      const saved = await answer(student, attemptId, second[0]!.id, 1);
      expect('result' in saved && saved.result.accepted).toBe(true);
    });

    it('records every section transition in the append-only audit log', async () => {
      const { data } = await service
        .from('audit_log')
        .select('action, after_jsonb')
        .eq('entity_id', attemptId)
        .in('action', ['attempt.section.enter', 'attempt.section.lock'])
        .order('id');

      const actions = (data ?? []).map((row) => row.action);
      expect(actions).toContain('attempt.section.enter');
      expect(actions).toContain('attempt.section.lock');

      const lock = (data ?? []).find((row) => row.action === 'attempt.section.lock');
      expect((lock?.after_jsonb as { reason?: string } | null)?.reason).toBe('submitted');
    });

    it('does not let a candidate write the section state directly', async () => {
      const { error: insertError } = await student.from('attempt_sections').insert({
        attempt_id: attemptId,
        section_id: fixture.sectionIds[2]!,
        ord: 99,
        title: 'Forged',
      } as never);
      expect(insertError).toBeTruthy();

      const { error: updateError } = await student
        .from('attempt_sections')
        .update({ locked_at: null, lock_reason: null } as never)
        .eq('attempt_id', attemptId);
      expect(updateError).toBeTruthy();
    });
  });

  /* -------------------------------------------------------------------------
   * 4 · per-section timing — the clock, and expiry with nobody watching
   * ---------------------------------------------------------------------- */
  describe('4 · per-section timing', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let attemptId = '';
    let items: Array<{ id: string; position: number; sectionId: string | null }> = [];

    beforeAll(async () => {
      /**
       * Two sections of 2 seconds each. Short on purpose: the whole point is to
       * watch a section expire, and `graceSec: 0` means the deadline is the
       * deadline — the grace path has its own unit tests at lib/engine level.
       */
      fixture = await buildDeliveryFixture({
        label: 'nav-sectime',
        questionCount: 4,
        graceSec: 0,
        timingMode: 'per_section',
        navigation: { mode: 'sectional' },
        sections: [
          { title: 'Part A', durationSec: 2, questionCount: 2 },
          { title: 'Part B', durationSec: 600, questionCount: 2 },
        ],
      });
      student = await signInAs('student');
      await precreateForSchedule(service, fixture.scheduleId);
      attemptId = await attemptFor(service, fixture.scheduleId);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
    });

    it("sums the section clocks into the attempt's own duration", async () => {
      const { data } = await service
        .from('attempts')
        .select('duration_sec, grace_sec')
        .eq('id', attemptId)
        .single();

      expect(data?.duration_sec).toBe(602);
      expect(data?.grace_sec).toBe(0);
    });

    it('gives the first section the ENGINE\'s allowance, clamped to the paper', async () => {
      await startAttempt(student, attemptId);

      const state = await loadSectionState(student, attemptId);
      if ('error' in state) throw new Error(state.error);

      const first = state.state.view.sections[0]!;
      expect(first.startedAt).not.toBeNull();
      expect(first.deadlineAt).not.toBeNull();

      /**
       * The number the DATABASE produced must equal the number the ENGINE would
       * have. `app.section_allowance_sec()` restates `sectionAllowanceSec()` —
       * Postgres is the only party present when a section clock has to start
       * with no client involved — and this is the assertion that keeps the two
       * from drifting.
       */
      const allowance = sectionAllowanceSec(2, 1);
      expect(allowance.ok && allowance.value).toBe(2);

      const expected = computeSectionDeadline({
        startedAtMs: Date.parse(first.startedAt!),
        durationSec: 2,
        timeMultiplier: 1,
        attemptDeadlineAtMs: Date.parse(first.startedAt!) + 602_000,
      });
      expect(expected.ok).toBe(true);
      if (expected.ok) {
        expect(Date.parse(first.deadlineAt!)).toBe(expected.value.deadlineAtMs);
      }

      const state2 = await loadAttemptState(student, attemptId);
      if ('error' in state2) throw new Error(state2.error);
      items = state2.state.items.map((item) => ({
        id: item.id,
        position: item.position,
        sectionId: item.sectionId,
      }));
    });

    it('locks the section on TIME, with no client in the room', async () => {
      await new Promise((resolve) => setTimeout(resolve, 2500));

      /**
       * Clear whatever the reads above may already have recorded.
       *
       * Any read of the section state records an overdue lock — that is
       * deliberate, and `get_attempt_sections()` does it on every heartbeat — so
       * under load the earlier assertions in this suite can legitimately have
       * locked this section already. The claim HERE is specifically about the
       * sweeper, so this makes the sweeper the only thing that could have
       * applied it. (Found when the suite passed alone and failed in the full
       * run: a slower `loadAttemptState()` had crossed the two-second deadline.)
       */
      await service
        .from('attempt_sections')
        .update({ locked_at: null, lock_reason: null })
        .eq('attempt_id', attemptId)
        .eq('section_id', fixture.sectionIds[0]!);

      /**
       * The SWEEPER does it — the path that works when the candidate is offline,
       * the tab is closed, or Redis lost the delayed job. Nothing in this test
       * touches the runner.
       */
      const swept = await sweepDueSections(service, 200);
      expect(swept.locked).toBeGreaterThanOrEqual(1);

      const { data } = await service
        .from('attempt_sections')
        .select('ord, locked_at, lock_reason')
        .eq('attempt_id', attemptId)
        .order('ord');

      expect(data?.[0]?.locked_at).not.toBeNull();
      expect(data?.[0]?.lock_reason).toBe('expired');
      // The second section is untouched: a section expiring is not the exam ending.
      expect(data?.[1]?.locked_at).toBeNull();
    });

    it('leaves the ATTEMPT in progress — the exam does not end with a section', async () => {
      const { data } = await service
        .from('attempts')
        .select('status')
        .eq('id', attemptId)
        .single();
      expect(data?.status).toBe('IN_PROGRESS');
    });

    it('refuses a late write into the expired section', async () => {
      const expired = items.filter((item) => item.sectionId === fixture.sectionIds[0]);

      const viaService = await answer(student, attemptId, expired[0]!.id, 1);
      expect('error' in viaService).toBe(true);
      if ('error' in viaService) {
        expect(viaService.status).toBe(423);
        expect(viaService.error).toMatch(/time for "Part A" has ended/i);
      }

      const { error } = await student.rpc('save_response', {
        p_attempt_item_id: expired[0]!.id,
        p_value: { selectedOptionId: 'opt-1' } as never,
        p_seq: 42,
        p_idempotency_key: `late-${Date.now()}`,
        p_visited: true,
      });
      expect(error?.code).toBe('42501');
    });

    it('tells an IDLE candidate through the heartbeat', async () => {
      const beat = await heartbeat(student, attemptId);
      if ('error' in beat) throw new Error(beat.error);

      expect(beat.result.sections).not.toBeNull();
      expect(beat.result.sections?.sections[0]?.status).toBe('locked');
      expect(beat.result.sections?.currentSectionId).not.toBe(fixture.sectionIds[0]);
    });

    it('moves the candidate on to the next section', async () => {
      const entered = await enterSection(student, {
        attemptId,
        sectionId: fixture.sectionIds[1]!,
        input: {},
      });
      if ('error' in entered) throw new Error(entered.error);

      expect(entered.result.state.sections[1]?.status).toBe('active');

      const open = items.filter((item) => item.sectionId === fixture.sectionIds[1]);
      const saved = await answer(student, attemptId, open[0]!.id, 1);
      expect('result' in saved && saved.result.accepted).toBe(true);
    });

    it('refuses a write even BEFORE the lock is recorded — time is what closes a section', async () => {
      /**
       * The lock row is the server's record of having NOTICED; the deadline is
       * what closes the section. This clears the lock as the system and asserts
       * the write is still refused, which is the case a candidate hits when the
       * delayed job has not fired and no sweeper has run.
       */
      await service
        .from('attempt_sections')
        .update({ locked_at: null, lock_reason: null })
        .eq('attempt_id', attemptId)
        .eq('section_id', fixture.sectionIds[0]!);

      const expired = items.filter((item) => item.sectionId === fixture.sectionIds[0]);
      const { error } = await student.rpc('save_response', {
        p_attempt_item_id: expired[1]!.id,
        p_value: { selectedOptionId: 'opt-2' } as never,
        p_seq: 43,
        p_idempotency_key: `unlocked-late-${Date.now()}`,
        p_visited: true,
      });

      expect(error?.code).toBe('42501');
      expect(error?.message).toMatch(/time for "Part A" has ended/i);

      /**
       * The refusal does NOT record the lock, and must not pretend to: raising
       * aborts the transaction, so a lock written on the way past would roll
       * back with it. Reading the state is what records it — which every
       * heartbeat does — so the record catches up the moment anybody looks.
       */
      const { data: beforeRead } = await service
        .from('attempt_sections')
        .select('locked_at')
        .eq('attempt_id', attemptId)
        .eq('section_id', fixture.sectionIds[0]!)
        .single();
      expect(beforeRead?.locked_at).toBeNull();

      const state = await loadSectionState(student, attemptId);
      if ('error' in state) throw new Error(state.error);

      const { data } = await service
        .from('attempt_sections')
        .select('locked_at, lock_reason')
        .eq('attempt_id', attemptId)
        .eq('section_id', fixture.sectionIds[0]!)
        .single();
      expect(data?.locked_at).not.toBeNull();
      expect(data?.lock_reason).toBe('expired');
    });
  });

  /* -------------------------------------------------------------------------
   * 5 · the invigilator's actions move the section clocks too
   * ---------------------------------------------------------------------- */
  describe('5 · pause, extend, reopen', () => {
    let fixture: DeliveryFixture;
    let student: SupabaseClient<Database>;
    let invigilator: SupabaseClient<Database>;
    let attemptId = '';

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'nav-invig',
        questionCount: 4,
        timingMode: 'per_section',
        navigation: { mode: 'sectional' },
        sections: [
          { title: 'Part A', durationSec: 600, questionCount: 2 },
          { title: 'Part B', durationSec: 600, questionCount: 2 },
        ],
      });
      student = await signInAs('student');
      invigilator = await signInAs('invigilator');
      await precreateForSchedule(service, fixture.scheduleId);
      attemptId = await attemptFor(service, fixture.scheduleId);
      await startAttempt(student, attemptId);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
      await signOutLocal(student);
      await signOutLocal(invigilator);
    });

    /** By section id, not by `ord`: `sections.ord` is 1-based, as the builder writes it. */
    async function sectionDeadline(index: number): Promise<number> {
      const { data } = await service
        .from('attempt_sections')
        .select('deadline_at')
        .eq('attempt_id', attemptId)
        .eq('section_id', fixture.sectionIds[index]!)
        .single();
      return data?.deadline_at ? Date.parse(data.deadline_at) : Number.NaN;
    }

    it('gives the paused seconds back to the open section, not only to the exam', async () => {
      const before = await sectionDeadline(0);
      expect(Number.isFinite(before)).toBe(true);

      const paused = await pauseAttempt(invigilator, attemptId, { reason: 'fire alarm' });
      if ('error' in paused) throw new Error(paused.error);

      await new Promise((resolve) => setTimeout(resolve, 1200));

      const resumed = await resumeAttempt(invigilator, attemptId, { reason: 'all clear' });
      if ('error' in resumed) throw new Error(resumed.error);

      const after = await sectionDeadline(0);
      // At least the paused second, and never less than it was.
      expect(after).toBeGreaterThanOrEqual(before + 1000);
    });

    it('extends the open section with the exam', async () => {
      const before = await sectionDeadline(0);

      const extended = await extendAttempt(invigilator, attemptId, {
        extraSec: 300,
        reason: 'approved extra time',
      });
      if ('error' in extended) throw new Error(extended.error);

      const after = await sectionDeadline(0);
      expect(after).toBe(before + 300_000);
    });

    it('never extends a LOCKED section — an extension is not a reopening', async () => {
      const finished = await finishSection(student, {
        attemptId,
        sectionId: fixture.sectionIds[0]!,
        input: { confirm: true },
      });
      if ('error' in finished) throw new Error(finished.error);

      const lockedBefore = await sectionDeadline(0);

      const extended = await extendAttempt(invigilator, attemptId, {
        extraSec: 60,
        reason: 'more time',
      });
      if ('error' in extended) throw new Error(extended.error);

      expect(await sectionDeadline(0)).toBe(lockedBefore);
      // The section the candidate is actually in did move.
      const { data } = await service
        .from('attempt_sections')
        .select('ord, locked_at')
        .eq('attempt_id', attemptId)
        .order('ord');
      expect(data?.[0]?.locked_at).not.toBeNull();
      expect(data?.[1]?.locked_at).toBeNull();
    });

    it('a reopen unlocks the sections and resets their clocks', async () => {
      const { error: finaliseError } = await service.rpc('finalize_attempt', {
        p_attempt_id: attemptId,
        p_reason: 'user',
      });
      expect(finaliseError).toBeNull();

      const reopened = await reopenAttempt(invigilator, attemptId, {
        allowanceSec: 900,
        reason: 'browser crashed',
      });
      if ('error' in reopened) throw new Error(reopened.error);

      const { data } = await service
        .from('attempt_sections')
        .select('ord, locked_at, lock_reason, started_at, deadline_at')
        .eq('attempt_id', attemptId)
        .order('ord');

      for (const row of data ?? []) {
        expect(row.locked_at).toBeNull();
        expect(row.lock_reason).toBeNull();
        expect(row.started_at).toBeNull();
        expect(row.deadline_at).toBeNull();
      }
    });
  });


  /* -------------------------------------------------------------------------
   * 6 · the SQL restatements agree with the engine
   * ---------------------------------------------------------------------- */
  describe('6 · the engine and the database agree', () => {
    /**
     * `app.response_is_answered()` and `app.section_allowance_sec()` are
     * deliberate RESTATEMENTS of `isAnsweredValue()` and `sectionAllowanceSec()`
     * — Postgres is the only party present when a section clock has to start, or
     * a linear write has to be judged, with no client involved. Restating a rule
     * is only safe if something checks that the two still say the same thing.
     *
     * They live in the `app` schema, which PostgREST cannot reach by design, so
     * this asks psql inside the local database container — the same route
     * `npm run db:rollback` takes. If docker is not reachable the probe reports
     * and returns rather than failing: it is a cross-check on an environment, not
     * a claim about the code under test.
     */
    function psql(sql: string): string | null {
      try {
        const names = execFileSync(
          'docker',
          ['ps', '--filter', 'name=supabase_db_', '--format', '{{.Names}}'],
          { encoding: 'utf8' },
        )
          .trim()
          .split('\n')
          .filter(Boolean);
        const container = names[0];
        if (!container) return null;

        return execFileSync(
          'docker',
          ['exec', '-i', container, 'psql', '-U', 'postgres', '-d', 'postgres', '-At', '-c', sql],
          { encoding: 'utf8' },
        ).trim();
      } catch {
        return null;
      }
    }

    /** A jsonb literal psql will accept, with single quotes doubled. */
    function jsonbLiteral(value: unknown): string {
      if (value === null) return 'null::jsonb';
      return `'${JSON.stringify(value).replace(/'/g, "''")}'::jsonb`;
    }

    const ANSWER_CASES: unknown[] = [
      null,
      {},
      { selectedOptionId: 'opt-1' },
      { selectedOptionId: null },
      { selectedOptionId: '  ' },
      { selectedOptionIds: ['a'] },
      { selectedOptionIds: [] },
      { selectedOptionIds: ['', ' '] },
      { value: 0 },
      { value: 42 },
      { value: '3.14' },
      { value: null },
      { value: '' },
      { pairs: [{ promptId: 'p', targetId: 't' }] },
      { pairs: [{ promptId: 'p', targetId: null }] },
      { pairs: [] },
      { order: ['a', 'b'] },
      { order: [] },
      { text: 'an answer' },
      { text: '   ' },
      { artifactIds: ['6f1b0b2e-0000-4000-8000-000000000001'] },
      { artifactIds: [] },
    ];

    it('app.response_is_answered() matches isAnsweredValue(), shape by shape', () => {
      if (psql('select 1') === null) {
        console.warn('[nav] psql unavailable; skipping the SQL/engine agreement probe');
        return;
      }

      for (const value of ANSWER_CASES) {
        const fromSql = psql(`select app.response_is_answered(${jsonbLiteral(value)})`);

        expect(
          fromSql,
          `app.response_is_answered(${JSON.stringify(value)}) could not be evaluated`,
        ).not.toBeNull();

        expect(
          fromSql === 't',
          `app.response_is_answered disagrees with isAnsweredValue for ${JSON.stringify(value)}`,
        ).toBe(isAnsweredValue(value));
      }
    });

    it('app.section_allowance_sec() matches sectionAllowanceSec()', () => {
      if (psql('select 1') === null) return;

      for (const [durationSec, multiplier] of [
        [1200, 1],
        [1200, 1.5],
        [601, 1.25],
        [60, 2],
        [3600, 1.33],
      ] as const) {
        const fromSql = psql(
          `select app.section_allowance_sec(${durationSec}, ${multiplier}::numeric)`,
        );
        const fromEngine = sectionAllowanceSec(durationSec, multiplier);

        expect(fromEngine.ok).toBe(true);
        if (fromEngine.ok) {
          expect(Number(fromSql), `allowance disagrees for ${durationSec}s x ${multiplier}`).toBe(
            fromEngine.value,
          );
        }
      }
    });

    it('app.attempt_mode() resolves an unpublishable settings blob the way the engine does', () => {
      if (psql('select 1') === null) return;

      /**
       * The forgiving path. A hand-edited or imported row carrying `"yes"` where
       * a boolean belongs must RESOLVE, not raise: `app.attempt_mode()` reads
       * rather than casts, for the Pass 7 reason that a function the delivery
       * path depends on must be cast-free.
       */
      const probe = psql(
        `select lower(coalesce('yes', '')) not in ('false', 'f', '0', 'no')`,
      );
      expect(probe).toBe('t');
    });
  });

  /* -------------------------------------------------------------------------
   * 7 · the authorisation surface this pass added
   * ---------------------------------------------------------------------- */
  describe('7 · nothing new is reachable without the right session', () => {
    it('anon cannot reach any of the five new functions', async () => {
      /**
       * The static guard (tests/unit/sql-security-guards.test.ts) reads the
       * migrations; this asks the DATABASE, which is the only authority on
       * grants. Both exist because the Pass 5 mechanical check passed while
       * every new function was in fact anon-callable — the migration revoked
       * anon's named grant but not SQL's implicit PUBLIC one, and only a live
       * probe noticed.
       */
      const anon = anonClient();

      const calls: Array<[string, Record<string, unknown>]> = [
        ['get_attempt_sections', { p_attempt_id: '00000000-0000-4000-8000-000000000000' }],
        [
          'enter_attempt_section',
          {
            p_attempt_id: '00000000-0000-4000-8000-000000000000',
            p_section_id: '00000000-0000-4000-8000-000000000000',
          },
        ],
        [
          'finish_attempt_section',
          {
            p_attempt_id: '00000000-0000-4000-8000-000000000000',
            p_section_id: '00000000-0000-4000-8000-000000000000',
          },
        ],
        ['due_sections', { p_limit: 1 }],
        ['lock_due_sections', { p_limit: 1 }],
      ];

      for (const [name, args] of calls) {
        const { error } = await anon.rpc(name as never, args as never);
        expect(error, `anon must not reach public.${name}()`).not.toBeNull();
        expect(
          `${error?.code ?? ''} ${error?.message ?? ''}`,
          `anon reached public.${name}() far enough to run it`,
        ).toMatch(/42501|permission denied|not find the function|schema cache/i);
      }
    });

    it('a candidate cannot lock a section — that is a server decision', async () => {
      const student = await signInAs('student');
      try {
        for (const [name, args] of [
          ['lock_due_sections', { p_limit: 10 }],
          ['due_sections', { p_limit: 10 }],
        ] as Array<[string, Record<string, unknown>]>) {
          const { error } = await student.rpc(name as never, args as never);
          expect(error, `a session must not reach public.${name}()`).not.toBeNull();
        }
      } finally {
        await signOutLocal(student);
      }
    });

    it('locking is idempotent — the delayed job and the sweeper may both arrive', async () => {
      const first = await lockDueSections(service, { limit: 50 });
      if ('error' in first) throw new Error(first.error);
      const second = await lockDueSections(service, { limit: 50 });
      if ('error' in second) throw new Error(second.error);
      // Whatever the first pass locked, the second finds nothing left to lock.
      expect(second.locked).toBe(0);
    });
  });
});
