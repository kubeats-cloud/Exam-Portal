# Pass 3 — verification record

Delivery core: the exam-day hot path. Executed against local Supabase
(Postgres 17.12), Redis 7 and Chromium 160 via Playwright.

## What Pass 3 added

| Piece | Where |
| --- | --- |
| `attempts`, `attempt_items`, `responses`, `response_events` + RLS | `supabase/migrations/0005_delivery_core.sql` |
| Attempt state machine, palette, timing maths (pure) | `lib/engine/attempt/` |
| Redis + BullMQ producer (fail-soft) | `lib/queue/` |
| Pre-create, auto-submit, the sweeper | `worker/processors/`, `worker/index.ts` |
| Paper build, start, save, heartbeat, submit | `lib/services/attempts/` |
| Student runner with an IndexedDB outbox | `app/(student)/exam/[attemptId]/` |

22 tables, RLS enabled on all 22, 77 policies.

## Exit check 1 — Playwright E2E, both mandatory scenarios

`npm run test:e2e` → **6 passed**. The suite starts a production standalone
build *and the worker*, so the two-process architecture is genuinely exercised.

### (a) Offline drop

`tests/e2e/offline-drop.spec.ts`, step by step:

1. Answer online → polled the **server** until the response row existed.
2. `context.setOffline(true)` → the offline banner appears and the chip reads
   `offline — stored on this device`.
3. Answer three more questions and mark one for review, all offline.
4. **Read IndexedDB directly** from the browser: the queued writes are on disk,
   with the right values, attempt id, seq and idempotency key. The server has
   seen none of them and question 1 still holds the *old* answer.
5. **Reload the page** with the save endpoint still unreachable (`page.route`
   aborting `**/responses/*`). The queue survives the reload — it is in
   IndexedDB, not in memory — and the chip reports `Sync failed — retrying`.
6. Unroute. Everything drains; the chip returns to `Saved ✓` and the pending
   count reaches 0.
7. **Nothing lost**: ≥3 answers on the server, and the offline change to
   question 1 won over the earlier online answer (higher `seq`).

> The reload in step 5 narrows the outage to the save endpoint rather than
> killing the whole network, because a `page.reload()` with no network at all
> cannot fetch the document. That is also the more realistic failure — an
> overloaded API, not a severed cable. Disk durability itself is proven directly
> in step 4 by reading IndexedDB.

Also covered: a mid-exam reload restores position, answers, flags and the timer
from the server; and submitting drains the outbox *first*, so an answer given
immediately before pressing Submit is not lost to the race.

### (b) Timeout

`tests/e2e/timeout.spec.ts`, against a 45-second exam with a 5-second grace:

- Two answers stored before the deadline.
- The timer is `red` (45s is inside the 5-minute threshold).
- The clock runs out. **The worker finalises the attempt** — the browser does
  nothing: `status = AUTO_SUBMITTED`, `submit_reason = 'timeout'`,
  `submitted_at` set.
- **No attempt lost**: the response rows after finalisation are byte-identical
  to those before it.
- A late write returns **423 Locked** with "this attempt was already submitted",
  and the row count is unchanged.
- On reload the runner shows the receipt, with a reference and "time ran out".
- `attempt.auto_submit` is in the audit trail with `actor_id = null` — the system
  did it, not a person.
- A candidate cannot restart a finalised attempt.

The worker log from the passing run shows **both** safety mechanisms doing their
jobs, which is exactly the intent:

```
sweeper.done        checked:1 finalised:1 noop:0 failed:0
autosubmit.noop     attemptId:cb8555c9… status:AUTO_SUBMITTED alreadyFinal:true
```

The sweeper got there first; the delayed job then fired and was a harmless
no-op. An exam must not depend on a queue surviving, and it does not.

## Exit check 2 — k6 synchronized start at 2× peak

See [`tests/load/synchronized-start.js`](../tests/load/synchronized-start.js)
and [`scripts/load-prepare.mjs`](../scripts/load-prepare.mjs).

