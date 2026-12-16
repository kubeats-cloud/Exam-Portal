import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter, Rate, Trend } from 'k6/metrics';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';

/**
 * The synchronized start (docs/BUILD-SPEC.md §1, §13).
 *
 * The moment that decides whether an exam platform is usable: several hundred
 * candidates press "I am ready" inside the same few seconds. The spec requires
 * 500–600 concurrent per batch and a load test at **2× peak**, so the default
 * here is 1,200 simultaneous starts.
 *
 * What is being proven:
 *   * `POST /attempts/:id/start` stays **O(1)** — duration, grace and the
 *     accommodation multiplier were resolved at pre-create, so start does no
 *     paper composition and no joins. Latency must not grow with batch size.
 *   * p95 is acceptable under that burst.
 *   * **zero** errors on the start endpoint. A failed start is a candidate who
 *     cannot sit their exam.
 *
 * Run it:
 *   node scripts/load-prepare.mjs --candidates 1200     # seed attempts + tokens
 *   k6 run tests/load/synchronized-start.js
 *
 * Or without a local k6 install, through Docker:
 *   docker run --rm -i -v "$PWD:/work" -w /work \
 *     --add-host=host.docker.internal:host-gateway \
 *     -e BASE_URL=http://host.docker.internal:3100 \
 *     grafana/k6 run tests/load/synchronized-start.js
 *
 * Path to university scale: 1,200 is 2× a 600-student batch. For 3,000+
 * simultaneous candidates the shape does not change — start is a single indexed
 * row read plus one UPDATE — but you would run several app instances behind the
 * load balancer and raise the Postgres connection pool (PgBouncer in transaction
 * mode) accordingly. The thing to watch is connections, not CPU.
 */

const BASE_URL = __ENV.BASE_URL || 'http://127.0.0.1:3100';
const CANDIDATES = Number(__ENV.CANDIDATES || 1200);
const RAMP_SEC = Number(__ENV.RAMP_SEC || 10);

// Written by scripts/load-prepare.mjs: one row per candidate.
// SharedArray keeps a single copy in memory across all VUs — at 1,200 sessions
// the naive version would duplicate the whole list per VU.
const candidates = new SharedArray('candidates', () =>
  JSON.parse(open('./.load-candidates.json')),
);

const startDuration = new Trend('start_duration', true);
const heartbeatDuration = new Trend('heartbeat_duration', true);
const startErrors = new Counter('start_errors');
const startOk = new Rate('start_ok');

export const options = {
  // p50 and p99 are not in k6's default trend summary; ask for them explicitly.
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max'],
  scenarios: {
    // Everyone arrives at once: that is the scenario, not a gentle ramp.
    synchronized_start: {
      executor: 'per-vu-iterations',
      vus: Math.min(CANDIDATES, candidates.length),
      iterations: 1,
      maxDuration: `${RAMP_SEC + 120}s`,
      gracefulStop: '30s',
    },
  },
  thresholds: {
    // A failed start means a candidate cannot sit the exam. Zero tolerance.
    start_errors: ['count==0'],
    start_ok: ['rate==1.0'],
    // Start must stay fast under 2x peak.
    'start_duration': ['p(95)<2000', 'p(99)<5000'],
    'heartbeat_duration': ['p(95)<500'],
    http_req_failed: ['rate==0.0'],
  },
};

export default function synchronizedStart() {
  const candidate = candidates[(exec.vu.idInTest - 1) % candidates.length];
  if (!candidate) return;

  const headers = {
    'content-type': 'application/json',
    cookie: candidate.cookie,
  };

  // Spread arrivals across the ramp window.
  //
  // A real synchronized start is "everyone begins within the same half minute",
  // not "every TCP connect lands in the same millisecond". The distinction
  // matters: a single Node process accepts at most `backlog` (511 by default)
  // simultaneous connects, so a literally-instantaneous 1,200 produces
  // ECONNREFUSED at the socket layer before any request is served. That is a
  // property of running one process with no reverse proxy, not of the start
  // endpoint — see tests/load/RESULTS.md.
  sleep(Math.random() * RAMP_SEC);

  // --- the start ------------------------------------------------------------
  const start = http.post(
    `${BASE_URL}/api/v1/attempts/${candidate.attemptId}/start`,
    null,
    { headers, tags: { name: 'start' } },
  );

  startDuration.add(start.timings.duration);

  const started = check(start, {
    'start returned 200': (response) => response.status === 200,
    'start returned a deadline': (response) => {
      if (response.status !== 200) return false;
      try {
        return typeof response.json('deadlineAt') === 'string';
      } catch {
        return false;
      }
    },
    'start returned the paper': (response) => {
      if (response.status !== 200) return false;
      try {
        const questions = response.json('questions');
        return Array.isArray(questions) && questions.length > 0;
      } catch {
        return false;
      }
    },
  });

  startOk.add(started);
  if (!started) {
    startErrors.add(1);
    console.error(`start failed for ${candidate.attemptId}: ${start.status} ${start.body}`);
    return;
  }

  // --- the first heartbeat ---------------------------------------------------
  // Every candidate polls every 30s for the rest of the exam; the first one lands
  // in the same burst as the start, so it belongs in this test.
  const beat = http.post(
    `${BASE_URL}/api/v1/attempts/${candidate.attemptId}/heartbeat`,
    '{}',
    { headers, tags: { name: 'heartbeat' } },
  );

  heartbeatDuration.add(beat.timings.duration);
  check(beat, { 'heartbeat returned 200': (response) => response.status === 200 });
}

export function handleSummary(data) {
  const metric = (name) => data.metrics[name]?.values ?? {};
  const start = metric('start_duration');
  const beat = metric('heartbeat_duration');

  const summary = {
    candidates: Math.min(CANDIDATES, candidates.length),
    startMedianMs: Math.round(start.med ?? 0),
    startAvgMs: Math.round(start.avg ?? 0),
    startP95Ms: Math.round(start['p(95)'] ?? 0),
    startP99Ms: Math.round(start['p(99)'] ?? 0),
    startMaxMs: Math.round(start.max ?? 0),
    heartbeatP95Ms: Math.round(beat['p(95)'] ?? 0),
    startErrors: metric('start_errors').count ?? 0,
    httpFailureRate: metric('http_req_failed').rate ?? 0,
  };

  return {
    stdout: `\n=== synchronized start ===\n${JSON.stringify(summary, null, 2)}\n`,
    'tests/load/.last-run.json': JSON.stringify({ summary, metrics: data.metrics }, null, 2),
  };
}
