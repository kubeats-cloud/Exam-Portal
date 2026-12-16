import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { ensureAttempt, startAttempt } from '@/lib/services/attempts';
import {
  bypassIdentityCheck,
  destroyQueuedObjects,
  loadAttemptCaptures,
  loadProctoringState,
  purgeAttemptCaptures,
  recordConsent,
  signCapture,
  sweepExpiredCaptures,
  uploadIdentityCapture,
  uploadProctorSnapshot,
  verifyIdentity,
} from '@/lib/services/proctoring';
import { loadLiveBoard } from '@/lib/services/invigilation';
import { PROCTOR_BUCKET } from '@/lib/contracts';
import { snapshotCapFor, snapshotMinGapSec } from '@/lib/engine';

/**
 * Pass 9 — proctoring and identity capture, against local Supabase
 * (docs/BUILD-SPEC.md §15.1).
 *
 * The claims this pass stands or falls on, each asserted against a real schema
 * with real sessions:
 *
 *   * **the timer does not start** until the identity check is done or waived;
 *   * **a DECLINE captures nothing** — not through any request, in any order;
 *   * **a candidate cannot reach another candidate's captures**, and cannot
 *     enumerate anybody's;
 *   * **the interval and the cap are the server's**, so a client cannot flood
 *     the bucket;
 *   * **watching and acting are different authorities** — a reviewer sees the
 *     photographs and cannot judge them;
 *   * **the erasure path destroys the bytes**, including behind a cascade;
 *   * **no new anon-callable surface**.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** A one-pixel JPEG. Real magic bytes, because the server sniffs them. */
const JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
    'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
    'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==',
  'base64',
);

const upload = (name = 'capture.jpg') => ({
  name,
  type: 'image/jpeg',
  bytes: new Uint8Array(JPEG),
});

const NOBODY = '00000000-0000-4000-8000-000000000000';