```
npm run load:prepare   # 1,200 candidates, assignments, pre-created attempts, sessions
npm run load:run       # k6 via the grafana/k6 container
```

Thresholds, which fail the run if breached:

| Metric | Threshold | Why |
| --- | --- | --- |
| `start_errors` | `count == 0` | a failed start is a candidate who cannot sit the exam |
| `start_ok` | `rate == 1.0` | same claim, from the other direction |
| `start_duration` | `p(95) < 2000ms`, `p(99) < 5000ms` | the burst must stay usable |
| `heartbeat_duration` | `p(95) < 500ms` | 600 candidates × every 30s is the steady-state load |
| `http_req_failed` | `rate == 0.0` | no transport errors at all |

### Measured

Same arrival rate (40 starts/s) in both runs, so batch size is the only variable:

| Metric | 400 candidates | **1,200 candidates** |
| --- | --- | --- |
| `start` median | 51 ms | **56 ms** |
| `start` p95 | 94 ms | **104 ms** |
| `start` p99 | 116 ms | **128 ms** |
| `heartbeat` p95 | 37 ms | **38 ms** |
| **start errors** | **0** | **0** |
| **HTTP failures** | **0%** | **0%** |

Tripling the batch moved p95 by **10 ms**. That is the O(1) claim, measured
rather than asserted. Pre-create composed 1,200 papers in **15.4 s** (13 ms per
candidate), half an hour ahead of the burst.

Full detail, environment and the two bugs the run exposed:
[`tests/load/RESULTS.md`](../tests/load/RESULTS.md). These numbers come from one
laptop with one app process and no reverse proxy — a measurement of the system's
*shape*, not a capacity statement for production hardware.

### Why start is O(1)

`POST /attempts/:id/start` does, in total: one indexed read of `attempts`, one
indexed read of `schedules`, one `UPDATE … WHERE id = … AND status = 'PRECREATED'`,
and one audit insert. No paper composition, no pool resolution, no joins into
the exam definition — `duration_sec`, `grace_sec` and `time_multiplier` were all
resolved at pre-create and live on the attempt row. Latency is therefore flat in
batch size; what grows is connection pressure, not work per request.

### Path to 3,000+

The shape does not change. For a university-wide sitting you would run several
app instances behind the load balancer and put Postgres behind PgBouncer in
transaction mode; the thing to watch is **connections**, not CPU. Pre-create
scales linearly and runs 30 minutes ahead of the burst, where latency does not
matter.

## Real bugs the load test found

### PostgREST silently truncated the candidate list

Pre-creating 1,200 candidates produced only **1,000** attempts.

PostgREST caps every response at `api.max_rows` (1,000 by default) and does so
**silently** — no error, no truncation flag. `resolveAssignedCandidates()` read
the assignment list in one query, so every candidate past the cap simply had no
attempt on exam morning. Under 1,000 it was invisible; at 1,200 it dropped 200
candidates.

Fixed by paging explicitly with `.range()` over both `assignments` and
`cohort_members`, with the reason recorded in the code. This is precisely what a
2× load test is for: the bug was unreachable at the batch sizes every other test
used. The same trap was then found and fixed in the load-prep script itself.

### One Node process cannot accept 1,200 *simultaneous* connects

A literally-instantaneous 1,200 produced 353–512 `ECONNREFUSED` **at the socket
layer**, before any request was served: Node's default listen backlog is 511 and
`next start` exposes no way to raise it. The same code then served 1,200 starts
with zero errors once arrivals spread over 30 seconds, so this is a property of
running one process with no reverse proxy — the gap the spec's own architecture
diagram already fills with Cloudflare in front. Recorded in RESULTS.md with the
deployment implications rather than papered over.

### `REDIS_URL` was missing from the standalone server

The standalone build does not read `.env.local` at runtime (only `NEXT_PUBLIC_*`
is inlined at build time), so the queue degraded to "no REDIS_URL configured" and
auto-submit was never enqueued. Nothing broke visibly, because the sweeper covers
it — which is exactly why it was easy to miss. `start:standalone` now loads the
env explicitly, matching what the Docker image does with `-e`.

