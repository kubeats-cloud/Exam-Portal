import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { authorQuestion } from '@/lib/services/questions';
import {
  claimGradingItem,
  gradeAttemptById,
  listGradingQueue,
  loadGradingItem,
  loadGradingProgress,
  recordMark,
} from '@/lib/services/grading';
import {
  issueCaptureToken,
  listItemArtifacts,
  resolveCaptureToken,
  signArtifact,
  uploadAnswerArtifact,
  uploadFromCaptureToken,
} from '@/lib/services/artifacts';
import { ensureAttempt, saveResponse, startAttempt, submitAttempt } from '@/lib/services/attempts';
import { ARTIFACT_BUCKET } from '@/lib/contracts';

/**
 * Pass 8, end to end against local Supabase.
 *
 * Five claims, each of which would be a defect in a real exam if it were false:
 *
 *   1. **A manually marked item never gets an automatic mark.** Submit produces
 *      grades for the auto items, a queue for the manual ones, and NO result.
 *   2. **The result is computed from auto + manual, once, and only when every
 *      manual item is marked.** A partially-marked attempt cannot be released.
 *   3. **Marking is blind by the SCHEMA.** A grader cannot read `attempts`, so
 *      there is no join from an item in their queue to a candidate.
 *   4. **An answer file is reachable only through the attempt path or the
 *      grading path**, and never through the bucket.
 *   5. **A capture token is single-purpose, bound, expiring and single-use**, and
 *      cannot be widened.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** A 1×1 PNG with a tail, so each test's bytes hash differently. */
function png(label: string): Uint8Array<ArrayBuffer> {
  const base = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );
  const bytes = Buffer.concat([base, Buffer.from(`#${label}`, 'utf8')]);
  return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) as Uint8Array<ArrayBuffer>;
}

const ESSAY = {
  type: 'essay' as const,
  stemRich: 'Explain how demand-pull inflation differs from cost-push inflation.',
  payload: { wordLimit: 400 },
  answerKey: {},
  defaultMarks: 10,
  negativeMarks: 0 as const,
};

const PHOTO = {
  type: 'photo_upload' as const,
  stemRich: 'Photograph your working for the derivation.',
  payload: { maxImages: 4 },
  answerKey: {},
  defaultMarks: 6,
  negativeMarks: 0 as const,
};

const FILE = {
  type: 'file_upload' as const,
  stemRich: 'Upload your completed spreadsheet as a PDF.',
  payload: { accept: ['.pdf'], maxFiles: 1 },
  answerKey: {},
  defaultMarks: 4,
  negativeMarks: 0 as const,
};

const RUBRIC = {
  criteria: [
    { id: 'distinction', label: 'States the distinction', maxPoints: 4 },
    { id: 'example', label: 'Gives an example of each', maxPoints: 4 },
    { id: 'expression', label: 'Expression', maxPoints: 2 },
  ],
  notes: 'Full marks need both mechanisms named and one worked example each.',
};

