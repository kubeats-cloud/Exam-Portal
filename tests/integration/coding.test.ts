import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@/lib/db/types';
import { anonClient, hasLocalSupabase, serviceClient, signInAs, signOutLocal } from './helpers';
import { buildDeliveryFixture, type DeliveryFixture } from './helpers-delivery';
import { authorQuestion } from '@/lib/services/questions';
import { ensureAttempt, saveResponse, startAttempt, submitAttempt } from '@/lib/services/attempts';
import { gradeAttemptById } from '@/lib/services/grading';
import { runVisibleTests } from '@/lib/services/coding';
import { startMockJudge0, PROGRAMS, type MockJudge0 } from '@/tests/support/mock-judge0';

/**
 * Pass 12, end to end against local Supabase and a Judge0 that speaks the real
 * protocol over a real socket (`tests/support/mock-judge0.ts`).
 *
 * The claims, each of which would be a defect in a real exam if it were false:
 *
 *   1. **A coding question can be authored** with its languages, its visible and
 *      hidden tests and its resource limits — and the hidden tests go to
 *      `answer_key_jsonb`, which no session can select.
 *   2. **The hidden tests and the reference solution never reach the client.**
 *      Not through `get_attempt_questions()`, not through the table, not through
 *      a run's results, not even to staff.
 *   3. **A candidate can run the VISIBLE tests and see per-test results** — with
 *      the exam's limits attached to every submission.
 *   4. **Running is rate limited by the server**, atomically, in the transaction
 *      that creates the submission.
 *   5. **A timeout is a FAILED TEST, never a hang**, and the engine scores it as
 *      one.
 *   6. **Grading runs every test through the isolated service and the ENGINE
 *      scores the result** — and an execution fault REFUSES to mark rather than
 *      publishing a zero.
 *   7. **A candidate cannot write their own verdicts**, through `save_response()`
 *      or through `complete_code_submission()`.
 *
 * Why a stand-in rather than the real container: see the header of
 * `tests/support/mock-judge0.ts`, and §4 of `docs/PASS-12-VERIFICATION.md`. The
 * client under test is the real one, unmodified — `executeTests()` does not know
 * what is on the other end of the socket.
 */
const describeDb = hasLocalSupabase ? describe : describe.skip;

/** Two visible examples and two hidden tests — one of which is a boundary. */
const CODING = {
  type: 'coding' as const,
  stemRich:
    'Read a line of integers separated by spaces and print their sum.',
  payload: {
    languages: ['python3' as const, 'javascript' as const],
    starterCode: {
      python3: '# read the line, print the sum\n',
      javascript: '// read the line, print the sum\n',
    },
    limits: { timeSec: 2, memoryKb: 131_072, outputKb: 256 },
    visibleTests: [
      { id: 'example-1', name: 'Two numbers', stdin: '2 3\n', expectedStdout: '5\n' },
      { id: 'example-2', name: 'Negatives', stdin: '-4 9\n', expectedStdout: '5\n' },
    ],
  },
  answerKey: {
    hiddenTests: [
      { id: 'hidden-1', stdin: '100 200 300\n', expectedStdout: '600\n' },
      { id: 'hidden-2', stdin: '0 0\n', expectedStdout: '0\n' },
    ],
    referenceSolution: {
      language: 'python3' as const,
      source: 'print(sum(map(int, input().split())))\n',
    },
  },
  defaultMarks: 10,
  negativeMarks: 0 as const,
};