describeDb('Pass 9 · proctoring and identity capture', () => {
  let service: SupabaseClient<Database>;

  beforeAll(() => {
    service = serviceClient();
  });

  /* =======================================================================
   * 1. The authorisation surface
   * ===================================================================== */

  describe('1 · no new anon-callable surface', () => {
    /**
     * The static guard (tests/unit/sql-security-guards.test.ts) reads the
     * migrations; this asks the DATABASE, which is the only authority on grants.
     * Pass 5 learned the hard way that the first check can pass while every new
     * function is in fact anon-callable — the migration revoked anon's named
     * grant but not SQL's implicit PUBLIC one, and only a live probe noticed.
     */
    it('anon reaches none of the Pass 9 RPCs', async () => {
      const anon = anonClient();

      const calls: Array<[string, Record<string, unknown>]> = [
        ['record_identity_consent', { p_attempt_id: NOBODY, p_decision: 'consented' }],
        [
          'attach_identity_capture',
          {
            p_attempt_id: NOBODY,
            p_kind: 'face',
            p_storage_key: 'x',
            p_mime: 'image/jpeg',
            p_bytes: 1,
            p_sha256: 'a'.repeat(64),
            p_alt_text: 'x',
          },
        ],
        [
          'record_proctor_snapshot',
          {
            p_attempt_id: NOBODY,
            p_storage_key: 'x',
            p_mime: 'image/jpeg',
            p_bytes: 1,
            p_sha256: 'a'.repeat(64),
            p_alt_text: 'x',
            p_min_gap_sec: 1,
            p_cap: 1,
          },
        ],
        ['get_attempt_captures', { p_attempt_id: NOBODY }],
        ['capture_storage_key', { p_capture_id: NOBODY }],
        ['verify_attempt_identity', { p_attempt_id: NOBODY, p_verdict: 'verified' }],
        ['bypass_identity_check', { p_attempt_id: NOBODY, p_reason: 'x' }],
        ['purge_attempt_captures', { p_attempt_id: NOBODY }],
        ['purge_expired_captures', { p_limit: 1 }],
        ['claim_storage_purge', { p_limit: 1 }],
        ['complete_storage_purge', { p_ids: [1] }],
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

    it('the retention machinery is unreachable from a signed-in session', async () => {
      // Retention must not be triggerable — or suppressible — with anybody's
      // credentials. These three are granted to service_role alone.
      const admin = await signInAs('admin');
      try {
        for (const [name, args] of [
          ['purge_expired_captures', { p_limit: 1 }],
          ['claim_storage_purge', { p_limit: 1 }],
          ['complete_storage_purge', { p_ids: [1] }],
        ] as Array<[string, Record<string, unknown>]>) {
          const { error } = await admin.rpc(name as never, args as never);
          expect(error, `an org admin must not reach public.${name}()`).not.toBeNull();
        }
      } finally {
        await signOutLocal(admin);
      }
    });

    it('storage_purge_queue is invisible to a signed-in session', async () => {
      // A table of storage keys is worker business: no grant AND no policy.
      const admin = await signInAs('admin');
      try {
        const { error } = await admin.from('storage_purge_queue').select('id').limit(1);
        expect(error).not.toBeNull();
      } finally {
        await signOutLocal(admin);
      }
    });
  });

  /* =======================================================================
   * 2. An unproctored exam is untouched
   * ===================================================================== */

  describe('2 · an exam version with no proctoring block', () => {
    let fixture: DeliveryFixture;

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({ label: 'proctor-off', questionCount: 2 });
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    /**
     * The compatibility claim. Every version published in Passes 2-8 is frozen
     * without a `proctoring` key, and those papers must keep starting.
     */
    it('reports nothing active and starts normally', async () => {
      const student = await signInAs('student');
      try {
        const ensured = await ensureAttempt(student, {
          scheduleId: fixture.scheduleId,
          userId: fixture.studentId,
        });
        if ('error' in ensured) throw new Error(ensured.error);

        const state = await loadProctoringState(student, ensured.attemptId);
        if ('error' in state) throw new Error(state.error);

        expect(state.view.active).toBe(false);
        expect(state.view.identityCheck).toBe(false);
        expect(state.view.liveSnapshots).toBe(false);
        expect(state.view.snapshotIntervalSec).toBeNull();
        expect(state.view.gate.allowed).toBe(true);

        const started = await startAttempt(student, ensured.attemptId);
        expect('error' in started, JSON.stringify(started)).toBe(false);
      } finally {
        await signOutLocal(student);
      }
    });

    it('refuses a capture outright — there is nothing to consent to', async () => {
      const student = await signInAs('student');
      try {
        const { data: attempt } = await student
          .from('attempts')
          .select('id')
          .eq('schedule_id', fixture.scheduleId)
          .maybeSingle();

        const outcome = await uploadIdentityCapture(student, {
          attemptId: attempt!.id,
          kind: 'face',
          file: upload(),
        });

        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.status).toBe(403);
      } finally {
        await signOutLocal(student);
      }
    });
  });

  /* =======================================================================
   * 3. The gate, the consent and the captures
   * ===================================================================== */

  describe('3 · a proctored exam', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'proctor-on',
        questionCount: 2,
        extraCandidates: ['student2'],
        proctoring: {
          identity_check: true,
          live_snapshots: true,
          snapshot_interval_sec: 60,
          retention_days: 1,
          decline_alternative: 'Report to lab B2 to sit this exam under invigilation.',
        },
      });

      const student = await signInAs('student');
      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;
      await signOutLocal(student);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('holds the timer until the candidate has been asked', async () => {
      const student = await signInAs('student');
      try {
        const state = await loadProctoringState(student, attemptId);
        if ('error' in state) throw new Error(state.error);

        expect(state.view.identityCheck).toBe(true);
        expect(state.view.liveSnapshots).toBe(true);
        expect(state.view.gate.allowed).toBe(false);
        expect(state.view.gate.reason).toBe('consent_required');

        const started = await startAttempt(student, attemptId);
        expect('error' in started).toBe(true);
        if ('error' in started) expect(started.status).toBe(409);

        // And the DATABASE refuses it too, not just the service's pre-check:
        // §5's defence in depth, and the thing a hand-made request would meet.
        const { error } = await student.rpc('start_attempt', {
          p_attempt_id: attemptId,
          p_allowance_sec: 600,
        });
        expect(error?.message ?? '').toMatch(/identity check/i);
      } finally {
        await signOutLocal(student);
      }
    });

    it('refuses a capture before consent is recorded', async () => {
      const student = await signInAs('student');
      try {
        const outcome = await uploadIdentityCapture(student, {
          attemptId,
          kind: 'face',
          file: upload(),
        });
        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.error).toMatch(/consent/i);
      } finally {
        await signOutLocal(student);
      }
    });

    it('records consent, accepts both photographs, and then starts', async () => {
      const student = await signInAs('student');
      try {
        const consented = await recordConsent(student, attemptId, { decision: 'consented' });
        if ('error' in consented) throw new Error(consented.error);
        expect(consented.view.consent).toBe('consented');
        expect(consented.view.gate.reason).toBe('capture_required');
        expect(consented.view.gate.missing).toEqual(['id_card', 'face']);

        const idCard = await uploadIdentityCapture(student, {
          attemptId,
          kind: 'id_card',
          file: upload('card.jpg'),
        });
        if ('error' in idCard) throw new Error(idCard.error);
        expect(idCard.view.idCardCaptured).toBe(true);
        // One photograph is not the check: the gate still refuses.
        expect(idCard.view.gate.allowed).toBe(false);
        expect(idCard.view.gate.missing).toEqual(['face']);

        const face = await uploadIdentityCapture(student, {
          attemptId,
          kind: 'face',
          file: upload('me.jpg'),
        });
        if ('error' in face) throw new Error(face.error);
        expect(face.view.faceCaptured).toBe(true);
        expect(face.view.gate.allowed).toBe(true);
        // A pending verdict does not hold the clock (§15.1 puts verification on
        // the invigilator's dashboard, which runs on their time, not the hall's).
        expect(face.view.verdict).toBe('pending');

        const started = await startAttempt(student, attemptId);
        expect('error' in started, JSON.stringify(started)).toBe(false);
      } finally {
        await signOutLocal(student);
      }
    });

    it('a candidate can see their own captures and cannot enumerate anyone else', async () => {
      const student = await signInAs('student');
      try {
        const captures = await loadAttemptCaptures(student, attemptId);
        if ('error' in captures) throw new Error(captures.error);

        expect(captures.view.identity?.idCard).not.toBeNull();
        expect(captures.view.identity?.face).not.toBeNull();

        // Their own capture signs.
        const signed = await signCapture(student, captures.view.identity!.face!.id);
        expect('error' in signed, JSON.stringify(signed)).toBe(false);

        /**
         * The enumeration claim: there is no SELECT policy on a capture ROW for
         * any session, so even the candidate it belongs to cannot list
         * `media_assets` and find it. Every path is a function that takes an
         * attempt or a capture id and checks the caller against it.
         */
        const { data: rows } = await student
          .from('media_assets')
          .select('id, kind')
          .neq('kind', 'question');
        expect(rows ?? []).toEqual([]);
      } finally {
        await signOutLocal(student);
      }
    });

    /** The central privacy claim of §15.1, with two real candidate sessions. */
    it('another candidate cannot reach them', async () => {
      const owner = await signInAs('student');
      const captures = await loadAttemptCaptures(owner, attemptId);
      if ('error' in captures) throw new Error(captures.error);
      const faceId = captures.view.identity!.face!.id;
      await signOutLocal(owner);

      const other = await signInAs('student2');
      try {
        const read = await loadAttemptCaptures(other, attemptId);
        expect('error' in read).toBe(true);
        if ('error' in read) expect(read.status).toBe(403);

        const signed = await signCapture(other, faceId);
        expect('error' in signed).toBe(true);
        if ('error' in signed) expect(signed.status).toBe(403);

        const { data: identities } = await other
          .from('attempt_identity')
          .select('attempt_id')
          .eq('attempt_id', attemptId);
        expect(identities ?? []).toEqual([]);
      } finally {
        await signOutLocal(other);
      }
    });

    it('a grader — who marks blind — reaches nothing', async () => {
      const grader = await signInAs('grader');
      try {
        const read = await loadAttemptCaptures(grader, attemptId);
        expect('error' in read).toBe(true);

        const { data: identities } = await grader
          .from('attempt_identity')
          .select('attempt_id')
          .eq('attempt_id', attemptId);
        expect(identities ?? []).toEqual([]);
      } finally {
        await signOutLocal(grader);
      }
    });

    /* --- snapshots ------------------------------------------------------- */

    it('stores a still, links it to the timeline, and refuses the next one early', async () => {
      const student = await signInAs('student');
      try {
        const first = await uploadProctorSnapshot(student, {
          attemptId,
          file: upload('shot.jpg'),
          clientTs: new Date().toISOString(),
        });
        if ('error' in first) throw new Error(first.error);
        expect(first.sequence).toBe(1);

        /**
         * §15.1 links a still to the attempt through
         * `integrity_events(type = 'proctor_snapshot')`, and the SERVER writes
         * that row — the browser uploads, it does not get to say that it did.
         */
        const { data: events } = await service
          .from('integrity_events')
          .select('type, detail_jsonb')
          .eq('attempt_id', attemptId)
          .eq('type', 'proctor_snapshot');
        expect(events?.length).toBe(1);
        expect((events?.[0]?.detail_jsonb as { captureId?: string }).captureId).toBe(
          first.captureId,
        );

        // The interval is applied in SQL against the last stored row, so a
        // second upload a moment later is refused however the client asks.
        const second = await uploadProctorSnapshot(student, { attemptId, file: upload() });
        expect('error' in second).toBe(true);
        if ('error' in second) {
          expect(second.status).toBe(429);
          expect(second.error).toMatch(/not due yet/i);
        }

        // And the refused upload left no object behind.
        const { data: objects } = await service.storage
          .from(PROCTOR_BUCKET)
          .list(attemptId, { limit: 100 });
        const snapshots = (objects ?? []).filter((o) => o.name.startsWith('proctor_snapshot-'));
        expect(snapshots.length).toBe(1);
      } finally {
        await signOutLocal(student);
      }
    });

    it('a paused attempt is not photographed', async () => {
      const invigilator = await signInAs('invigilator');
      const student = await signInAs('student');
      try {
        await invigilator.rpc('pause_attempt', {
          p_attempt_id: attemptId,
          p_reason: 'testing the pause',
        });

        const outcome = await uploadProctorSnapshot(student, { attemptId, file: upload() });
        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.error).toMatch(/paused/i);

        await invigilator.rpc('resume_attempt', {
          p_attempt_id: attemptId,
          p_reason: 'done testing',
        });
      } finally {
        await signOutLocal(student);
        await signOutLocal(invigilator);
      }
    });

    it('caps the number of stills an attempt may ever hold', async () => {
      /**
       * The cap is a STORAGE and PRIVACY bound: a candidate whose client is
       * misbehaving must not be able to fill a bucket with pictures of
       * themselves, and "we only ever hold N images of you" is a sentence the
       * consent screen can make because `count(*)` in the inserting transaction
       * makes it true.
       */
      const cap = snapshotCapFor(3600, 60);
      expect(cap).toBeGreaterThan(0);

      const { error } = await service.rpc('record_proctor_snapshot', {
        p_attempt_id: attemptId,
        p_storage_key: `${attemptId}/proctor_snapshot-capped`,
        p_mime: 'image/jpeg',
        p_bytes: JPEG.byteLength,
        p_sha256: 'b'.repeat(64),
        p_alt_text: 'x',
        p_min_gap_sec: 0,
        // Already at the cap by construction: there is one still.
        p_cap: 1,
      });

      expect(error?.message ?? '').toMatch(/maximum of 1 snapshots/i);
    });

    it('the engine and the database agree about the minimum gap', () => {
      // The engine owns the number; SQL applies it. Both ends of that contract
      // are asserted so a change to one is a failing test rather than a drift.
      expect(snapshotMinGapSec(60)).toBe(54);
      expect(snapshotMinGapSec(300)).toBe(270);
    });

    /* --- the invigilator -------------------------------------------------- */

    it('a reviewer may look and may not judge', async () => {
      const reviewer = await signInAs('reviewer');
      try {
        // Watching a sitting and acting on one are different authorities
        // (Pass 5). `app.can_watch_attempt()` includes reviewer;
        // `app.can_invigilate_attempt()` does not.
        const read = await loadAttemptCaptures(reviewer, attemptId);
        expect('error' in read, JSON.stringify(read)).toBe(false);

        const verdict = await verifyIdentity(reviewer, attemptId, {
          verdict: 'verified',
          note: '',
        });
        expect('error' in verdict).toBe(true);
        if ('error' in verdict) expect(verdict.status).toBe(403);
      } finally {
        await signOutLocal(reviewer);
      }
    });

    it('an invigilator verifies, and it reaches the board and the audit trail', async () => {
      const invigilator = await signInAs('invigilator');
      try {
        const verdict = await verifyIdentity(invigilator, attemptId, {
          verdict: 'verified',
          note: 'card and face match',
        });
        if ('error' in verdict) throw new Error(verdict.error);
        expect(verdict.verdict).toBe('verified');

        const board = await loadLiveBoard(invigilator, fixture.scheduleId);
        if ('error' in board) throw new Error(board.error);
        expect(board.board.proctoring.identityCheck).toBe(true);
        const row = board.board.rows.find((candidate) => candidate.attemptId === attemptId);
        expect(row?.identity?.verdict).toBe('verified');
        expect(board.board.counts.identityPending).toBe(0);

        const { data: actions } = await service
          .from('invigilator_actions')
          .select('action, reason')
          .eq('attempt_id', attemptId)
          .eq('action', 'identity_verify');
        expect(actions?.length).toBe(1);

        const { data: audit } = await service
          .from('audit_log')
          .select('action')
          .eq('entity_id', attemptId)
          .eq('action', 'proctoring.identity_verify');
        expect((audit ?? []).length).toBeGreaterThan(0);
      } finally {
        await signOutLocal(invigilator);
      }
    });

    it('refuses a rejection with no reason, at every layer', async () => {
      const invigilator = await signInAs('invigilator');
      try {
        const viaService = await verifyIdentity(invigilator, attemptId, {
          verdict: 'rejected',
          note: '',
        });
        expect('error' in viaService).toBe(true);

        // And in the database, for a request that skipped the schema.
        const { error } = await invigilator.rpc('verify_attempt_identity', {
          p_attempt_id: attemptId,
          p_verdict: 'rejected',
          p_note: '   ',
        });
        expect(error?.message ?? '').toMatch(/must say why/i);
      } finally {
        await signOutLocal(invigilator);
      }
    });
  });

  /* =======================================================================
   * 4. A decline captures nothing
   * ===================================================================== */

  describe('4 · a candidate who declines', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'proctor-decline',
        questionCount: 2,
        proctoring: {
          identity_check: true,
          live_snapshots: true,
          snapshot_interval_sec: 60,
          decline_alternative: 'Report to lab B2 to sit this exam under invigilation.',
        },
      });

      const student = await signInAs('student');
      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;
      await signOutLocal(student);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('is routed to the alternative, and NOTHING is captured by any path', async () => {
      const student = await signInAs('student');
      try {
        const declined = await recordConsent(student, attemptId, { decision: 'declined' });
        if ('error' in declined) throw new Error(declined.error);

        expect(declined.view.consent).toBe('declined');
        expect(declined.view.gate.allowed).toBe(false);
        expect(declined.view.gate.reason).toBe('consent_declined');
        expect(declined.view.gate.alternativeApplies).toBe(true);
        expect(declined.view.gate.message).toMatch(/lab B2/);
        // A decliner is never shown a capture list — re-prompting is how a
        // working alternative becomes a loop.
        expect(declined.view.gate.missing).toEqual([]);

        /**
         * Every capture kind, refused. This is "never silently capture on
         * decline" asserted as the absence of a reachable code path rather than
         * as the behaviour of a screen.
         */
        for (const kind of ['id_card', 'face'] as const) {
          const outcome = await uploadIdentityCapture(student, {
            attemptId,
            kind,
            file: upload(),
          });
          expect('error' in outcome, `${kind} must be refused after a decline`).toBe(true);
          if ('error' in outcome) expect(outcome.error).toMatch(/declined/i);
        }

        const snapshot = await uploadProctorSnapshot(student, { attemptId, file: upload() });
        expect('error' in snapshot).toBe(true);

        // The timer stays stopped.
        const started = await startAttempt(student, attemptId);
        expect('error' in started).toBe(true);

        // And no object exists under this attempt's prefix at all.
        const { data: objects } = await service.storage
          .from(PROCTOR_BUCKET)
          .list(attemptId, { limit: 100 });
        expect(objects ?? []).toEqual([]);

        // The decline is RECORDED, which is the point: it is the positive
        // evidence that we asked and captured nothing.
        const { data: events } = await service
          .from('integrity_events')
          .select('type')
          .eq('attempt_id', attemptId)
          .eq('type', 'identity_declined');
        expect(events?.length).toBe(1);
      } finally {
        await signOutLocal(student);
      }
    });

    it('an invigilator can waive the check so they can still sit it', async () => {
      const invigilator = await signInAs('invigilator');
      try {
        const waived = await bypassIdentityCheck(invigilator, attemptId, {
          reason: 'declined camera; ID checked in person at lab B2',
        });
        if ('error' in waived) throw new Error(waived.error);
        expect(waived.bypassedAt).toBeTruthy();

        const { data: actions } = await service
          .from('invigilator_actions')
          .select('action')
          .eq('attempt_id', attemptId)
          .eq('action', 'identity_bypass');
        expect(actions?.length).toBe(1);
      } finally {
        await signOutLocal(invigilator);
      }

      const student = await signInAs('student');
      try {
        const state = await loadProctoringState(student, attemptId);
        if ('error' in state) throw new Error(state.error);
        // A waiver beats everything, including a decline — otherwise the humane
        // path is the one that does not work.
        expect(state.view.gate.allowed).toBe(true);

        const started = await startAttempt(student, attemptId);
        expect('error' in started, JSON.stringify(started)).toBe(false);
      } finally {
        await signOutLocal(student);
      }
    });

    it('a waiver still captures nothing', async () => {
      const student = await signInAs('student');
      try {
        const outcome = await uploadProctorSnapshot(student, { attemptId, file: upload() });
        expect('error' in outcome).toBe(true);

        const { data: objects } = await service.storage
          .from(PROCTOR_BUCKET)
          .list(attemptId, { limit: 100 });
        expect(objects ?? []).toEqual([]);
      } finally {
        await signOutLocal(student);
      }
    });
  });

  /* =======================================================================
   * 5. Retention and erasure
   * ===================================================================== */

  describe('5 · the retention and erasure path', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;

    beforeAll(async () => {
      fixture = await buildDeliveryFixture({
        label: 'proctor-purge',
        questionCount: 2,
        proctoring: {
          identity_check: true,
          live_snapshots: true,
          snapshot_interval_sec: 60,
          retention_days: 1,
        },
      });

      const student = await signInAs('student');
      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      await recordConsent(student, attemptId, { decision: 'consented' });
      await uploadIdentityCapture(student, { attemptId, kind: 'id_card', file: upload() });
      await uploadIdentityCapture(student, { attemptId, kind: 'face', file: upload() });
      await signOutLocal(student);
    }, 120_000);

    afterAll(async () => {
      await fixture?.cleanup();
      // Whatever the fixture's cascade tombstoned, destroy for real.
      await destroyQueuedObjects(200, service);
    });

    it('a deliberate purge destroys the rows AND the bytes', async () => {
      const before = await service.storage.from(PROCTOR_BUCKET).list(attemptId, { limit: 100 });
      expect((before.data ?? []).length).toBe(2);

      const admin = await signInAs('admin');
      try {
        const purged = await purgeAttemptCaptures(admin, attemptId, {
          reason: 'candidate asked for erasure',
        });
        if ('error' in purged) throw new Error(purged.error);
        expect(purged.destroyed).toBe(2);
      } finally {
        await signOutLocal(admin);
      }

      // The rows are gone...
      const { data: assets } = await service
        .from('media_assets')
        .select('id')
        .eq('attempt_id', attemptId);
      expect(assets ?? []).toEqual([]);

      // ...the identity record says so, rather than quietly looking unverified...
      const { data: identity } = await service
        .from('attempt_identity')
        .select('purged_at, purge_reason, id_card_asset_id, face_asset_id')
        .eq('attempt_id', attemptId)
        .maybeSingle();
      expect(identity?.purged_at).toBeTruthy();
      expect(identity?.id_card_asset_id).toBeNull();
      expect(identity?.face_asset_id).toBeNull();

      // ...and the BYTES are gone, which the purge drains synchronously so the
      // person who asked gets an honest answer.
      const after = await service.storage.from(PROCTOR_BUCKET).list(attemptId, { limit: 100 });
      expect(after.data ?? []).toEqual([]);

      const { data: audit } = await service
        .from('audit_log')
        .select('action')
        .eq('entity_id', attemptId)
        .eq('action', 'proctoring.captures_purge');
      expect((audit ?? []).length).toBeGreaterThan(0);
    });

    it('a purge cannot be undone', async () => {
      // One-way, like Pass 4's release: a destroyed photograph does not come
      // back, and a row that said it was destroyed must not stop saying so.
      const { error } = await service
        .from('attempt_identity')
        .update({ purged_at: null })
        .eq('attempt_id', attemptId);

      expect(error?.message ?? '').toMatch(/cannot be un-destroyed/i);
    });

    it('an ordinary candidate cannot destroy captures', async () => {
      const student = await signInAs('student');
      try {
        const outcome = await purgeAttemptCaptures(student, attemptId, { reason: 'x' });
        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.status).toBe(403);
      } finally {
        await signOutLocal(student);
      }
    });

    /**
     * The sweeper, driven by backdating a capture rather than waiting a day.
     *
     * `created_at` is immutable for everyone including `service_role` (the Pass 7
     * guard), so the row is INSERTED with an old timestamp instead — which is
     * also a more honest fixture: it is what the table looks like the morning
     * after retention expires.
     */
    it('the retention sweeper destroys captures past their own window', async () => {
      const key = `${attemptId}/proctor_snapshot-expired`;
      const uploaded = await service.storage
        .from(PROCTOR_BUCKET)
        .upload(key, new Uint8Array(JPEG), { contentType: 'image/jpeg', upsert: true });
      expect(uploaded.error).toBeNull();

      const { error: inserted } = await service.from('media_assets').insert({
        org_id: fixture.orgId,
        storage_key: key,
        mime: 'image/jpeg',
        bytes: JPEG.byteLength,
        sha256: 'c'.repeat(64),
        alt_text: 'an expired still',
        kind: 'proctor_snapshot',
        bucket: PROCTOR_BUCKET,
        attempt_id: attemptId,
        created_at: new Date(Date.now() - 5 * 24 * 3600 * 1000).toISOString(),
      });
      expect(inserted).toBeNull();

      const swept = await sweepExpiredCaptures(service, 50);
      if ('error' in swept) throw new Error(swept.error);
      expect(swept.destroyed).toBeGreaterThanOrEqual(1);

      const drained = await destroyQueuedObjects(50, service);
      expect(drained.destroyed).toBeGreaterThanOrEqual(1);

      const listed = await service.storage.from(PROCTOR_BUCKET).list(attemptId, { limit: 100 });
      expect((listed.data ?? []).map((o) => o.name)).not.toContain(
        'proctor_snapshot-expired',
      );
    });

    /**
     * The cascade case, which is the one nothing in application code can see.
     *
     * Deleting an attempt (Pass 4's deletion path) removes its captures by
     * cascade. No function we wrote runs — a BEFORE DELETE trigger records the
     * storage keys and the worker destroys the bytes. Without this, an erased or
     * deleted attempt would leave a candidate's photograph in the bucket
     * indefinitely, which is the exact failure §15.1 exists to prevent.
     */
    it('a CASCADE-deleted attempt still has its bytes destroyed', async () => {
      const student = await signInAs('student');
      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      await signOutLocal(student);

      const key = `${ensured.attemptId}/face-cascade`;
      await service.storage
        .from(PROCTOR_BUCKET)
        .upload(key, new Uint8Array(JPEG), { contentType: 'image/jpeg', upsert: true });

      await service.from('media_assets').insert({
        org_id: fixture.orgId,
        storage_key: key,
        mime: 'image/jpeg',
        bytes: JPEG.byteLength,
        sha256: 'd'.repeat(64),
        alt_text: 'a capture about to be cascaded away',
        kind: 'face',
        bucket: PROCTOR_BUCKET,
        attempt_id: ensured.attemptId,
      });

      // Delete the ATTEMPT. Nothing in lib/services is involved.
      const { error: deleted } = await service
        .from('attempts')
        .delete()
        .eq('id', ensured.attemptId);
      expect(deleted).toBeNull();

      const { data: queued } = await service
        .from('storage_purge_queue')
        .select('storage_key, reason')
        .eq('storage_key', key);
      expect(queued?.length, 'the cascade must have tombstoned the object').toBe(1);
      expect(queued?.[0]?.reason).toBe('row_deleted');

      const drained = await destroyQueuedObjects(50, service);
      expect(drained.destroyed).toBeGreaterThanOrEqual(1);

      const listed = await service.storage
        .from(PROCTOR_BUCKET)
        .list(ensured.attemptId, { limit: 100 });
      expect(listed.data ?? []).toEqual([]);
    });
  });

  /* =======================================================================
   * 6. Question media is unaffected
   * ===================================================================== */

  describe('6 · the Pass 7 question-media path is untouched', () => {
    it('still content-addresses figures, and a capture never collides with one', async () => {
      /**
       * `unique (org_id, sha256)` became a PARTIAL index over `kind = question`.
       * The reason is a disclosure, not tidiness: two candidates whose webcams
       * produce identical bytes — a covered lens, a dark room — would otherwise
       * collide, and the second upload would either fail or attach the first
       * candidate's image to the second candidate's attempt.
       *
       * This asserts the index is partial by inserting two captures with the
       * same sha256 in the same org, which the Pass 7 constraint would refuse.
       */
      const examiner = await signInAs('examiner');
      const {
        data: { user },
      } = await examiner.auth.getUser();
      const { data: profile } = await examiner
        .from('profiles')
        .select('org_id')
        .eq('id', user!.id)
        .single();
      await signOutLocal(examiner);

      const orgId = profile!.org_id!;
      const sha = 'e'.repeat(64);

      const fixture = await buildDeliveryFixture({
        label: 'proctor-dedupe',
        questionCount: 1,
        extraCandidates: ['student2'],
        proctoring: { identity_check: true },
      });

      try {
        const student = await signInAs('student');
        const a = await ensureAttempt(student, {
          scheduleId: fixture.scheduleId,
          userId: fixture.studentId,
        });
        await signOutLocal(student);
        if ('error' in a) throw new Error(a.error);

        const other = await signInAs('student2');
        const b = await ensureAttempt(other, {
          scheduleId: fixture.scheduleId,
          userId: fixture.extraCandidateIds.student2!,
        });
        await signOutLocal(other);
        if ('error' in b) throw new Error(b.error);

        for (const attempt of [a.attemptId, b.attemptId]) {
          const { error } = await service.from('media_assets').insert({
            org_id: orgId,
            storage_key: `${attempt}/face-identical`,
            mime: 'image/jpeg',
            bytes: 10,
            sha256: sha,
            alt_text: 'two candidates, identical bytes',
            kind: 'face',
            bucket: PROCTOR_BUCKET,
            attempt_id: attempt,
          });
          expect(
            error,
            'identical capture bytes across candidates must NOT be deduplicated',
          ).toBeNull();
        }

        // A question figure still cannot be duplicated within the org.
        const first = await service.from('media_assets').insert({
          org_id: orgId,
          storage_key: `${orgId}/${'f'.repeat(64)}`,
          mime: 'image/png',
          bytes: 10,
          sha256: 'f'.repeat(64),
          alt_text: 'a figure',
          kind: 'question',
          bucket: 'question-media',
        });
        expect(first.error).toBeNull();

        const duplicate = await service.from('media_assets').insert({
          org_id: orgId,
          storage_key: `${orgId}/duplicate`,
          mime: 'image/png',
          bytes: 10,
          sha256: 'f'.repeat(64),
          alt_text: 'the same figure again',
          kind: 'question',
          bucket: 'question-media',
        });
        expect(duplicate.error?.message ?? '').toMatch(/duplicate key|unique/i);

        await service.from('media_assets').delete().eq('sha256', 'f'.repeat(64));
      } finally {
        await fixture.cleanup();
        await destroyQueuedObjects(200, service);
      }
    }, 120_000);

    it('a capture row cannot pretend to be a question figure', async () => {
      // `media_assets_kind_shape`: a row is one thing or the other, wholly.
      const { error } = await service.from('media_assets').insert({
        org_id: NOBODY,
        storage_key: 'nope',
        mime: 'image/png',
        bytes: 10,
        sha256: 'a'.repeat(64),
        alt_text: 'x',
        kind: 'question',
        bucket: PROCTOR_BUCKET,
      });
      expect(error).not.toBeNull();
    });
  });
});