## Exit check 3 — `npm run verify` green

| Step | Result |
| --- | --- |
| `typecheck` | clean (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| `lint` | 0 errors, 0 warnings |
| `lint:sql` | every `DELETE`/`UPDATE` in `supabase/` is qualified |
| `test` | **833 passed** across 26 files (Pass 2 ended at 673) |
| `build` | 47 routes compiled |
| `npm audit --audit-level=high` | 0 vulnerabilities |

## Exit check 4 — migration proven both directions

```
migration up          → 0005 applied ✓
  22 tables · RLS on all 22 · 77 policies
  unique (schedule_id, user_id)        → attempts_one_per_student
  unique response_events.idempotency_key → response_events_idempotency_key_key

db:rollback -- 0005   → COMMIT ✓
  delivery tables remaining: 0 · policies back to 66 · migrations 0001…0004
  Pass 0–2 functions intact

migration up          → re-applied ✓
test:integration      → passed ✓
```

`database.types.ts` regenerated after each step.

## Six real bugs found while building this

Three came out of the code, three out of the test and load runs. All six are the
kind that ship silently.

1. **Every queue enqueue was silently failing.** BullMQ rejects `:` in a custom
   job id (it is the internal key separator), so `precreate:<uuid>` threw. The
   fail-soft design meant nothing broke visibly — pre-create just never ran and
   the lazy path covered it, which is exactly how this would have reached
   production unnoticed. Fixed to `precreate-<uuid>`; the E2E worker log now
   shows jobs processing.

2. **The worker crashed on boot.** It shares `lib/services` with the app, and
   those modules carry `import 'server-only'`, which throws outside an RSC
   bundle. Fixed by running the worker with `--conditions=react-server`, which
   resolves the guard to its no-op — set in `worker:start`, `worker:dev`,
   `Dockerfile.worker` and the E2E spawn. Pass 0's worker never hit this because
   it had no processors.

3. **Every candidate silently lost the round-trip time.** `started_at` is set by
   Postgres's clock, but the deadline was computed in Node and passed in as an
   absolute instant — so `deadline − started_at` came out 2.6 seconds short in
   the integration test, and would be worse on a loaded server, unevenly across
   candidates. Fixed by giving the RPC an **allowance in seconds** (the engine's
   policy: `duration × multiplier`) and letting the database derive both
   timestamps from one `now()`, then clamp to the window. `computeAllowanceSec`
   is unit-tested and cross-checked against `computeDeadline`.

4. **A Redis outage HUNG exam-day requests instead of degrading.** Every
   fail-soft claim in `lib/queue` was a lie: the producer shared the worker's
   `maxRetriesPerRequest: null`, so `queue.add` against an unreachable Redis
   retried forever and the assignment path blocked past 60 seconds. Found when
   Redis stopped mid-session and the integration hooks timed out. Fixed with a
   bounded retry, `enableOfflineQueue: false`, a `retryStrategy` that gives up,
   and a 3-second race around every `add`. **Measured after the fix: 1,229 ms to
   a clean `{ enqueued: false, reason: 'connect ECONNREFUSED' }`.**

5. **No account that had ever done anything could be deleted.**
   `audit_log.actor_id` was `ON DELETE SET NULL`, but `audit_log` is append-only
   — and a foreign key's SET NULL is an UPDATE, which the trigger rejects. So
   `auth.admin.deleteUser()` returned only "Database error deleting user" for any
   user who had so much as logged in. The same conflict existed on
   `question_versions.created_by`. Both FKs dropped in migration 0006: an audit
   record and a question's authorship must survive the account, not be rewritten
   by it. Found while tearing down 1,200 load candidates — a right-to-erasure
   request would have hit exactly this.

6. **The React Compiler lint caught an impure render.** The countdown was a
   `useMemo` reading `performance.now()` and a ref — it worked, but it is
   precisely what the compiler is entitled to re-run or memoise differently. The
   clock is now state driven by an interval, the runner's screen is derived from
   the server's status rather than synchronised through an effect, and the
   candidate's exam list takes a server-computed `windowState` instead of reading
   the device clock.

## How the server stays in charge

| Claim | Mechanism | Asserted by |
| --- | --- | --- |
| A candidate reads only their own attempt | `attempts_select_own` (`user_id = auth.uid()`) | integration |
| A candidate cannot change their own deadline | **no UPDATE grant** on `attempts` at all; transitions only via SECURITY DEFINER RPCs | schema + integration |
| A submitted attempt accepts nothing more | RLS (`app.attempt_is_live`) filters the row out **and** a trigger rejects the write, `service_role` included | integration (both paths) |
| A stale replay never overwrites a newer answer | `seq` must be strictly higher — checked in the engine, in `save_response()`, and by a trigger | integration |
| A retried write is not applied twice | `response_events.idempotency_key` is unique; a replay reports `duplicate` | integration |
| One attempt per candidate per schedule | `unique (schedule_id, user_id)`; pre-create and lazy build both defer to it | integration |
| The paper carries no answer keys | `ComposedPaper` has no field for one; `get_attempt_questions()` never selects the column | integration |
| No peeking before the timer starts | `get_attempt_questions()` refuses a `PRECREATED` attempt | integration |
| The timer cannot be gamed by the device clock | countdown = `deadline_at − server_now` advanced by `performance.now()`; re-anchored each heartbeat | engine unit tests |

## Deviations and judgement calls

1. **A candidate has no UPDATE policy on `attempts`.** You asked for "a student
   selects/updates ONLY their own attempt and responses". Granting a direct
   UPDATE would let a candidate PATCH their own `deadline_at` through PostgREST,
   so instead they have **select only**, and `start_attempt()` /
   `finalize_attempt()` are SECURITY DEFINER with explicit ownership checks. The
   intent is met and enforced more strongly; responses they do write directly,
   with `user_id = auth.uid()` via the attempt.

2. **The start RPC takes an allowance, not a deadline** — see bug 3 above.

3. **`submit_reason` uses `'user'`**, as you specified. Pass 2's engine type said
   `'student'`; it was aligned to `'user'` to match the database CHECK constraint
   and the API.

4. **An auto-submit sweeper was added** beside the delayed job. The spec asks
   only for the delayed job, but a queue that loses a job would otherwise leave
   an attempt live forever. The sweeper reads `due_attempts()` on an interval and
   is bounded per tick.

5. **`get_attempt_questions()` was added.** A candidate cannot read
   `question_versions` (the Pass 1 guarantee), so the runner needs an
   ownership-checked window onto its own paper's content. It selects only the
   safe columns.

6. **`duration_sec`, `grace_sec` and `time_multiplier` are denormalised onto
   `attempts`.** Not in the spec's model, and the reason start is O(1).

7. **The question stem is rendered as plain text.** The spec calls for DOMPurify
   on rich text server-side; that belongs with the rich-text authoring work and
   is flagged rather than half-built. No `dangerouslySetInnerHTML` exists in the
   runner today.

8. **The local Supabase sign-in rate limit was raised** to let the load prep
   create 1,200 sessions. That is `supabase/config.jsonc` — local only, no
   bearing on a deployed project.

9. **`next start` does not serve an `output: 'standalone'` build.** Added
   `npm run start:standalone`, which copies the static assets next to the
   generated server, loads the server-side env, binds `0.0.0.0` and runs it —
   the same artefact the Docker image ships, so the E2E suite tests what
   actually deploys.

10. **The integration suites run one file at a time**
    (`fileParallelism: false`). They all act on the same seeded demo org and
    build substantial fixtures; in parallel they contend and fail as hook
    timeouts rather than honest assertions. The whole suite is a few seconds
    either way.

11. **A missing attempt no longer retries.** `autosubmit` treated "attempt not
    found" as retryable, so a job outliving a database reset retried ten times
    with backoff and buried the real failures. A deleted attempt is permanently
    gone — it is now a terminal no-op.
