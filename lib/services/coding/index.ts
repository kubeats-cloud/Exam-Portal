import 'server-only';

import { createHash } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  codeRunPolicy,
  isOk,
  validateCodingPayload,
  validateCodingResponse,
  type CodeLanguageKey,
  type CodeTest,
  type CodeTestResult,
  type CodingKey,
  type CodingPayload,
} from '@/lib/engine';
import { RunCodeInput, type CodeRunView } from '@/lib/contracts';
import { createServiceRoleClient } from '@/lib/db/service';
import type { Database } from '@/lib/db/types';
import { executeTests, judge0Available } from './judge0';
import { judge0LanguageId } from './languages';

export * from './judge0';
export * from './languages';

type Client = SupabaseClient<Database>;
type Fail = { error: string; status: number; details?: unknown };

/**
 * Coding questions — the execution half (Pass 12, BUILD-SPEC §14).
 *
 * Division of labour:
 *   lib/engine          decides — is this payload valid, what does a result set
 *                      score, how often may a candidate run the examples
 *   this module         talks to the isolated execution service and records what
 *                      happened
 *   Postgres            enforces — who may open a submission, the rate limit
 *                      itself, and that only the system may write a result
 *
 * Nothing here scores anything. `scoreCoding()` in the engine does that, from the
 * per-test verdicts this module obtained — which is why every weighting rule is
 * unit-tested without a container.
 */

const sha256Hex = (input: string): string =>
  createHash('sha256').update(input, 'utf8').digest('hex');

/* ---------------------------------------------------------------------------
 * "Run the visible tests" — during the exam
 * ------------------------------------------------------------------------- */

/**
 * Runs the candidate's code against the VISIBLE tests only.
 *
 * Read as the CANDIDATE: the item, its payload and the attempt all come back
 * through RLS, so a request for somebody else's item finds nothing. The hidden
 * tests are not read at all — this path never touches `answer_key_jsonb`, which
 * it could not select anyway.
 */
