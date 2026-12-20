import 'server-only';

import type { CodeLimits, CodeTest, CodeTestResult, CodeTestStatus } from '@/lib/engine';

/**
 * The Judge0 client (Pass 12, BUILD-SPEC §14).
 *
 * ## Isolation
 *
 * Judge0 runs as a SEPARATE service on its own network, with no published ports
 * (see docker/docker-compose.yml). It is reached only from the server — this
 * module is `server-only`, its URL is never sent to a browser, and no route hands
 * a client anything it could use to reach the service itself. At deploy it is a
 * separate host or VPC.
 *
 * A candidate who could reach Judge0 directly could run whatever they liked on
 * it with none of this application's limits, accounting or rate limiting — and
 * could run the hidden tests against a reference solution of their own. The
 * containment is the feature.
 *
 * ## Every submission carries its own caps
 *
 * `cpu_time_limit`, `wall_time_limit`, `memory_limit` and the output ceilings go
 * on each submission, from the exam's payload. Judge0's own configuration sets
 * maxima above them, so a bug in our arithmetic cannot ask for an unbounded run.
 * A program that loops forever is a TIMEOUT — a failed test, recorded as such —
 * and never a request that hangs.
 */

export interface Judge0Config {
  baseUrl: string;
  authToken: string | null;
  /** How long to wait for a batch, in total. */
  pollTimeoutMs: number;
  pollIntervalMs: number;
}

/**
 * Reads the configuration, or null when this deployment has no execution service.
 *
 * Null rather than a throw: an exam with no coding questions must not fail to
 * boot because Judge0 was never configured, and the two callers want different
 * answers — the run endpoint reports "not available", and grading REFUSES to
 * mark, which leaves the attempt ungraded rather than scoring zero.
 */
export function judge0Config(): Judge0Config | null {
  const baseUrl = (process.env.JUDGE0_URL ?? '').trim().replace(/\/+$/, '');
  if (baseUrl === '') return null;

  const token = (process.env.JUDGE0_AUTH_TOKEN ?? '').trim();

  return {
    baseUrl,
    authToken: token === '' ? null : token,
    pollTimeoutMs: Number.parseInt(process.env.JUDGE0_POLL_TIMEOUT_MS ?? '60000', 10) || 60_000,
    pollIntervalMs: Number.parseInt(process.env.JUDGE0_POLL_INTERVAL_MS ?? '400', 10) || 400,
  };
}

export function judge0Available(): boolean {
  return judge0Config() !== null;
}

/* ---------------------------------------------------------------------------
 * Judge0's own vocabulary
 * ------------------------------------------------------------------------- */

/**
 * Judge0 status ids, as its API documents them.
 *
 * 1 In Queue · 2 Processing · 3 Accepted · 4 Wrong Answer · 5 Time Limit Exceeded
 * 6 Compilation Error · 7-12 Runtime Error (SIGSEGV, SIGXFSZ, SIGFPE, SIGABRT,
 * NZEC, other) · 13 Internal Error · 14 Exec Format Error
 */
const JUDGE0_STATUS: Record<number, CodeTestStatus> = {
  3: 'passed',
  4: 'wrong_output',
  5: 'timeout',
  6: 'compile_error',
  7: 'runtime_error',
  8: 'runtime_error',
  9: 'runtime_error',
  10: 'runtime_error',
  11: 'runtime_error',
  12: 'runtime_error',
  13: 'internal_error',
  14: 'runtime_error',
};

/**
 * `SIGXFSZ` (status 8) is Judge0's "wrote too much output".
 *
 * Reported as `output_limit` rather than a generic runtime error, because the two
 * mean different things to a candidate: one is a crash, the other is a program
 * that printed in a loop. Mapped by the signal rather than the status id, which
 * is why it is a second lookup.
 */
function refineStatus(statusId: number, stderr: string): CodeTestStatus {
  const mapped = JUDGE0_STATUS[statusId] ?? 'internal_error';
  if (mapped === 'runtime_error' && /SIGXFSZ|file size limit/i.test(stderr)) {
    return 'output_limit';
  }
  return mapped;
}

interface Judge0Submission {
  language_id: number;
  source_code: string;
  stdin: string;
  expected_output: string;
  cpu_time_limit: number;
  wall_time_limit: number;
  memory_limit: number;
  max_file_size: number;
  /** One run per submission: we are testing a program, not benchmarking it. */
  number_of_runs: number;
  /** Judge0 compares its own trimmed output when `expected_output` is set. */
  redirect_stderr_to_stdout: boolean;
}

interface Judge0Result {
  token?: string;
  status?: { id?: number; description?: string };
  stdout?: string | null;
  stderr?: string | null;
  compile_output?: string | null;
  message?: string | null;
  time?: string | null;
  memory?: number | null;
}

/** The excerpt a candidate is shown for a VISIBLE test. Hidden tests get none. */
const EXCERPT_CHARS = 2_000;

function excerpt(value: string | null | undefined): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const decoded = decodeBase64(value);
  return decoded.length > EXCERPT_CHARS ? `${decoded.slice(0, EXCERPT_CHARS)}\n…(truncated)` : decoded;
}

function decodeBase64(value: string): string {
  try {
    return Buffer.from(value, 'base64').toString('utf8');
  } catch {
    return '';
  }
}

/* ---------------------------------------------------------------------------
 * The one call this application makes
 * ------------------------------------------------------------------------- */

export interface ExecuteInput {
  languageId: number;
  source: string;
  limits: CodeLimits;
  /** Each test carries `hidden`, which decides whether its output is kept. */
  tests: Array<CodeTest & { hidden: boolean }>;
}