describeDb('Pass 8 · manual grading and answer artifacts', () => {
  let examiner: SupabaseClient<Database>;
  let grader: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let orgId: string;
  let examinerId: string;
  const banks: string[] = [];

  beforeAll(async () => {
    examiner = await signInAs('examiner');
    grader = await signInAs('grader');
    student = await signInAs('student');
    service = serviceClient();

    const {
      data: { user },
    } = await examiner.auth.getUser();
    examinerId = user!.id;

    const { data: profile } = await examiner
      .from('profiles')
      .select('org_id')
      .eq('id', examinerId)
      .single();
    orgId = profile!.org_id!;
  }, 120_000);

  afterAll(async () => {
    for (const bankId of banks) {
      const { error } = await service.from('question_banks').delete().eq('id', bankId);
      if (error && !/violates foreign key/i.test(error.message)) {
        console.error('[pass8] bank cleanup failed', error.message);
      }
    }
    await signOutLocal(examiner);
    await signOutLocal(grader);
    await signOutLocal(student);
  });

  async function freshBank(label: string): Promise<string> {
    const { data, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: orgId,
        name: `pass8 ${label} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        owner_id: examinerId,
        status: 'active',
      })
      .select('id')
      .single();
    if (error) throw new Error(`bank: ${error.message}`);
    banks.push(data.id);
    return data.id;
  }

  /* -------------------------------------------------------------------------
   * 1. Authoring
   * ---------------------------------------------------------------------- */

  describe('authoring', () => {
    it('writes an essay question with a rubric', async () => {
      const bankId = await freshBank('essay');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: { definition: ESSAY, meta: undefined, rubric: RUBRIC },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));
      expect(outcome.result.questionsCreated).toBe(1);

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();

      const { data: version } = await examiner
        .from('question_versions')
        .select('type, stem_rich, payload_jsonb, default_marks, negative_marks')
        .eq('id', question!.current_version_id!)
        .single();

      expect(version?.type).toBe('essay');
      expect(Number(version?.negative_marks)).toBe(0);
    });

    it('writes a photo and a file question', async () => {
      const bankId = await freshBank('artifacts');

      for (const definition of [PHOTO, FILE]) {
        const outcome = await authorQuestion(examiner, {
          bankId,
          input: {
            definition,
            meta: {
              tags: [],
              difficulty: null,
              section: null,
              externalRef: `${definition.type}-${Date.now()}`,
            },
          },
        });
        if ('error' in outcome) throw new Error(JSON.stringify(outcome));
      }

      const { count } = await examiner
        .from('questions')
        .select('id', { count: 'exact', head: true })
        .eq('bank_id', bankId);
      expect(count).toBe(2);
    });

    /**
     * The rubric is protected exactly as the answer key is: no SELECT grant for
     * `authenticated`, so Postgres refuses the column before RLS is consulted —
     * for the examiner who wrote it, too.
     */
    it('refuses to hand the rubric column to any session', async () => {
      const bankId = await freshBank('rubric-grant');
      const authored = await authorQuestion(examiner, {
        bankId,
        input: { definition: ESSAY, meta: undefined, rubric: RUBRIC },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();

      const direct = await examiner
        .from('question_versions')
        .select('rubric_jsonb')
        .eq('id', question!.current_version_id!);
      expect(direct.error?.message).toMatch(/permission denied|rubric_jsonb/i);

      // `select('*')` is refused for the same reason.
      const star = await examiner
        .from('question_versions')
        .select('*')
        .eq('id', question!.current_version_id!);
      expect(star.error).not.toBeNull();

      // And the one read path works.
      const { data: rubric, error } = await examiner.rpc('get_question_rubric', {
        p_question_version_id: question!.current_version_id!,
      });
      expect(error).toBeNull();
      expect(rubric).toEqual(RUBRIC);
    });

    it('refuses a rubric on an auto-marked type', async () => {
      const bankId = await freshBank('rubric-wrong-type');

      const { error } = await examiner.rpc('import_questions_batch', {
        p_bank_id: bankId,
        p_rows: [
          {
            type: 'mcq_single',
            stem_rich: 'Pick one',
            payload: {
              options: [
                { id: 'A', text: 'One' },
                { id: 'B', text: 'Two' },
              ],
            },
            answer_key: { correctOptionId: 'A' },
            default_marks: 1,
            negative_marks: 0,
            rubric: RUBRIC,
          },
        ] as never,
      });

      expect(error?.message).toMatch(/question_versions_rubric_shape|violates check/i);
    });
  });

  /* -------------------------------------------------------------------------
   * 2–5. A whole sitting
   * ---------------------------------------------------------------------- */

  describe('a part-manual paper, end to end', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;
    let essayItemId: string;
    let photoItemId: string;
    let autoItemId: string;
    /** Set by the completion test, read by the candidate-facing one after it. */
    let combinedTotal = 0;

    beforeAll(async () => {
      const bankId = await freshBank('sitting');

      const authored: string[] = [];
      for (const definition of [ESSAY, PHOTO]) {
        const outcome = await authorQuestion(examiner, {
          bankId,
          input: {
            definition,
            meta: {
              tags: [],
              difficulty: null,
              section: null,
              externalRef: `sit-${definition.type}-${Date.now()}`,
            },
            ...(definition.type === 'essay' ? { rubric: RUBRIC } : {}),
          },
        });
        if ('error' in outcome) throw new Error(JSON.stringify(outcome));
      }

      const { data: questions } = await examiner
        .from('questions')
        .select('current_version_id, external_ref')
        .eq('bank_id', bankId)
        .order('external_ref');

      for (const question of questions ?? []) {
        if (question.current_version_id) authored.push(question.current_version_id);
      }

      /**
       * A paper of one auto item (from the sample bank) and the two manual ones,
       * so "auto items grade immediately, manual items queue" is observable on
       * one attempt.
       *
       * The manual questions are added BEFORE publish, through the fixture, not
       * afterwards: Pass 2's freeze refuses to change a published version's
       * rules, for service_role too, and that refusal is the point of publishing.
       */
      fixture = await buildDeliveryFixture({
        label: 'pass8',
        questionCount: 1,
        releasePolicy: 'immediate',
        extraVersionIds: authored,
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

      const { data: attemptItems } = await service
        .from('attempt_items')
        .select('id, position, question_version_id, question_versions!inner(type)')
        .eq('attempt_id', attemptId)
        .order('position');

      for (const item of (attemptItems ?? []) as unknown as Array<{
        id: string;
        question_versions: { type: string };
      }>) {
        if (item.question_versions.type === 'essay') essayItemId = item.id;
        else if (item.question_versions.type === 'photo_upload') photoItemId = item.id;
        else autoItemId = item.id;
      }

      expect(essayItemId).toBeTruthy();
      expect(photoItemId).toBeTruthy();
      expect(autoItemId).toBeTruthy();
    }, 180_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    /* --- the candidate answers ------------------------------------------ */

    it('saves an essay answer through the ordinary response path', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: essayItemId,
        input: {
          value: {
            text: 'Demand-pull inflation arises when aggregate demand outruns supply, while cost-push follows a rise in input prices.',
          },
          seq: 1,
          idempotencyKey: `p8-essay-${Date.now()}`,
          visited: true,
        },
      });
      expect('error' in outcome).toBe(false);
    });

    it('refuses a file answer sent as a list of ids', async () => {
      /**
       * The forgery a server-owned list exists to prevent. A candidate naming
       * artifact ids could claim somebody else's upload as their answer, so
       * `save_response()` refuses the shape outright.
       */
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: photoItemId,
        input: {
          value: { artifactIds: ['11111111-2222-4333-8444-555555555555'] },
          seq: 1,
          idempotencyKey: `p8-forge-${Date.now()}`,
          visited: true,
        },
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.error).toMatch(/uploading the file/i);
    });

    it('accepts a photo uploaded from the device (capture method 1)', async () => {
      const outcome = await uploadAnswerArtifact(student, {
        attemptItemId: photoItemId,
        file: { name: 'working.png', type: 'image/png', bytes: png('file') },
        captureMethod: 'file',
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.count).toBe(1);
    });

    it('accepts a photo captured in the browser (capture method 2)', async () => {
      const outcome = await uploadAnswerArtifact(student, {
        attemptItemId: photoItemId,
        file: { name: 'camera.png', type: 'image/png', bytes: png('camera') },
        captureMethod: 'camera',
      });
      if ('error' in outcome) throw new Error(outcome.error);
      expect(outcome.count).toBe(2);
    });

    it('rewrites the response from the table, not from the request', async () => {
      const { data: response } = await service
        .from('responses')
        .select('value_jsonb')
        .eq('attempt_item_id', photoItemId)
        .single();

      const value = response?.value_jsonb as { artifactIds?: string[] };
      expect(value.artifactIds).toHaveLength(2);

      const listed = await listItemArtifacts(student, photoItemId);
      if ('error' in listed) throw new Error(listed.error);
      expect(listed.artifacts.map((a) => a.id).sort()).toEqual([...value.artifactIds!].sort());
      expect(listed.artifacts.map((a) => a.captureMethod).sort()).toEqual(['camera', 'file']);
    });

    it('refuses a file whose BYTES are not an accepted type', async () => {
      const outcome = await uploadAnswerArtifact(student, {
        attemptItemId: photoItemId,
        file: {
          name: 'answer.png',
          type: 'image/png',
          bytes: new TextEncoder().encode('MZ this is an executable'),
        },
        captureMethod: 'file',
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.error).toMatch(/not accepted/i);
    });

    /* --- the QR hand-off (capture method 3) ------------------------------ */

    describe('the QR hand-off', () => {
      let token: string;

      it('issues a token bound to one item, stored only as a digest', async () => {
        const issued = await issueCaptureToken(student, {
          attemptItemId: photoItemId,
          baseUrl: 'https://exams.example.test',
        });
        if ('error' in issued) throw new Error(issued.error);

        token = issued.view.token;
        expect(issued.view.url).toBe(`https://exams.example.test/capture/${token}`);
        expect(issued.view.remainingUses).toBe(1);

        // The PLAINTEXT is nowhere in the database; only its sha256 is.
        const { data: rows } = await service
          .from('capture_tokens')
          .select('token_hash, attempt_item_id, max_uses, used_count')
          .eq('attempt_item_id', photoItemId)
          .is('revoked_at', null);

        const live = (rows ?? []).filter((row) => row.used_count < row.max_uses);
        expect(live).toHaveLength(1);
        expect(live[0]?.token_hash).toBe(createHash('sha256').update(token).digest('hex'));
        expect(live[0]?.token_hash).not.toContain(token);
      });

      it('tells the phone a question number and nothing else', async () => {
        const resolved = await resolveCaptureToken(token);
        if ('error' in resolved) throw new Error(resolved.error);

        expect(resolved.resolved.attemptItemId).toBe(photoItemId);
        expect(resolved.resolved.view.questionType).toBe('photo_upload');

        // No name, no exam title, no attempt id on the candidate-facing view.
        const serialised = JSON.stringify(resolved.resolved.view);
        expect(serialised).not.toContain(attemptId);
        expect(serialised).not.toContain(fixture.examId);
        expect(serialised).not.toContain('student');
      });

      it('is refused to a session: a capability is not a grant', async () => {
        const anon = anonClient();
        const { error: asAnon } = await anon.rpc('resolve_capture_token', {
          p_token_hash: createHash('sha256').update(token).digest('hex'),
        });
        expect(asAnon).not.toBeNull();

        const { error: asStudent } = await student.rpc('consume_capture_token', {
          p_token_hash: createHash('sha256').update(token).digest('hex'),
        });
        expect(asStudent).not.toBeNull();
      });

      it('accepts the photograph from the phone', async () => {
        const outcome = await uploadFromCaptureToken(token, {
          name: 'phone.png',
          type: 'image/png',
          bytes: png('phone'),
        });
        if ('error' in outcome) throw new Error(outcome.error);
        expect(outcome.count).toBe(3);

        const listed = await listItemArtifacts(student, photoItemId);
        if ('error' in listed) throw new Error(listed.error);
        expect(listed.artifacts.some((a) => a.captureMethod === 'phone')).toBe(true);
      });

      it('CANNOT be reused', async () => {
        const again = await uploadFromCaptureToken(token, {
          name: 'phone-again.png',
          type: 'image/png',
          bytes: png('phone-again'),
        });

        expect('error' in again).toBe(true);
        if ('error' in again) expect(again.error).toMatch(/no longer valid|already been used/i);
      });

      it('cannot be widened to another item, because it names none', async () => {
        /**
         * There is no parameter to widen: the attempt item is baked into the
         * stored row and never read from a request. The strongest statement the
         * test can make is that a FORGED digest resolves to nothing at all.
         */
        const forged = randomBytes(32).toString('base64url');
        const outcome = await resolveCaptureToken(forged);
        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.status).toBe(404);
      });

      it('revokes the previous token when a new one is shown', async () => {
        const first = await issueCaptureToken(student, {
          attemptItemId: photoItemId,
          baseUrl: 'https://exams.example.test',
        });
        if ('error' in first) throw new Error(first.error);

        const second = await issueCaptureToken(student, {
          attemptItemId: photoItemId,
          baseUrl: 'https://exams.example.test',
        });
        if ('error' in second) throw new Error(second.error);

        const stale = await resolveCaptureToken(first.view.token);
        expect('error' in stale).toBe(true);

        const live = await resolveCaptureToken(second.view.token);
        expect('error' in live).toBe(false);
      });
    });

    /* --- submit ---------------------------------------------------------- */

    describe('submit, and the queue', () => {
      beforeAll(async () => {
        const answered = await saveResponse(student, {
          attemptId,
          attemptItemId: autoItemId,
          input: {
            value: { selectedOptionId: 'A' },
            seq: 1,
            idempotencyKey: `p8-auto-${Date.now()}`,
            visited: true,
          },
        });
        if ('error' in answered) throw new Error(JSON.stringify(answered));

        const submitted = await submitAttempt(student, attemptId);
        if ('error' in submitted) throw new Error(submitted.error);

        const graded = await gradeAttemptById(service, attemptId);
        if ('error' in graded) throw new Error(graded.error);
      }, 120_000);

      it('moves the attempt to NEEDS_MANUAL', async () => {
        const { data: attempt } = await service
          .from('attempts')
          .select('status, submitted_at, submit_reason')
          .eq('id', attemptId)
          .single();

        expect(attempt?.status).toBe('NEEDS_MANUAL');
        // It is a FINALISED status and carries the finalisation facts.
        expect(attempt?.submitted_at).not.toBeNull();
        expect(attempt?.submit_reason).toBe('user');
      });

      it('grades the auto item immediately and leaves the manual ones ungraded', async () => {
        const { data: grades } = await service
          .from('grades')
          .select('attempt_item_id, auto, grader_id')
          .eq('attempt_id', attemptId);

        const byItem = new Map((grades ?? []).map((g) => [g.attempt_item_id, g]));
        expect(byItem.get(autoItemId)?.auto).toBe(true);
        expect(byItem.has(essayItemId)).toBe(false);
        expect(byItem.has(photoItemId)).toBe(false);
      });

      it('writes NO result while anything is pending', async () => {
        const { data: result } = await service
          .from('results')
          .select('attempt_id')
          .eq('attempt_id', attemptId)
          .maybeSingle();

        /**
         * A total that counts a pending item as zero is not a provisional
         * result, it is a wrong one — and `results` is the table a candidate's
         * RLS reads. So there is no row at all.
         */
        expect(result).toBeNull();
      });

      it('queues exactly the two manual items', async () => {
        const { data: tasks } = await service
          .from('grading_tasks')
          .select('attempt_item_id, status, required_marks, max_marks')
          .eq('attempt_id', attemptId);

        expect((tasks ?? []).map((t) => t.attempt_item_id).sort()).toEqual(
          [essayItemId, photoItemId].sort(),
        );
        expect((tasks ?? []).every((t) => t.status === 'pending')).toBe(true);
        // Single marking is the default.
        expect((tasks ?? []).every((t) => t.required_marks === 1)).toBe(true);
      });

      it('refuses a release while the paper is being marked', async () => {
        const { data } = await service.rpc('release_schedule_results', {
          p_schedule_id: fixture.scheduleId,
          p_trigger: 'manual',
        });

        // Nothing to release: the row does not exist yet, which is the gate.
        expect((data as { released?: number })?.released).toBe(0);

        const progress = await loadGradingProgress(examiner, fixture.scheduleId);
        if ('error' in progress) throw new Error(progress.error);
        expect(progress.progress.attemptsAwaitingMarking).toBe(1);
        expect(progress.progress.pending).toBe(2);
      });
    });

    /* --- the grader ------------------------------------------------------ */

    describe('the grader', () => {
      it('sees the queue without seeing whose work it is', async () => {
        const queue = await listGradingQueue(grader, {
          scheduleId: fixture.scheduleId,
          limit: 50,
          graderId: (await grader.auth.getUser()).data.user!.id,
        });
        if ('error' in queue) throw new Error(queue.error);

        expect(queue.rows.length).toBeGreaterThanOrEqual(2);
        const serialised = JSON.stringify(queue.rows);
        expect(serialised).not.toContain(fixture.studentId);
        expect(serialised).not.toContain(attemptId);
      });

      /**
       * Blind marking is a property of the SCHEMA, not of the screen.
       *
       * `grading_tasks` carries no candidate id, and a grader cannot join their
       * way to one: `attempts` admits only its owner and
       * `app.can_watch_attempt()`, whose `app.is_delivery_staff()` excludes the
       * grader role. This is the test that proves the second half.
       */
      it('cannot read the attempts table at all', async () => {
        const { data } = await grader.from('attempts').select('id, user_id').eq('id', attemptId);
        expect(data ?? []).toEqual([]);
      });

      it('is given the rubric with the item', async () => {
        const item = await loadGradingItem(grader, essayItemId);
        if ('error' in item) throw new Error(item.error);

        expect(item.item.rubric?.criteria).toHaveLength(3);
        expect(item.item.candidateName).toBeNull();
        expect(item.item.responseText).toContain('Demand-pull');
        expect(item.item.wordCount).toBeGreaterThan(10);
      });

      it('can open the candidate’s photos through the grading path', async () => {
        const item = await loadGradingItem(grader, photoItemId);
        if ('error' in item) throw new Error(item.error);
        expect(item.item.artifacts.length).toBe(3);

        const signed = await signArtifact(grader, item.item.artifacts[0]!.id);
        if ('error' in signed) throw new Error(signed.error);
        expect(signed.url).toContain(ARTIFACT_BUCKET);
        // The signed path names the item and a random id — not the candidate.
        expect(signed.url).not.toContain(fixture.studentId);
      });

      it('cannot reach an answer file outside the grading path', async () => {
        /**
         * The table has no staff SELECT policy, and the bucket has no policy at
         * all. A grader's only route to these bytes is `get_grading_item()` plus
         * `artifact_storage_key()`, both of which check the schedule.
         */
        const { data: direct } = await grader
          .from('answer_artifacts')
          .select('id, storage_key')
          .eq('attempt_id', attemptId);
        expect(direct ?? []).toEqual([]);

        const { data: objects } = await grader.storage.from(ARTIFACT_BUCKET).list();
        expect(objects ?? []).toEqual([]);
      });

      it('claims an item advisorily, and releasing gives it back', async () => {
        const graderId = (await grader.auth.getUser()).data.user!.id;
        const claimed = await claimGradingItem(grader, essayItemId, graderId, false);
        if ('error' in claimed) throw new Error(claimed.error);
        expect(claimed.claimed).toBe(true);

        /*
          The marking screen calls this on open and on leave (integration pass),
          and the queue renders `in_review` as "being marked" — a state nothing
          could reach while the endpoint had no caller. So the STATUS is part of
          the contract now, not just the boolean.
        */
        const { data: held } = await grader
          .from('grading_tasks')
          .select('status, claimed_by')
          .eq('attempt_item_id', essayItemId)
          .maybeSingle();
        expect(held?.status).toBe('in_review');
        expect(held?.claimed_by).toBe(graderId);

        const released = await claimGradingItem(grader, essayItemId, graderId, true);
        if ('error' in released) throw new Error(released.error);
        expect(released.claimed).toBe(false);

        const { data: free } = await grader
          .from('grading_tasks')
          .select('claimed_by')
          .eq('attempt_item_id', essayItemId)
          .maybeSingle();
        // Never a lock: a grader who closes their laptop must not strand an item.
        expect(free?.claimed_by).toBeNull();
      });

      /**
       * Declared BEFORE the successful mark, deliberately: once an item is
       * resolved, `recordMark` refuses with "already marked and resolved" and
       * never reaches the rubric arithmetic this is about.
       */
      it('refuses an incomplete rubric rather than treating a gap as zero', async () => {
        const graderId = (await grader.auth.getUser()).data.user!.id;
        const outcome = await recordMark(grader, {
          attemptItemId: essayItemId,
          graderId,
          input: {
            criteria: [{ criterionId: 'distinction', points: 4 }],
            isReconciliation: false,
          },
        });

        expect('error' in outcome).toBe(true);
        if ('error' in outcome) {
          expect(JSON.stringify(outcome.details)).toMatch(/has not been marked yet/i);
        }
      });

      it('records a rubric mark, and the engine decides what it is worth', async () => {
        const graderId = (await grader.auth.getUser()).data.user!.id;

        const outcome = await recordMark(grader, {
          attemptItemId: essayItemId,
          graderId,
          input: {
            criteria: [
              { criterionId: 'distinction', points: 4 },
              { criterionId: 'example', points: 2 },
              { criterionId: 'expression', points: 2 },
            ],
            feedback: 'Clear on the distinction; thin on examples.',
            isReconciliation: false,
          },
        });
        if ('error' in outcome) throw new Error(JSON.stringify(outcome));

        // 8 of 10 rubric points, scaled to a 10-mark item.
        expect(outcome.result.score).toBe(8);
        expect(outcome.result.status).toBe('graded');
        expect(outcome.result.attemptComplete).toBe(false);

        const { data: grade } = await service
          .from('grades')
          .select('score, auto, grader_id')
          .eq('attempt_item_id', essayItemId)
          .single();

        expect(Number(grade?.score)).toBe(8);
        expect(grade?.auto).toBe(false);
        expect(grade?.grader_id).toBe(graderId);
      });

      it('refuses a mark above the item', async () => {
        const graderId = (await grader.auth.getUser()).data.user!.id;
        const outcome = await recordMark(grader, {
          attemptItemId: photoItemId,
          graderId,
          input: { score: 99, isReconciliation: false },
        });

        expect('error' in outcome).toBe(true);
      });

      it('refuses a second mark on an item it has already resolved', async () => {
        const graderId = (await grader.auth.getUser()).data.user!.id;
        const outcome = await recordMark(grader, {
          attemptItemId: essayItemId,
          graderId,
          input: { score: 1, isReconciliation: false },
        });

        expect('error' in outcome).toBe(true);
        if ('error' in outcome) expect(outcome.error).toMatch(/already been marked/i);
      });

      it('completes the paper with the last mark, and the result combines both', async () => {
        const graderId = (await grader.auth.getUser()).data.user!.id;
        let recomputed: string | null = null;

        const outcome = await recordMark(grader, {
          attemptItemId: photoItemId,
          graderId,
          input: { score: 5, feedback: 'Working legible and correct.', isReconciliation: false },
          onAttemptComplete: async (id) => {
            recomputed = id;
            const graded = await gradeAttemptById(service, id);
            if ('error' in graded) throw new Error(graded.error);
          },
        });
        if ('error' in outcome) throw new Error(JSON.stringify(outcome));

        expect(outcome.result.attemptComplete).toBe(true);
        expect(recomputed).toBe(attemptId);

        // The attempt returns to the status its submission implies.
        const { data: attempt } = await service
          .from('attempts')
          .select('status, submit_reason')
          .eq('id', attemptId)
          .single();
        expect(attempt?.status).toBe('SUBMITTED');

        /**
         * The result is auto + manual, in ONE row, written by the same
         * `gradeAttemptById()` the submit path ran.
         *
         * Asserted as a RELATIONSHIP rather than a magic number: the auto item
         * comes from the shared sample bank and the fixture answers it with
         * whatever `saveResponse` was given, so hard-coding its mark would make
         * this test depend on the sample sheet's answer key. What must hold is
         * that every grade row is in the total and nothing else is.
         */
        const { data: grades } = await service
          .from('grades')
          .select('attempt_item_id, score, auto, grader_id')
          .eq('attempt_id', attemptId);

        const byItem = new Map(
          (grades ?? []).map((g) => [g.attempt_item_id, { score: Number(g.score), auto: g.auto, grader: g.grader_id }]),
        );

        expect(byItem.size).toBe(3);
        // The engine marked the objective item, and named no human.
        expect(byItem.get(autoItemId)?.auto).toBe(true);
        expect(byItem.get(autoItemId)?.grader).toBeNull();
        // A person marked the other two, and is named on both.
        expect(byItem.get(essayItemId)).toMatchObject({ score: 8, auto: false });
        expect(byItem.get(photoItemId)).toMatchObject({ score: 5, auto: false });
        expect(byItem.get(essayItemId)?.grader).not.toBeNull();

        const expectedTotal = [...byItem.values()].reduce((sum, g) => sum + g.score, 0);

        const { data: result } = await service
          .from('results')
          .select('total, max_total, released_at, item_count')
          .eq('attempt_id', attemptId)
          .single();

        expect(result).not.toBeNull();
        expect(Number(result?.total)).toBe(expectedTotal);
        // The denominator is the WHOLE paper: 4 (auto) + 10 (essay) + 6 (photo).
        expect(Number(result?.max_total)).toBe(20);
        expect(result?.item_count).toBe(3);
        // The fixture's policy is `immediate`, so it releases on completion.
        expect(result?.released_at).not.toBeNull();

        combinedTotal = expectedTotal;
      });

      it('shows the candidate the combined result', async () => {
        const { data: rows, error } = await student.rpc('get_my_results');
        expect(error).toBeNull();

        const mine = ((rows ?? []) as unknown as Array<{ attempt_id: string; total: number }>).find(
          (row) => row.attempt_id === attemptId,
        );
        expect(mine).toBeDefined();
        expect(Number(mine?.total)).toBe(combinedTotal);
      });
    });
  });

  /* -------------------------------------------------------------------------
   * No new anonymous surface
   * ---------------------------------------------------------------------- */

  describe('the anon-callability guard', () => {
    const NIL = '00000000-0000-4000-8000-000000000000';

    it.each([
      ['attach_answer_artifact', { p_attempt_item_id: NIL, p_storage_key: 'k', p_mime: 'image/png', p_bytes: 1, p_sha256: 'a'.repeat(64), p_file_name: 'x.png' }],
      ['detach_answer_artifact', { p_artifact_id: NIL }],
      ['get_item_artifacts', { p_attempt_item_id: NIL }],
      ['artifact_storage_key', { p_artifact_id: NIL }],
      ['issue_capture_token', { p_attempt_item_id: NIL, p_token_hash: 'a'.repeat(64) }],
      ['resolve_capture_token', { p_token_hash: 'a'.repeat(64) }],
      ['consume_capture_token', { p_token_hash: 'a'.repeat(64) }],
      ['get_question_rubric', { p_question_version_id: NIL }],
      ['get_grading_item', { p_attempt_item_id: NIL }],
      ['record_grader_mark', { p_attempt_item_id: NIL, p_score: 1 }],
      ['schedule_grading_progress', { p_schedule_id: NIL }],
      ['pending_artifact_scans', { p_limit: 1 }],
      ['record_artifact_scan', { p_artifact_id: NIL, p_status: 'clean' }],
      ['attempts_ready_for_result', { p_limit: 1 }],
    ] as Array<[string, Record<string, unknown>]>)(
      'refuses %s to an anonymous caller',
      async (name, args) => {
        const anon = anonClient();
        const { error } = await anon.rpc(name as never, args as never);

        expect(error, `anon must not reach public.${name}()`).not.toBeNull();
        expect(
          `${error?.code ?? ''} ${error?.message ?? ''}`,
          `anon reached public.${name}() far enough to run it`,
        ).toMatch(/42501|permission denied|not find the function|schema cache/i);
      },
    );

    it.each([
      ['pending_artifact_scans', { p_limit: 1 }],
      ['record_artifact_scan', { p_artifact_id: NIL, p_status: 'clean' }],
      ['resolve_capture_token', { p_token_hash: 'a'.repeat(64) }],
      ['consume_capture_token', { p_token_hash: 'a'.repeat(64) }],
      ['attempts_ready_for_result', { p_limit: 1 }],
    ] as Array<[string, Record<string, unknown>]>)(
      'refuses %s to a signed-in session too',
      async (name, args) => {
        const { error } = await examiner.rpc(name as never, args as never);
        expect(error, `an examiner must not reach public.${name}()`).not.toBeNull();
      },
    );
  });
});
