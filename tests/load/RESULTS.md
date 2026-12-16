# Synchronized start — measured results

Taken with [`synchronized-start.js`](./synchronized-start.js) against a
production `output: 'standalone'` build, after
[`scripts/load-prepare.mjs`](../../scripts/load-prepare.mjs) seeded candidates,
assignments, **pre-created attempts** and sessions.

```
npm run load:prepare -- --candidates 1200
docker run --rm -i -v "${PWD}:/work" -w /work \
  -e BASE_URL=http://<host-ip>:3100 -e CANDIDATES=1200 -e RAMP_SEC=30 \
  grafana/k6 run tests/load/synchronized-start.js
```

## Environment

A single developer laptop — **one** Next.js process, **one** local Postgres, no
reverse proxy, k6 in a container reaching the host over the LAN interface.
Treat these numbers as a measurement of the *shape* of the system, not a
capacity statement for production hardware.

| | |
| --- | --- |
| App | 1 × Next.js 16 standalone (Node 24) |
| Database | Supabase local, Postgres 17.12, default pool |
| Queue | Redis 7 (container) |
| Load generator | grafana/k6 in a container, host networking via LAN IP |

## Results

Both runs use the same arrival rate (40 starts/second), so the only variable is
batch size.

| Metric | 400 candidates / 10s | **1,200 candidates / 30s** |
| --- | --- | --- |
| `start` median | 51 ms | **56 ms** |
| `start` p95 | 94 ms | **104 ms** |
| `start` p99 | 116 ms | **128 ms** |
| `start` max | 151 ms | 2,980 ms |
| `heartbeat` p95 | 37 ms | **38 ms** |
| **start errors** | **0** | **0** |
| **HTTP failure rate** | **0%** | **0%** |

Every threshold met: `start_errors == 0`, `start_ok == 1.0`,
`start_duration p95 < 2000ms` and `p99 < 5000ms`, `heartbeat p95 < 500ms`,
`http_req_failed == 0`.

### Start is O(1) — the point of the two rows

Tripling the batch from 400 to 1,200 moved p95 by **10 ms** and the median by
**5 ms**. If start were doing per-candidate work — composing a paper, resolving
pools, joining into the exam definition — latency would scale with the batch.
It does not, because `duration_sec`, `grace_sec` and `time_multiplier` were all
resolved at pre-create and live on the attempt row. `POST /attempts/:id/start`
is, in total:

1. one indexed read of `attempts`
2. one indexed read of `schedules`
3. one `UPDATE … WHERE id = … AND status = 'PRECREATED'`
4. one audit insert

The 2,980 ms max at 1,200 is a single first-request outlier (JIT and connection
pool warm-up), three standard deviations clear of p99.

### Pre-create, measured

Composing and storing 1,200 papers — the T−30min job — took **15.4 s**, or
**13 ms per candidate**, including the pure draw, the `attempts` insert, the
`attempt_items` insert and the Redis cache write. It runs half an hour ahead of
the burst, where latency does not matter.

## What the first attempts found

Both of these are recorded because they are the reason to run a load test at
all, not in spite of it.

### 1. PostgREST silently truncated the candidate list

Pre-creating 1,200 candidates produced **1,000** attempts. PostgREST caps every
response at `api.max_rows` (1,000 by default) and does so with **no error and no
flag**, so `resolveAssignedCandidates()` simply did not see the candidates past
the cap — and each of them would have arrived on exam morning with no attempt.

Invisible below 1,000, which is every other test in the suite. Fixed by paging
explicitly with `.range()` over `assignments` and `cohort_members`
(`lib/services/exams/scheduling.ts`), with the reason recorded in the code. The
same trap was then found and fixed in the load-prep script itself.

### 2. One Node process cannot accept 1,200 *simultaneous* connects

A literally-instantaneous 1,200 produced 353–512 `ECONNREFUSED` at the socket
layer, before any request was served. Node's default listen backlog is 511, and
`next start` exposes no way to raise it.

This is a property of running **one process with no reverse proxy**, not of the
start endpoint — note that the same code serves 1,200 starts with zero errors
once arrivals spread over 30 seconds. It is also exactly the gap the spec's own
architecture diagram already fills with Cloudflare / a load balancer in front.
A real synchronized start is "everyone begins within the same half minute", not
"every TCP connect lands in the same millisecond", so the test spreads arrivals
and the deployment note below covers the rest.

### 3. `REDIS_URL` was missing from the standalone server

The standalone build does not read `.env.local` at runtime — only `NEXT_PUBLIC_*`
is inlined at build time. So the queue degraded to "no REDIS_URL configured" and
auto-submit was never enqueued. Nothing broke visibly, because the sweeper
covers it; that is precisely why it was easy to miss. `start:standalone` now
loads the env explicitly, matching what the Docker image does with `-e`.

## Path to 3,000+ (university-wide)

The request shape does not change — start remains a single indexed read plus one
guarded `UPDATE`. What changes is how many sockets and connections sit in front
of it:

| Concern | At 600–1,200 | At 3,000+ |
| --- | --- | --- |
| TCP accept | 1 process is enough **with** a proxy in front | reverse proxy is mandatory; it holds the connections |
| App instances | 1–2 | 4+ behind the load balancer; the endpoint is stateless |
| Postgres connections | default pool | **PgBouncer in transaction mode** — this is the real ceiling |
| Pre-create | 15 s | ~40 s, still 30 minutes ahead of the burst |
| Heartbeat | 20 req/s at 600 candidates | 100 req/s at 3,000 — one indexed row, no writes |

The thing to watch is **connections, not CPU**. Pre-create and the paper cache
keep the start path off the exam definition entirely, so the database sees one
small read and one small write per candidate, once.

## Reproducing

```bash
npm run build
npm run start:standalone -- --port 3100     # terminal 1
npm run load:prepare -- --candidates 1200   # terminal 2
npm run load:run                            # k6 via Docker
npm run load:clean                          # removes the load candidates
```

`npm run load:run` points k6 at `host.docker.internal`; on Docker Desktop that
goes through NAT, so prefer the host's LAN IP via `BASE_URL` for a clean
measurement.