export interface ExecuteOutcome {
  results: Array<
    CodeTestResult & {
      stdout?: string | null;
      stderr?: string | null;
      compileOutput?: string | null;
    }
  >;
}

export type ExecuteResult =
  | { ok: true; outcome: ExecuteOutcome }
  | { ok: false; error: string };

/**
 * Runs one program against a list of tests.
 *
 * Submitted as a BATCH, so a ten-test grading run is one round trip rather than
 * ten, then polled until every result has left the queue.
 *
 * ## Output is withheld for a hidden test, here as well as in SQL
 *
 * `complete_code_submission()` blanks it too. Two layers for one rule, because
 * the rule is this pass's central promise: a hidden test's stdout IS the hidden
 * test — print the input back and you have it.
 */
export async function executeTests(input: ExecuteInput): Promise<ExecuteResult> {
  const config = judge0Config();
  if (!config) {
    return {
      ok: false,
      error:
        'no code execution service is configured for this deployment (JUDGE0_URL is unset)',
    };
  }

  if (input.tests.length === 0) return { ok: true, outcome: { results: [] } };

  const submissions: Judge0Submission[] = input.tests.map((test) => ({
    language_id: input.languageId,
    source_code: Buffer.from(input.source, 'utf8').toString('base64'),
    stdin: Buffer.from(test.stdin, 'utf8').toString('base64'),
    expected_output: Buffer.from(test.expectedStdout, 'utf8').toString('base64'),
    cpu_time_limit: input.limits.timeSec,
    /**
     * The WALL clock gets its own, larger limit.
     *
     * A program that sleeps rather than spins consumes no CPU time, so a CPU
     * limit alone would let it hold a Judge0 worker indefinitely. Twice the CPU
     * limit plus a second covers compilation and start-up on a loaded box
     * without letting anything sit there.
     */
    wall_time_limit: Math.min(input.limits.timeSec * 2 + 1, 25),
    memory_limit: input.limits.memoryKb,
    max_file_size: input.limits.outputKb,
    number_of_runs: 1,
    redirect_stderr_to_stdout: false,
  }));

  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (config.authToken) headers['x-auth-token'] = config.authToken;

  let tokens: string[];
  try {
    const response = await fetch(
      `${config.baseUrl}/submissions/batch?base64_encoded=true`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({ submissions }),
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      },
    );

    if (!response.ok) {
      return {
        ok: false,
        error: `the code execution service refused the submission (${response.status})`,
      };
    }

    const created = (await response.json()) as Array<{ token?: string; error?: unknown }>;
    tokens = created.map((entry) => entry.token ?? '');

    if (tokens.some((token) => token === '')) {
      return { ok: false, error: 'the code execution service returned no token for a test' };
    }
  } catch (cause) {
    return {
      ok: false,
      error: `the code execution service could not be reached: ${
        cause instanceof Error ? cause.message : String(cause)
      }`,
    };
  }

  /* --- poll -------------------------------------------------------------- */
  const deadline = Date.now() + config.pollTimeoutMs;
  const fields = 'token,status,stdout,stderr,compile_output,message,time,memory';
  let settled: Judge0Result[] = [];

  while (Date.now() < deadline) {
    try {
      const response = await fetch(
        `${config.baseUrl}/submissions/batch?base64_encoded=true&tokens=${tokens.join(',')}&fields=${fields}`,
        { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) },
      );

      if (!response.ok) {
        return { ok: false, error: `the code execution service failed (${response.status})` };
      }

      const body = (await response.json()) as { submissions?: Judge0Result[] };
      settled = body.submissions ?? [];

      // 1 = In Queue, 2 = Processing. Anything else is a verdict.
      const pending = settled.some((entry) => (entry.status?.id ?? 1) <= 2);
      if (!pending && settled.length === tokens.length) break;
    } catch (cause) {
      return {
        ok: false,
        error: `the code execution service stopped responding: ${
          cause instanceof Error ? cause.message : String(cause)
        }`,
      };
    }

    await new Promise((resolve) => setTimeout(resolve, config.pollIntervalMs));
  }

  if (settled.length !== tokens.length || settled.some((entry) => (entry.status?.id ?? 1) <= 2)) {
    /**
     * A batch that never settled is an execution FAULT, not a set of failures.
     *
     * Reporting it as "every test failed" would hand the candidate a zero for an
     * outage. The callers treat a fault as a reason to refuse to mark — which
     * leaves the attempt ungraded, and Pass 8 established that the absence of a
     * result row is the right way to say "we do not know the score yet".
     */
    return {
      ok: false,
      error: 'the code execution service did not return every result in time',
    };
  }

  const results = input.tests.map((test, index) => {
    const entry = settled[index] ?? {};
    const statusId = entry.status?.id ?? 13;
    const stderrText = decodeBase64(entry.stderr ?? '') + decodeBase64(entry.message ?? '');
    const status = refineStatus(statusId, stderrText);
    const passed = status === 'passed';

    const timeSeconds = Number.parseFloat(entry.time ?? '');

    return {
      testId: test.id,
      hidden: test.hidden,
      passed,
      status,
      ...(Number.isFinite(timeSeconds) ? { timeMs: Math.round(timeSeconds * 1000) } : {}),
      ...(typeof entry.memory === 'number' ? { memoryKb: entry.memory } : {}),
      // Withheld for a hidden test. The SQL function blanks them again.
      stdout: test.hidden ? null : excerpt(entry.stdout),
      stderr: test.hidden ? null : excerpt(entry.stderr) ?? excerpt(entry.message),
      compileOutput: test.hidden ? null : excerpt(entry.compile_output),
    };
  });

  return { ok: true, outcome: { results } };
}