export async function runVisibleTests(
  supabase: Client,
  params: { attemptId: string; attemptItemId: string; input: unknown },
): Promise<{ run: CodeRunView } | Fail> {
  const parsed = RunCodeInput.safeParse(params.input ?? {});
  if (!parsed.success) {
    return {
      error: 'Validation failed',
      status: 400,
      details: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
    };
  }
  const input = parsed.data;

  if (!judge0Available()) {
    /**
     * 503, and an honest sentence.
     *
     * A candidate pressing "run" on a deployment with no execution service must
     * be told that the service is missing, not that their code is wrong. Their
     * answer is still saved and still graded — if the service is back by then.
     */
    return {
      error:
        'The code runner is not available at the moment. Your code is still saved, and you can ' +
        'carry on writing — tell the invigilator so it can be looked at.',
      status: 503,
    };
  }

  /* --- the item, as the candidate --------------------------------------- */
  const { data: item, error: itemError } = await supabase
    .from('attempt_items')
    .select('id, attempt_id, question_version_id')
    .eq('id', params.attemptItemId)
    .eq('attempt_id', params.attemptId)
    .maybeSingle();

  if (itemError) return { error: itemError.message, status: 400 };
  if (!item) return { error: 'That question is not part of this attempt', status: 404 };

  /**
   * The payload comes from `get_attempt_questions()`, the same function the
   * runner renders from — so the tests that are run are exactly the tests the
   * candidate was shown, and the answer key is nowhere on this path.
   */
  const { data: questions, error: questionError } = await supabase.rpc('get_attempt_questions', {
    p_attempt_id: params.attemptId,
  });

  if (questionError) return { error: questionError.message, status: 400 };

  const row = (questions ?? []).find(
    (entry: { attempt_item_id: string }) => entry.attempt_item_id === params.attemptItemId,
  ) as { type?: string; payload_jsonb?: unknown } | undefined;

  if (!row) return { error: 'That question is not part of this attempt', status: 404 };
  if (row.type !== 'coding') {
    return { error: 'That question does not take code', status: 409 };
  }

  const payload = validateCodingPayload(row.payload_jsonb);
  if (!isOk(payload)) {
    return { error: 'This question is not configured correctly', status: 500 };
  }

  if (!payload.value.languages.includes(input.language)) {
    return {
      error: `This question does not accept ${input.language}`,
      status: 400,
    };
  }

  const languageId = judge0LanguageId(input.language);
  if (languageId === null) {
    return {
      error: `This deployment cannot run ${input.language}. Tell the invigilator.`,
      status: 503,
    };
  }

  if (payload.value.visibleTests.length === 0) {
    return {
      error: 'This question has no example tests to run',
      status: 409,
    };
  }

  /* --- claim a run (authorisation + the rate limit, atomically) ---------- */
  const policy = codeRunPolicy();
  const sourceSha = sha256Hex(input.source);

  const { data: claimed, error: claimError } = await supabase.rpc('open_code_submission', {
    p_attempt_item_id: params.attemptItemId,
    p_kind: 'run',
    p_language_key: input.language,
    p_source: input.source,
    p_source_sha256: sourceSha,
    p_limits: payload.value.limits as never,
    p_max_runs: policy.maxRuns,
    p_window_sec: policy.windowSec,
    p_min_interval_sec: policy.minIntervalSec,
    ...(input.sessionId ? { p_session_id: input.sessionId } : {}),
  });

  if (claimError) {
    return {
      error: claimError.message,
      status: claimError.code === 'P0002' ? 404 : claimError.code === '42501' ? 423 : 400,
    };
  }

  const claim = (claimed ?? {}) as {
    allowed?: boolean;
    submissionId?: string;
    reason?: string;
    retryAfterSec?: number;
    used?: number;
    limit?: number;
  };

  if (!claim.allowed || !claim.submissionId) {
    return {
      error:
        claim.reason === 'too_soon'
          ? `Give the last run a moment to finish — try again in ${claim.retryAfterSec ?? 3} seconds.`
          : `You have used all ${claim.limit ?? policy.maxRuns} test runs for now. You can run again ` +
            `in about ${Math.ceil((claim.retryAfterSec ?? 60) / 60)} minute(s). Your code is still saved.`,
      status: 429,
      details: {
        reason: claim.reason ?? 'rate_limited',
        retryAfterSec: claim.retryAfterSec ?? 60,
        used: claim.used ?? 0,
        limit: claim.limit ?? policy.maxRuns,
      },
    };
  }

  /* --- execute ----------------------------------------------------------- */
  const tests = payload.value.visibleTests.map((test) => ({ ...test, hidden: false }));
  const executed = await executeTests({
    languageId,
    source: input.source,
    limits: payload.value.limits,
    tests,
  });

  /**
   * The outcome is recorded with the SERVICE-ROLE client.
   *
   * `complete_code_submission()` is `service_role` only, deliberately: a
   * candidate who could write their own test results could pass every hidden test
   * without running anything, which on a coding item is the whole mark. This is
   * the same rule as Pass 5's suspension — a verdict the server computes is never
   * writable with the credentials of the person it is about.
   */
  const service = createServiceRoleClient(
    'a code execution verdict is the server\'s own finding; a candidate who could write one could award themselves the marks',
  );

  const { error: completeError } = await service.rpc('complete_code_submission', {
    p_submission_id: claim.submissionId,
    p_status: executed.ok ? 'done' : 'failed',
    p_results: (executed.ok ? executed.outcome.results : []) as never,
    ...(executed.ok ? {} : { p_error: executed.error.slice(0, 500) }),
  });

  if (completeError) {
    console.error('[coding] could not record a run', completeError.message);
  }

  if (!executed.ok) {
    return {
      error:
        'The code runner could not complete this run. Your code is saved; tell the invigilator if ' +
        'it keeps happening.',
      status: 502,
      details: { submissionId: claim.submissionId },
    };
  }

  return {
    run: {
      submissionId: claim.submissionId,
      status: 'done',
      language: input.language,
      runsUsed: claim.used ?? 0,
      runsAllowed: claim.limit ?? policy.maxRuns,
      results: executed.outcome.results.map((result) => ({
        testId: result.testId,
        name: payload.value.visibleTests.find((test) => test.id === result.testId)?.name ?? null,
        passed: result.passed,
        status: result.status,
        timeMs: result.timeMs ?? null,
        memoryKb: result.memoryKb ?? null,
        stdout: result.stdout ?? null,
        stderr: result.stderr ?? null,
        compileOutput: result.compileOutput ?? null,
      })),
    },
  };
}

/* ---------------------------------------------------------------------------
 * Grading — every test, in the worker
 * ------------------------------------------------------------------------- */

export interface CodingExecution {
  attemptItemId: string;
  results: CodeTestResult[];
}

export type CodingExecutionOutcome =
  | { ok: true; executions: CodingExecution[] }
  | { ok: false; error: string };

interface GradableCodingItem {
  attemptItemId: string;
  type: string;
  payload: unknown;
  answerKey: unknown;
  response: unknown;
}

/**
 * Runs every coding item of an attempt against ALL of its tests.
 *
 * Called by the grading service with the SERVICE-ROLE client, before the engine
 * scores anything — so by the time `gradeAttempt()` runs, a coding item's
 * response carries its verdicts and grades like any other auto item.
 *
 * ## A failure here refuses to mark, rather than marking zero
 *
 * If the execution service is unreachable, or a batch does not settle, this
 * returns `ok: false` and the grading job FAILS. The attempt stays ungraded, the
 * job retries, and the backlog sweeper keeps it in view. That is deliberate: a
 * coding mark genuinely depends on an executor, and publishing a zero for an
 * outage would be a wrong mark that looks exactly like a right one. Pass 8
 * established the principle — the absence of a result row is how this system says
 * "we do not know the score yet".
 */