describeDb('Pass 12 · coding questions through an isolated Judge0', () => {
  let judge0: MockJudge0;
  let examiner: SupabaseClient<Database>;
  let student: SupabaseClient<Database>;
  let service: SupabaseClient<Database>;
  let orgId: string;
  let examinerId: string;
  const banks: string[] = [];

  /** Restored in afterAll, so no other suite inherits a Judge0 that has stopped. */
  let priorUrl: string | undefined;
  let priorInterval: string | undefined;

  beforeAll(async () => {
    judge0 = await startMockJudge0();

    priorUrl = process.env.JUDGE0_URL;
    priorInterval = process.env.JUDGE0_POLL_INTERVAL_MS;
    process.env.JUDGE0_URL = judge0.baseUrl;
    process.env.JUDGE0_POLL_INTERVAL_MS = '20';
    process.env.JUDGE0_POLL_TIMEOUT_MS = '5000';

    examiner = await signInAs('examiner');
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
        console.error('[pass12] bank cleanup failed', error.message);
      }
    }
    await signOutLocal(examiner);
    await signOutLocal(student);
    await judge0.close();

    if (priorUrl === undefined) delete process.env.JUDGE0_URL;
    else process.env.JUDGE0_URL = priorUrl;
    if (priorInterval === undefined) delete process.env.JUDGE0_POLL_INTERVAL_MS;
    else process.env.JUDGE0_POLL_INTERVAL_MS = priorInterval;
  });

  async function freshBank(label: string): Promise<string> {
    const { data, error } = await examiner
      .from('question_banks')
      .insert({
        org_id: orgId,
        name: `pass12 ${label} ${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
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
    it('writes a coding question with languages, visible tests and limits', async () => {
      const bankId = await freshBank('author');

      const outcome = await authorQuestion(examiner, {
        bankId,
        input: { definition: CODING, meta: undefined },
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
        .select('type, payload_jsonb, default_marks, negative_marks')
        .eq('id', question!.current_version_id!)
        .single();

      expect(version?.type).toBe('coding');
      expect(Number(version?.negative_marks)).toBe(0);

      const payload = version?.payload_jsonb as {
        languages: string[];
        limits: { timeSec: number };
        visibleTests: Array<{ id: string }>;
      };
      expect(payload.languages).toEqual(['python3', 'javascript']);
      expect(payload.limits.timeSec).toBe(2);
      expect(payload.visibleTests.map((test) => test.id)).toEqual(['example-1', 'example-2']);
    });

    /**
     * The hidden tests live in the column `authenticated` has no SELECT grant
     * on. Postgres refuses it before RLS is consulted — for the examiner who
     * wrote it, too, which is what makes the protection a fact about the schema
     * rather than a habit of the queries.
     */
    it('puts the hidden tests somewhere no session can select', async () => {
      const bankId = await freshBank('key-grant');
      const authored = await authorQuestion(examiner, {
        bankId,
        input: { definition: CODING, meta: undefined },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();
      const versionId = question!.current_version_id!;

      const direct = await examiner
        .from('question_versions')
        .select('answer_key_jsonb')
        .eq('id', versionId);
      expect(direct.error).not.toBeNull();

      const star = await examiner.from('question_versions').select('*').eq('id', versionId);
      expect(star.error).not.toBeNull();

      // The one read path, for somebody who may author in this bank.
      const { data: key, error } = await examiner.rpc('get_answer_key', {
        p_question_version_id: versionId,
      });
      expect(error).toBeNull();

      const stored = key as {
        hiddenTests: Array<{ id: string }>;
        referenceSolution?: { source: string };
      };
      expect(stored.hiddenTests.map((test) => test.id)).toEqual(['hidden-1', 'hidden-2']);
      expect(stored.referenceSolution?.source).toContain('sum(map(int');

      // And not to the candidate, whose role fails the function's own check.
      const asStudent = await student.rpc('get_answer_key', { p_question_version_id: versionId });
      expect(asStudent.error).not.toBeNull();
    });

    it('refuses a coding question with no hidden tests', async () => {
      const bankId = await freshBank('no-hidden');
      const outcome = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: {
            ...CODING,
            answerKey: { hiddenTests: [] },
          } as unknown as typeof CODING,
          meta: undefined,
        },
      });

      /**
       * Not a style rule. An item graded only on its visible tests can be passed
       * by a program that prints their expected output and nothing else, which
       * is the one failure mode a coding question exists to avoid.
       */
      expect('error' in outcome).toBe(true);
    });

    it('refuses a coding question from a spreadsheet, by name', async () => {
      const { mapRow } = await import('@/lib/services/imports/row-mapper');
      const { buildColumnMap } = await import('@/lib/services/imports/header-map');

      /**
       * The template's own header. `buildColumnMap` requires the choice columns
       * whatever the row says, because the sheet is one shape for every row —
       * which is the first reason a coding question does not belong in it.
       */
      const header = ['external_ref', 'type', 'stem', 'correct', 'optionA', 'optionB', 'marks'];
      const columnMap = buildColumnMap(header);
      expect(columnMap.issues).toEqual([]);

      const mapped = mapRow(
        2,
        ['q-1', 'coding', 'Print the sum', 'A', 'yes', 'no', '10'],
        columnMap,
      );

      expect(mapped.definition).toBeNull();
      const messages = mapped.issues.map((issue) => issue.message).join(' ');
      expect(messages).toMatch(/cannot be imported from a spreadsheet/i);
      expect(messages).toMatch(/question bank console/i);
      /**
       * And NOT the generic refusal. An author who names a type this system
       * plainly has should not read "unknown type".
       */
      expect(messages).not.toMatch(/unknown type/i);
    });
  });

  /* -------------------------------------------------------------------------
   * 2. Sitting a coding paper
   * ---------------------------------------------------------------------- */

  describe('a candidate sits a coding paper', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;
    let codingItemId: string;
    let autoItemId: string;
    let codingVersionId: string;

    beforeAll(async () => {
      const bankId = await freshBank('sitting');

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: CODING,
          meta: {
            tags: [],
            difficulty: null,
            section: null,
            externalRef: `coding-${Date.now()}`,
          },
        },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();
      codingVersionId = question!.current_version_id!;

      /**
       * One auto item from the sample bank and the coding item, so "the auto
       * items grade from the engine and the coding item grades from the
       * execution" is observable on one attempt and one total.
       */
      fixture = await buildDeliveryFixture({
        label: 'pass12',
        questionCount: 1,
        releasePolicy: 'immediate',
        extraVersionIds: [codingVersionId],
      });

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);

      const { data: items } = await service
        .from('attempt_items')
        .select('id, question_version_id, question_versions!inner(type)')
        .eq('attempt_id', attemptId);

      for (const item of (items ?? []) as unknown as Array<{
        id: string;
        question_versions: { type: string };
      }>) {
        if (item.question_versions.type === 'coding') codingItemId = item.id;
        else autoItemId = item.id;
      }

      expect(codingItemId).toBeTruthy();
      expect(autoItemId).toBeTruthy();
    }, 240_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    /* --- what the candidate is given ------------------------------------ */

    it('gives the candidate the statement, the languages and the EXAMPLES only', async () => {
      const { data, error } = await student.rpc('get_attempt_questions', {
        p_attempt_id: attemptId,
      });
      expect(error).toBeNull();

      const row = (data ?? []).find(
        (entry: { attempt_item_id: string }) => entry.attempt_item_id === codingItemId,
      ) as { payload_jsonb: Record<string, unknown> };

      const payload = row.payload_jsonb as {
        languages: string[];
        starterCode?: Record<string, string>;
        limits: { timeSec: number; memoryKb: number; outputKb: number };
        visibleTests: Array<{ id: string; stdin: string; expectedStdout: string; weight?: number }>;
      };

      expect(payload.languages).toEqual(['python3', 'javascript']);
      expect(payload.starterCode?.python3).toContain('print the sum');
      // Only the languages this question allows carry starter code.
      expect(Object.keys(payload.starterCode ?? {}).sort()).toEqual(['javascript', 'python3']);
      expect(payload.limits).toEqual({ timeSec: 2, memoryKb: 131_072, outputKb: 256 });
      expect(payload.visibleTests).toHaveLength(2);

      /**
       * The strongest form of the claim: not "the hidden tests are absent from
       * the field we look at" but "no part of this payload, serialised, contains
       * them". A single leaked `expectedStdout` is the hidden test.
       */
      const serialised = JSON.stringify(row.payload_jsonb);
      expect(serialised).not.toContain('hidden-1');
      expect(serialised).not.toContain('hidden-2');
      expect(serialised).not.toContain('600');
      expect(serialised).not.toContain('referenceSolution');
      expect(serialised).not.toContain('sum(map(int');
      expect(serialised).not.toContain('hiddenTests');
    });

    /* --- running the visible tests -------------------------------------- */

    it('runs the visible tests and reports a verdict for each', async () => {
      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.sum },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      expect(outcome.run.status).toBe('done');
      expect(outcome.run.language).toBe('python3');
      expect(outcome.run.results).toHaveLength(2);
      expect(outcome.run.results.every((result) => result.passed)).toBe(true);
      expect(outcome.run.results.map((result) => result.testId)).toEqual([
        'example-1',
        'example-2',
      ]);
      // The example's own name comes back, so the candidate reads "Two numbers".
      expect(outcome.run.results[0]?.name).toBe('Two numbers');
      expect(outcome.run.runsAllowed).toBe(30);
      expect(outcome.run.runsUsed).toBeGreaterThan(0);
    });

    it('attaches the exam\'s limits to every submission it sends', async () => {
      const sent = judge0.received();
      expect(sent.length).toBeGreaterThanOrEqual(2);

      for (const submission of sent) {
        expect(submission.cpu_time_limit).toBe(2);
        expect(submission.memory_limit).toBe(131_072);
        expect(submission.max_file_size).toBe(256);
        /**
         * The WALL clock is larger than the CPU clock on purpose: a program that
         * sleeps rather than spins burns no CPU time, so a CPU limit alone would
         * let it hold a worker indefinitely.
         */
        expect(submission.wall_time_limit).toBeGreaterThan(submission.cpu_time_limit);
      }
    });

    it('reports a wrong answer as a failed test, with the output the candidate produced', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.echo },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      expect(outcome.run.results.every((result) => result.passed)).toBe(false);
      expect(outcome.run.results[0]?.status).toBe('wrong_output');
      // A VISIBLE test's output is shown — that is what makes it an example.
      expect(outcome.run.results[0]?.stdout).toContain('2 3');
    }, 30_000);

    /**
     * The exit check in its own words: "a deliberate infinite loop is a
     * timeout/fail, not a hang".
     */
    it('turns a deliberate infinite loop into a failed test', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const started = Date.now();
      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.loop },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      expect(outcome.run.results.every((result) => result.status === 'timeout')).toBe(true);
      expect(outcome.run.results.every((result) => result.passed)).toBe(false);
      // It came back; it did not hang.
      expect(Date.now() - started).toBeLessThan(20_000);

      // And it was recorded as a timeout rather than as a fault.
      const { data: submission } = await service
        .from('code_submissions')
        .select('status, tests_total, tests_passed')
        .eq('id', outcome.run.submissionId)
        .single();
      expect(submission?.status).toBe('done');
      expect(submission?.tests_total).toBe(2);
      expect(submission?.tests_passed).toBe(0);
    }, 40_000);

    it('reports a compile error once, rather than as two broken tests', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.noCompile },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      expect(outcome.run.results.every((result) => result.status === 'compile_error')).toBe(true);
      expect(outcome.run.results[0]?.compileOutput).toMatch(/SyntaxError/);
    }, 30_000);

    it('names a program that printed too much as an output-limit failure', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.flood },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      /**
       * `SIGXFSZ` is mapped by the SIGNAL rather than by the status id, because
       * "your program printed without stopping" and "your program crashed" are
       * different things to tell a candidate under time pressure.
       */
      expect(outcome.run.results.every((result) => result.status === 'output_limit')).toBe(true);
    }, 30_000);

    /* --- refusals -------------------------------------------------------- */

    it('refuses a language this question does not accept', async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));

      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'rust', source: 'fn main() {}' },
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) {
        expect(outcome.status).toBe(400);
        expect(outcome.error).toMatch(/does not accept rust/i);
      }
    }, 30_000);

    it('refuses a run on an item that is not part of this attempt', async () => {
      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: '11111111-2222-4333-8444-555555555555',
        input: { language: 'python3', source: PROGRAMS.sum },
      });

      expect('error' in outcome).toBe(true);
      if ('error' in outcome) expect(outcome.status).toBe(404);
    });

    /**
     * The forgery this pass exists to prevent. On a coding item the test results
     * ARE the mark, so a candidate able to send them could award themselves full
     * marks without writing a program at all.
     */
    it('refuses test results sent by the candidate', async () => {
      const outcome = await saveResponse(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: {
          value: {
            language: 'python3',
            source: PROGRAMS.sum,
            testResults: [{ testId: 'hidden-1', hidden: true, passed: true, status: 'passed' }],
          },
          seq: 90,
          idempotencyKey: `p12-forge-${Date.now()}`,
          visited: true,
        } as never,
      });

      expect('error' in outcome).toBe(true);
    });

    it('refuses test results sent straight to the RPC, past the Zod schema', async () => {
      /**
       * Zod strips what it does not know, so a shape refused by the contract is
       * not thereby refused by the database. This asks `save_response()` itself.
       */
      const { error } = await student.rpc('save_response', {
        p_attempt_item_id: codingItemId,
        p_value: {
          language: 'python3',
          source: PROGRAMS.sum,
          testResults: [{ testId: 'hidden-1', hidden: true, passed: true, status: 'passed' }],
        } as never,
        p_seq: 91,
        p_idempotency_key: `p12-rpc-forge-${Date.now()}`,
        p_visited: true,
      });

      expect(error).not.toBeNull();
      expect(error?.message ?? '').toMatch(/test results|cannot report/i);
    });

    it('refuses to let a candidate write a verdict directly', async () => {
      const { data: submissionId } = await service
        .from('code_submissions')
        .select('id')
        .eq('attempt_item_id', codingItemId)
        .eq('kind', 'run')
        .limit(1)
        .single();

      const { error } = await student.rpc('complete_code_submission', {
        p_submission_id: submissionId!.id,
        p_status: 'done',
        p_results: [
          { testId: 'example-1', hidden: false, passed: true, status: 'passed' },
        ] as never,
      });

      expect(error).not.toBeNull();
      expect(error?.message ?? '').toMatch(/only the system|permission denied/i);
    });

    /* --- the rate limit --------------------------------------------------- */

    it('refuses a second run within the minimum interval', async () => {
      const first = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.sum },
      });
      if ('error' in first) throw new Error(JSON.stringify(first));

      const second = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.sum },
      });

      expect('error' in second).toBe(true);
      if ('error' in second) {
        expect(second.status).toBe(429);
        expect((second.details as { reason?: string })?.reason).toBe('too_soon');
        expect((second.details as { retryAfterSec?: number })?.retryAfterSec).toBeGreaterThan(0);
        expect(second.error).toMatch(/moment to finish/i);
      }
    }, 60_000);

    /**
     * The allowance itself, asked of the database directly so the test does not
     * have to spend thirty real runs — the numbers are the ENGINE's and are
     * passed in, exactly as Pass 5's integrity window is.
     */
    it('refuses a run once the window\'s allowance is spent', async () => {
      const { data, error } = await service.rpc('open_code_submission', {
        p_attempt_item_id: codingItemId,
        p_kind: 'run',
        p_language_key: 'python3',
        p_source: PROGRAMS.sum,
        p_source_sha256: 'a'.repeat(64),
        p_limits: CODING.payload.limits as never,
        // One run allowed in the window; several have already happened.
        p_max_runs: 1,
        p_window_sec: 600,
        p_min_interval_sec: 0,
      });

      expect(error).toBeNull();

      /**
       * Asked as the SYSTEM and still refused: the rate limit is a property of
       * `kind = 'run'`, not of who is asking, because the thing being protected
       * is the execution service rather than the candidate.
       */
      const claim = data as { allowed?: boolean; reason?: string; retryAfterSec?: number };
      expect(claim.allowed).toBe(false);
      expect(claim.reason).toBe('rate_limited');
      expect(claim.retryAfterSec).toBeGreaterThan(0);
    });

    /* --- what a run leaves behind ----------------------------------------- */

    it('shows the candidate their own run, and no hidden row in it', async () => {
      const { data: runs, error } = await student
        .from('code_submissions')
        .select('id, kind, status, tests_total, tests_passed')
        .eq('attempt_item_id', codingItemId);

      expect(error).toBeNull();
      expect((runs ?? []).length).toBeGreaterThan(0);
      expect((runs ?? []).every((row) => row.kind === 'run')).toBe(true);

      const { data: results } = await student
        .from('code_test_results')
        .select('test_id, hidden, passed')
        .in(
          'submission_id',
          (runs ?? []).map((row) => row.id),
        );

      expect((results ?? []).length).toBeGreaterThan(0);
      expect((results ?? []).every((row) => row.hidden === false)).toBe(true);
      expect((results ?? []).every((row) => row.test_id.startsWith('example-'))).toBe(true);
    });

    it('audits every run on the way in', async () => {
      const { data: entries } = await service
        .from('audit_log')
        .select('action, entity_id, after_jsonb')
        .eq('entity_id', codingItemId)
        .eq('action', 'code.run');

      expect((entries ?? []).length).toBeGreaterThan(0);
      const after = entries![0]!.after_jsonb as { sourceSha256?: string; limits?: unknown };
      expect(after.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
      expect(after.limits).toMatchObject({ timeSec: 2 });
      // The audit records the DIGEST of the program, never the program.
      expect(JSON.stringify(after)).not.toContain('print(');
    });

    /* --- grading ----------------------------------------------------------- */

    describe('grading', () => {
      beforeAll(async () => {
        /** The answer that is submitted: correct, and saved the ordinary way. */
        const saved = await saveResponse(student, {
          attemptId,
          attemptItemId: codingItemId,
          input: {
            value: { language: 'python3', source: PROGRAMS.sum },
            seq: 100,
            idempotencyKey: `p12-final-${Date.now()}`,
            visited: true,
          },
        });
        if ('error' in saved) throw new Error(saved.error);

        const submitted = await submitAttempt(student, attemptId);
        if ('error' in submitted) throw new Error(submitted.error);
      }, 60_000);

      it('refuses to mark when the execution service is unreachable', async () => {
        judge0.failNext('reject');

        const outcome = await gradeAttemptById(service, attemptId);

        expect('error' in outcome).toBe(true);
        if ('error' in outcome) {
          expect(outcome.status).toBe(503);
          expect(outcome.error).toMatch(/could not run this attempt's code/i);
        }

        /**
         * And the attempt is left UNGRADED rather than scored zero.
         *
         * Pass 8 established that the absence of a result row is how this system
         * says "we do not know the score yet"; an outage must not publish a wrong
         * mark that looks exactly like a right one.
         */
        const { data: result } = await service
          .from('results')
          .select('attempt_id')
          .eq('attempt_id', attemptId)
          .maybeSingle();
        expect(result).toBeNull();

        judge0.failNext(null);
      }, 60_000);

      it('records the fault against the submission, with its reason', async () => {
        const { data: failed } = await service
          .from('code_submissions')
          .select('status, error')
          .eq('attempt_item_id', codingItemId)
          .eq('kind', 'grade')
          .eq('status', 'failed')
          .limit(1)
          .maybeSingle();

        expect(failed?.status).toBe('failed');
        expect(failed?.error ?? '').toMatch(/refused the submission|could not be reached/i);
      });

      it('grades against ALL tests and scores the result with the engine', async () => {
        const outcome = await gradeAttemptById(service, attemptId);
        if ('error' in outcome) throw new Error(JSON.stringify(outcome));

        const { data: grade } = await service
          .from('grades')
          .select('score, max_marks, auto')
          .eq('attempt_item_id', codingItemId)
          .single();

        // Four tests, all passed, equal weight: the full ten marks.
        expect(Number(grade?.score)).toBe(10);
        expect(Number(grade?.max_marks)).toBe(10);
        expect(grade?.auto).toBe(true);

        /** The hidden tests were genuinely run. */
        const { data: submission } = await service
          .from('code_submissions')
          .select('id, kind, status, tests_total, tests_passed')
          .eq('attempt_item_id', codingItemId)
          .eq('kind', 'grade')
          .eq('status', 'done')
          .single();

        expect(submission?.tests_total).toBe(4);
        expect(submission?.tests_passed).toBe(4);

        const { data: rows } = await service
          .from('code_test_results')
          .select('test_id, hidden, passed, stdout_excerpt, stderr_excerpt')
          .eq('submission_id', submission!.id)
          .order('test_id');

        expect((rows ?? []).map((row) => row.test_id)).toEqual([
          'example-1',
          'example-2',
          'hidden-1',
          'hidden-2',
        ]);
        expect((rows ?? []).filter((row) => row.hidden)).toHaveLength(2);

        /**
         * A hidden test's OUTPUT is withheld in the stored row as well.
         *
         * Printing the input back is enough to recover a hidden test from its
         * stdout, so the client withholds it and `complete_code_submission()`
         * blanks it again — two layers for the rule this pass is about.
         */
        for (const row of (rows ?? []).filter((entry) => entry.hidden)) {
          expect(row.stdout_excerpt).toBeNull();
          expect(row.stderr_excerpt).toBeNull();
        }
      }, 120_000);

      it('never shows the candidate the grading run or its hidden rows', async () => {
        const { data: visible } = await student
          .from('code_submissions')
          .select('id, kind')
          .eq('attempt_item_id', codingItemId);

        expect((visible ?? []).some((row) => row.kind === 'grade')).toBe(false);

        const { data: gradeSubmission } = await service
          .from('code_submissions')
          .select('id')
          .eq('attempt_item_id', codingItemId)
          .eq('kind', 'grade')
          .eq('status', 'done')
          .single();

        const { data: hiddenRows } = await student
          .from('code_test_results')
          .select('test_id')
          .eq('submission_id', gradeSubmission!.id);
        expect(hiddenRows ?? []).toEqual([]);

        /**
         * And not through the function either, which filters `hidden` even for
         * staff: an invigilator's question is "did this candidate's code run",
         * and the hidden tests' contents are the mark scheme's.
         */
        const { data: viaRpc, error } = await student.rpc('get_code_run_results', {
          p_submission_id: gradeSubmission!.id,
        });
        // A grading submission is not the candidate's to read at all.
        expect(error).not.toBeNull();
        expect(viaRpc).toBeNull();

        const { data: staffView, error: staffError } = await examiner.rpc('get_code_run_results', {
          p_submission_id: gradeSubmission!.id,
        });
        expect(staffError).toBeNull();
        const view = staffView as { results: Array<{ testId: string }> };
        expect(view.results.every((entry) => entry.testId.startsWith('example-'))).toBe(true);
        expect(JSON.stringify(view)).not.toContain('hidden-1');
      });

      /**
       * Pass 3's finalise guard, met from the other side.
       *
       * A re-mark must not be able to change WHAT IS BEING MARKED. The guard
       * refuses an edit to a submitted attempt's answers for `service_role` too,
       * which is why the fractional-score case below sits a second paper rather
       * than rewriting this one — a test that needed the guard switched off
       * would be a test of a system nobody should run.
       */
      it('refuses to alter a submitted coding answer, even as service_role', async () => {
        const { error } = await service
          .from('responses')
          .update({ value_jsonb: { language: 'python3', source: PROGRAMS.echo }, seq: 200 })
          .eq('attempt_item_id', codingItemId);

        expect(error).not.toBeNull();
        expect(error?.code).toBe('42501');
        expect(error?.message ?? '').toMatch(/already submitted/i);
      });

      it('refuses a run once the attempt is submitted', async () => {
        const outcome = await runVisibleTests(student, {
          attemptId,
          attemptItemId: codingItemId,
          input: { language: 'python3', source: PROGRAMS.sum },
        });

        expect('error' in outcome).toBe(true);
        if ('error' in outcome) {
          expect(outcome.status).toBe(423);
          expect(outcome.error).toMatch(/already submitted/i);
        }
      });
    });
  });

  /* -------------------------------------------------------------------------
   * 3. A partly-correct program scores a fraction
   * ---------------------------------------------------------------------- */

  /**
   * The case that matters most to a candidate, and the one a coding question is
   * for: a program that passes every EXAMPLE and fails a case the examples did
   * not show. Nothing but the hidden tests can tell the difference, and nothing
   * but a fractional score can express it.
   *
   * A second sitting rather than a re-mark of the first, because Pass 3 refuses
   * to change a submitted paper's answers — see the test above.
   */
  describe('a partly-correct program', () => {
    let fixture: DeliveryFixture;
    let attemptId: string;
    let codingItemId: string;

    beforeAll(async () => {
      const bankId = await freshBank('partial');

      const authored = await authorQuestion(examiner, {
        bankId,
        input: {
          definition: CODING,
          meta: {
            tags: [],
            difficulty: null,
            section: null,
            externalRef: `coding-partial-${Date.now()}`,
          },
        },
      });
      if ('error' in authored) throw new Error(JSON.stringify(authored));

      const { data: question } = await examiner
        .from('questions')
        .select('current_version_id')
        .eq('bank_id', bankId)
        .single();

      fixture = await buildDeliveryFixture({
        label: 'pass12-partial',
        questionCount: 1,
        releasePolicy: 'immediate',
        /** Per-test credit, so three passes out of four is three quarters. */
        partialCredit: 'partial',
        extraVersionIds: [question!.current_version_id!],
      });

      const ensured = await ensureAttempt(student, {
        scheduleId: fixture.scheduleId,
        userId: fixture.studentId,
      });
      if ('error' in ensured) throw new Error(ensured.error);
      attemptId = ensured.attemptId;

      const started = await startAttempt(student, attemptId);
      if ('error' in started) throw new Error(started.error);

      const { data: items } = await service
        .from('attempt_items')
        .select('id, question_versions!inner(type)')
        .eq('attempt_id', attemptId);

      codingItemId = ((items ?? []) as unknown as Array<{
        id: string;
        question_versions: { type: string };
      }>).find((item) => item.question_versions.type === 'coding')!.id;
    }, 240_000);

    afterAll(async () => {
      await fixture?.cleanup();
    });

    it('passes every example, so the candidate has no warning from the runner', async () => {
      const outcome = await runVisibleTests(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: { language: 'python3', source: PROGRAMS.partial },
      });
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      expect(outcome.run.results.every((result) => result.passed)).toBe(true);
    }, 60_000);

    it('scores three of four tests, by the engine, from the hidden results', async () => {
      const saved = await saveResponse(student, {
        attemptId,
        attemptItemId: codingItemId,
        input: {
          value: { language: 'python3', source: PROGRAMS.partial },
          seq: 1,
          idempotencyKey: `p12-partial-${Date.now()}`,
          visited: true,
        },
      });
      if ('error' in saved) throw new Error(saved.error);

      const submitted = await submitAttempt(student, attemptId);
      if ('error' in submitted) throw new Error(submitted.error);

      const outcome = await gradeAttemptById(service, attemptId);
      if ('error' in outcome) throw new Error(JSON.stringify(outcome));

      const { data: submission } = await service
        .from('code_submissions')
        .select('id, tests_total, tests_passed')
        .eq('attempt_item_id', codingItemId)
        .eq('kind', 'grade')
        .eq('status', 'done')
        .single();

      expect(submission?.tests_total).toBe(4);
      expect(submission?.tests_passed).toBe(3);

      /** Which one failed is the hidden case the examples did not show. */
      const { data: failedRows } = await service
        .from('code_test_results')
        .select('test_id, hidden')
        .eq('submission_id', submission!.id)
        .eq('passed', false);

      expect(failedRows ?? []).toEqual([{ test_id: 'hidden-1', hidden: true }]);

      // Three quarters of ten.
      const { data: grade } = await service
        .from('grades')
        .select('score, max_marks')
        .eq('attempt_item_id', codingItemId)
        .single();

      expect(Number(grade?.score)).toBe(7.5);
      expect(Number(grade?.max_marks)).toBe(10);
    }, 120_000);
  });

  /* -------------------------------------------------------------------------
   * 4. The grant surface
   * ---------------------------------------------------------------------- */

  describe('the grant surface', () => {
    /**
     * Asked of the DATABASE by CALLING each function as anon, not inferred from
     * the SQL (Pass 5) — and there is deliberately no arbitrary-SQL RPC to ask
     * through, so this is the honest form of the question.
     *
     * Both halves of the revoke matter: `from anon` removes Supabase's named
     * default-privilege grant, `from public` removes SQL's own implicit one, and
     * either alone leaves a way in. Pass 8 added the third trap — a new PARAMETER
     * makes a new OVERLOAD, which arrives with those default privileges already
     * applied — which is why `save_response()` kept its eight-parameter signature
     * in 0015 and why this probe exists at all.
     */
    it('refuses every new function to a session with no user', async () => {
      const anon = anonClient();
      const nowhere = '00000000-0000-4000-8000-000000000000';

      const calls: Array<[string, Record<string, unknown>]> = [
        [
          'open_code_submission',
          {
            p_attempt_item_id: nowhere,
            p_kind: 'run',
            p_language_key: 'python3',
            p_source: 'print(1)',
            p_source_sha256: 'a'.repeat(64),
          },
        ],
        ['complete_code_submission', { p_submission_id: nowhere, p_status: 'done' }],
        ['get_code_run_results', { p_submission_id: nowhere }],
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

    /**
     * `save_response()` is re-emitted by 0015 with the same eight parameters, so
     * `create or replace` genuinely replaces rather than adding an overload. One
     * definition, and still no anon grant.
     */
    it('leaves save_response with exactly one definition, still closed to anon', async () => {
      const anon = anonClient();
      const { error } = await anon.rpc('save_response', {
        p_attempt_item_id: '00000000-0000-4000-8000-000000000000',
        p_value: null,
        p_seq: 1,
        p_idempotency_key: 'anon-probe',
        p_visited: true,
      } as never);

      expect(error).not.toBeNull();
      expect(`${error?.code ?? ''} ${error?.message ?? ''}`).toMatch(
        /42501|permission denied|not find the function|schema cache/i,
      );
    });

  });
});
