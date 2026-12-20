import { createServer, type Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';

/**
 * A protocol-faithful stand-in for Judge0, for the test suites only.
 *
 * ## Why this exists alongside the real container
 *
 * `docker/docker-compose.yml` runs the real, unmodified `judge0/judge0` image on
 * its own network — that is the deliverable, and the production-shaped stack. But
 * a test suite that can only run when a multi-gigabyte image has been pulled is a
 * test suite that does not run, and the thing most worth testing is OUR half: do
 * we attach the limits, do we withhold a hidden test's output, does a timeout
 * become a failed test rather than a hang, is the rate limit applied, does the
 * engine score what came back.
 *
 * So this speaks the same HTTP contract the client uses, over a real socket:
 *
 *   POST /submissions/batch?base64_encoded=true   -> [{ token }, …]
 *   GET  /submissions/batch?...&tokens=a,b&fields=…-> { submissions: [ … ] }
 *
 * with Judge0's own status ids, its base64 encoding, its `time` as a string of
 * seconds and its `memory` in kilobytes. The client code under test is the real
 * one, unchanged and unaware.
 *
 * ## What it actually does
 *
 * Runs the submitted program NOWHERE. It interprets a tiny set of marker programs
 * the fixtures use — `SUM`, `ECHO`, `LOOP`, `CRASH`, `NOCOMPILE`, `FLOOD` — so a
 * test can ask for a specific verdict and get it. That is a deliberate boundary:
 * this file is not a sandbox and must never be mistaken for one. The real
 * sandbox is isolate inside the real Judge0, on the network with no published
 * port.
 *
 * It DOES honour `cpu_time_limit`: a `LOOP` program whose limit is 2 seconds
 * comes back as status 5 (Time Limit Exceeded) with `time` just over the limit,
 * which is how the "an infinite loop is a failed test, never a hang" claim is
 * exercised without waiting for one.
 */

export interface MockJudge0 {
  baseUrl: string;
  /** Every submission this server was sent, for asserting the limits travelled. */
  received(): Array<{
    language_id: number;
    source: string;
    stdin: string;
    expected_output: string;
    cpu_time_limit: number;
    wall_time_limit: number;
    memory_limit: number;
    max_file_size: number;
  }>;
  /** Make the next batch fail, to exercise the "refuse to mark" path. */
  failNext(mode: 'reject' | 'never_settle' | null): void;
  reset(): void;
  close(): Promise<void>;
}

interface Pending {
  statusId: number;
  stdout: string;
  stderr: string;
  compileOutput: string;
  timeSec: number;
  memoryKb: number;
  settled: boolean;
}

const decode = (value: string | null | undefined): string =>
  typeof value === 'string' ? Buffer.from(value, 'base64').toString('utf8') : '';

const encode = (value: string): string | null =>
  value.length === 0 ? null : Buffer.from(value, 'utf8').toString('base64');

/**
 * The marker programs the fixtures use.
 *
 * A real Judge0 would compile and run; this maps a program to the verdict a
 * correct implementation of it would produce, so the test is about the plumbing
 * and the scoring rather than about Python.
 */
function evaluate(
  source: string,
  stdin: string,
  expected: string,
  cpuTimeLimit: number,
): Pending {
  const program = source.trim();

  if (program.includes('NOCOMPILE')) {
    return {
      statusId: 6,
      stdout: '',
      stderr: '',
      compileOutput: "SyntaxError: invalid syntax\n  File \"main\", line 1\n",
      timeSec: 0,
      memoryKb: 0,
      settled: true,
    };
  }

  if (program.includes('CRASH')) {
    return {
      statusId: 11, // NZEC
      stdout: '',
      stderr: 'Traceback (most recent call last):\nZeroDivisionError: division by zero\n',
      compileOutput: '',
      timeSec: 0.02,
      memoryKb: 3_200,
      settled: true,
    };
  }

  if (program.includes('FLOOD')) {
    return {
      statusId: 8, // SIGXFSZ — the client refines this to `output_limit`
      stdout: '',
      stderr: 'SIGXFSZ: file size limit exceeded\n',
      compileOutput: '',
      timeSec: 0.4,
      memoryKb: 4_096,
      settled: true,
    };
  }

  if (program.includes('LOOP')) {
    /**
     * The limit is OBSERVED rather than waited out.
     *
     * A real sandbox kills the process at `cpu_time_limit`; reporting exactly
     * that, with a `time` just past it, is what makes "an infinite loop is a
     * timeout, not a hang" assertable in a test that finishes in milliseconds.
     */
    return {
      statusId: 5,
      stdout: '',
      stderr: '',
      compileOutput: '',
      timeSec: Number((cpuTimeLimit + 0.01).toFixed(3)),
      memoryKb: 8_192,
      settled: true,
    };
  }

  /** `SUM` reads two integers and prints their sum. `ECHO` prints its input. */
  let produced = '';
  if (program.includes('PARTIAL')) {
    /**
     * Right for two numbers, wrong for three.
     *
     * The plausible wrong answer a real candidate writes: it passes every
     * example and falls over on a case the examples did not show — which is what
     * the hidden tests are for, and what a FRACTIONAL score has to be able to
     * express.
     */
    const parts = stdin.trim().split(/\s+/).map(Number);
    produced = parts.every((part) => Number.isFinite(part))
      ? `${parts.slice(0, 2).reduce((total, part) => total + part, 0)}\n`
      : '';
  } else if (program.includes('SUM')) {
    const parts = stdin.trim().split(/\s+/).map(Number);
    produced = parts.every((part) => Number.isFinite(part))
      ? `${parts.reduce((total, part) => total + part, 0)}\n`
      : '';
  } else if (program.includes('ECHO')) {
    produced = stdin;
  } else {
    // An unrecognised program prints nothing, which fails any test expecting
    // output — the same thing an empty program would do.
    produced = '';
  }

  /**
   * Judge0 compares its own trimmed output against `expected_output`.
   *
   * Trailing-whitespace tolerance matters: a candidate whose program prints
   * `3\n` against an expected `3` is right, and a comparison that said otherwise
   * would fail correct submissions for a reason nobody could see.
   */
  const matches = produced.replace(/\s+$/, '') === expected.replace(/\s+$/, '');

  return {
    statusId: matches ? 3 : 4,
    stdout: produced,
    stderr: '',
    compileOutput: '',
    timeSec: 0.012,
    memoryKb: 3_400,
    settled: true,
  };
}

export async function startMockJudge0(options?: {
  /**
   * A FIXED port, for the end-to-end run.
   *
   * The integration suite takes an ephemeral one — it sets `JUDGE0_URL` in its
   * own process after the server is listening. The end-to-end run cannot: the
   * application is a separate process whose environment is written before
   * anything starts, so the address has to be known in advance.
   */
  port?: number;
}): Promise<MockJudge0> {
  const pending = new Map<string, Pending>();
  const seen: ReturnType<MockJudge0['received']> = [];
  let failMode: 'reject' | 'never_settle' | null = null;

  const server: Server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');

    const json = (status: number, body: unknown) => {
      const payload = JSON.stringify(body);
      response.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
      });
      response.end(payload);
    };

    if (request.method === 'POST' && url.pathname === '/submissions/batch') {
      let raw = '';
      request.on('data', (chunk) => {
        raw += String(chunk);
      });
      request.on('end', () => {
        if (failMode === 'reject') {
          return json(503, { error: 'the execution service is unavailable' });
        }

        let body: { submissions?: Array<Record<string, unknown>> };
        try {
          body = JSON.parse(raw) as typeof body;
        } catch {
          return json(400, { error: 'bad request' });
        }

        const tokens = (body.submissions ?? []).map((submission) => {
          const source = decode(submission.source_code as string);
          const stdin = decode(submission.stdin as string);
          const expected = decode(submission.expected_output as string);
          const cpu = Number(submission.cpu_time_limit ?? 5);

          seen.push({
            language_id: Number(submission.language_id),
            source,
            stdin,
            expected_output: expected,
            cpu_time_limit: cpu,
            wall_time_limit: Number(submission.wall_time_limit ?? 0),
            memory_limit: Number(submission.memory_limit ?? 0),
            max_file_size: Number(submission.max_file_size ?? 0),
          });

          const token = randomUUID();
          const outcome = evaluate(source, stdin, expected, cpu);
          pending.set(token, {
            ...outcome,
            settled: failMode === 'never_settle' ? false : true,
          });
          return { token };
        });

        return json(201, tokens);
      });
      return;
    }

    if (request.method === 'GET' && url.pathname === '/submissions/batch') {
      const tokens = (url.searchParams.get('tokens') ?? '').split(',').filter(Boolean);

      const submissions = tokens.map((token) => {
        const entry = pending.get(token);
        if (!entry) return { token, status: { id: 13, description: 'Internal Error' } };

        if (!entry.settled) {
          // Still "Processing" — the client polls until its deadline and then
          // reports a fault rather than guessing.
          return { token, status: { id: 2, description: 'Processing' } };
        }

        return {
          token,
          status: { id: entry.statusId, description: `status-${entry.statusId}` },
          stdout: encode(entry.stdout),
          stderr: encode(entry.stderr),
          compile_output: encode(entry.compileOutput),
          message: null,
          time: String(entry.timeSec),
          memory: entry.memoryKb,
        };
      });

      return json(200, { submissions });
    }

    return json(404, { error: 'not found' });
  });

  await new Promise<void>((resolve) =>
    server.listen(options?.port ?? 0, '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    received: () => seen,
    failNext: (mode) => {
      failMode = mode;
    },
    reset: () => {
      pending.clear();
      seen.length = 0;
      failMode = null;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** The marker programs, named so a fixture reads as what it means. */
export const PROGRAMS = {
  /** Correct: reads integers from stdin and prints their sum. */
  sum: '# SUM\nprint(sum(map(int, input().split())))\n',
  /** Prints its input back — right for an echo test, wrong for a sum. */
  echo: '# ECHO\nprint(input())\n',
  /** Sums only the first two numbers: passes the examples, fails a hidden case. */
  partial: '# PARTIAL\nvalues = input().split()\nprint(int(values[0]) + int(values[1]))\n',
  /** Never terminates. The sandbox kills it at the CPU limit. */
  loop: '# LOOP\nwhile True:\n    pass\n',
  /** Raises. */
  crash: '# CRASH\nprint(1 / 0)\n',
  /** Does not compile. */
  noCompile: '# NOCOMPILE\ndef (\n',
  /** Prints without stopping, past the output cap. */
  flood: '# FLOOD\nwhile True:\n    print("x" * 1024)\n',
} as const;