export async function runGradingExecutions(
  service: Client,
  items: readonly GradableCodingItem[],
): Promise<CodingExecutionOutcome> {
  const coding = items.filter((item) => item.type === 'coding');

  if (coding.length === 0) return { ok: true, executions: [] };

  if (!judge0Available()) {
    return {
      ok: false,
      error:
        'this attempt contains a coding question and no code execution service is configured ' +
        '(JUDGE0_URL is unset), so it cannot be marked',
    };
  }

  const executions: CodingExecution[] = [];

  for (const item of coding) {
    const payload = validateCodingPayload(item.payload);
    if (!isOk(payload)) {
      return {
        ok: false,
        error: `coding item ${item.attemptItemId} has an invalid payload and cannot be marked`,
      };
    }

    const response = validateCodingResponse(item.response);
    if (!isOk(response)) {
      return {
        ok: false,
        error: `coding item ${item.attemptItemId} has an unreadable response`,
      };
    }

    /**
     * An UNANSWERED item is not executed at all.
     *
     * There is nothing to run, the engine scores it zero from a null response,
     * and submitting an empty program to the execution service would spend a
     * container to learn that.
     */
    if (response.value === null) {
      executions.push({ attemptItemId: item.attemptItemId, results: [] });
      continue;
    }

    const key = (item.answerKey ?? {}) as Partial<CodingKey>;
    const hidden: CodeTest[] = Array.isArray(key.hiddenTests) ? key.hiddenTests : [];

    const tests = [
      ...payload.value.visibleTests.map((test) => ({ ...test, hidden: false })),
      ...hidden.map((test) => ({ ...test, hidden: true })),
    ];

    const languageId = judge0LanguageId(response.value.language as CodeLanguageKey);
    if (languageId === null) {
      return {
        ok: false,
        error: `this deployment cannot run ${response.value.language}, so item ${item.attemptItemId} cannot be marked`,
      };
    }

    const sourceSha = sha256Hex(response.value.source);

    const { data: opened, error: openError } = await service.rpc('open_code_submission', {
      p_attempt_item_id: item.attemptItemId,
      p_kind: 'grade',
      p_language_key: response.value.language,
      p_source: response.value.source,
      p_source_sha256: sourceSha,
      p_limits: payload.value.limits as never,
    });

    if (openError) return { ok: false, error: openError.message };

    const submissionId = (opened as { submissionId?: string } | null)?.submissionId;
    if (!submissionId) return { ok: false, error: 'could not open a grading submission' };

    const executed = await executeTests({
      languageId,
      source: response.value.source,
      limits: payload.value.limits,
      tests,
    });

    const { error: completeError } = await service.rpc('complete_code_submission', {
      p_submission_id: submissionId,
      p_status: executed.ok ? 'done' : 'failed',
      p_results: (executed.ok ? executed.outcome.results : []) as never,
      ...(executed.ok ? {} : { p_error: executed.error.slice(0, 500) }),
    });

    if (completeError) {
      console.error('[coding] could not record a grading run', completeError.message);
    }

    if (!executed.ok) return { ok: false, error: executed.error };

    executions.push({
      attemptItemId: item.attemptItemId,
      results: executed.outcome.results.map((result) => ({
        testId: result.testId,
        hidden: result.hidden,
        passed: result.passed,
        status: result.status,
        ...(result.timeMs === undefined ? {} : { timeMs: result.timeMs }),
        ...(result.memoryKb === undefined ? {} : { memoryKb: result.memoryKb }),
      })),
    });
  }

  return { ok: true, executions };
}

/**
 * Attaches the verdicts to a coding response, for the engine to score.
 *
 * The response the candidate stored is `{ language, source }`; grading needs
 * `{ language, source, testResults }`. The results come from `code_test_results`
 * by way of the execution above — never from anything the candidate sent, which
 * `save_response()` refuses outright.
 */
export function withTestResults(response: unknown, results: readonly CodeTestResult[]): unknown {
  if (response === null || response === undefined) return response;
  if (typeof response !== 'object' || Array.isArray(response)) return response;
  return { ...(response as Record<string, unknown>), testResults: [...results] };
}

/** The payload's shape, for callers that need the limits without re-validating. */
export function codingLimitsOf(payload: unknown): CodingPayload['limits'] | null {
  const parsed = validateCodingPayload(payload);
  return isOk(parsed) ? parsed.value.limits : null;
}
