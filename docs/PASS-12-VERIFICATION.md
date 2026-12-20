# Pass 12 — Coding questions via Judge0 · verification

> Built on Pass 11. The authoritative spec is `docs/BUILD-SPEC.md` §14.
>
> `npm run verify` green: typecheck · lint (+ SQL DML guard) · **2379 tests in 70
> files** · production build.
> `npx playwright test` green: **32 specs**, including the new Pass 12 runner spec.
> Migration `0015` proven **both directions** on a clean replay.
> Live anon-callability probe: **0** functions in `public` executable by `anon`.

---

## 0. The one-sentence summary

A coding question is a question type like any other — one handler file and one
registry line — whose `grade()` takes per-test PASS/FAIL **results** and turns
them into marks; the running of the code happens in an isolated service the
candidate cannot reach, with the exam's time, memory and output caps on every
submission, and the hidden tests and reference solution never leave the server.

---

## 1. What was built

| Layer | Thing |
| --- | --- |
| Engine | `lib/engine/question-types/coding.ts` — payload/key/response validation, `toCodingCandidatePayload` (strips hidden tests and the reference solution), `scoreCoding` (weighted fraction, partial policy), `codeRunPolicy` (30 runs / 600 s / 3 s apart). 41 unit tests. |
| Engine | `CodeTest`, `CodeLimits`, `CodeTestResult`, `CodingPayload`, `CodingKey`, `CodingValue`, 12 stable `CodeLanguageKey`s in `lib/engine/types.ts`. |
| Schema | `0015_coding_questions.sql`: `code_submissions`, `code_test_results`, `app.code_runs_in_window`, `app.last_code_run_at`, `open_code_submission`, `complete_code_submission`, `get_code_run_results`, a re-emitted `save_response` that refuses candidate-supplied verdicts, and a widened `question_versions_type_check`. RLS on both tables. |
| Services | `lib/services/coding/` — the Judge0 client (`judge0.ts`), the language-id map (`languages.ts`), `runVisibleTests()` and `runGradingExecutions()` (`index.ts`). |
| Grading | `gradeAttemptById()` executes every coding item against **all** tests before the engine scores anything, and **refuses to mark** if the service faults. |
| Contracts | `lib/contracts/coding.ts`; the coding branch of `QuestionDefinitionInput`; the coding shape in `ResponseValue`. |
| API | `POST /api/v1/attempts/:attemptId/items/:itemId/run`. |
| Runner | `app/_components/code-answer.tsx` — language selector, starter code, editor, "run the example tests", per-test results. |
| Ops | `docker/docker-compose.yml` judge0 profile (own network, **no published port**), `docker/judge0.conf` ceilings, `docker/docker-compose.judge0-dev.yml` (loopback-only dev exposure). |
| Guards | `tests/unit/judge0-containment.test.ts`, `tests/integration/coding.test.ts` (30), `tests/e2e/coding.spec.ts`. |

---

## 2. The decisions, and why

### 2.1 The engine scores; it does not execute

`grade()` is handed `testResults` and computes marks. It has no idea what Judge0
is: `tests/unit/judge0-containment.test.ts` asserts the handler contains no
`fetch`, no `process.env` and no mention of the service at all.

The consequence is that every weighting rule — the fraction, the per-test
weights, `partialCredit: 'none'` collapsing to all-or-nothing, a **missing**
result counting as a failed test — is unit-tested in milliseconds without a
container, and an exam's marks do not depend on the engine knowing anything about
containers. It is the Pass 8 shape: the handler declares `manual: false` and
returns a number, so a coding item grades automatically like an MCQ even though a
machine somewhere else did the work.

### 2.2 Isolation is a property of the deployment, checked mechanically

Judge0 runs as the **unmodified** `judge0/judge0` image (GPL-3.0; the licence
check belongs to the deploy step) under a compose profile, on its own network
`exam-portal-judge0`, with **no `ports:` key on any judge0 service**. The app and
the worker join that network; nothing else can see it. At deploy it is a separate
host or VPC.

That is easy to state and easy to lose, so it is a test. The guard parses the
compose file by indentation (a YAML library could normalise away the very key
being looked for), finds the four judge0 services, and fails if any publishes a
port — verified live to be looking at something real: it sees `redis` and `app`
publishing ports and no judge0 service doing so. It also asserts no `'use client'`
module imports the coding service, that `NEXT_PUBLIC_JUDGE0` appears nowhere, and
that both service modules begin with `import 'server-only'`.

A candidate who could reach Judge0 directly could run anything on it with none of
our limits, accounting or rate limiting — and could run their own program against
the hidden tests until it passed. The containment **is** the feature.

### 2.3 Every submission carries its own caps, under ceilings it cannot raise

`cpu_time_limit`, `wall_time_limit`, `memory_limit` and `max_file_size` go on each
submission from the exam's own payload. `docker/judge0.conf` then sets maxima
above them (`MAX_CPU_TIME_LIMIT`, `MAX_MEMORY_LIMIT`, `MAX_MAX_FILE_SIZE`) and
`ENABLE_NETWORK=false`, so a bug in our arithmetic cannot ask for an unbounded run
and a submitted program has no network to reach.

The wall clock gets a **larger** limit than the CPU clock (`timeSec × 2 + 1`,
capped at 25 s) on purpose: a program that sleeps rather than spins burns no CPU
time, so a CPU limit alone would let it hold a worker indefinitely.

A timeout is therefore a **failed test**, recorded as `status = 'timeout'`, and
never a request that hangs — asserted in the integration suite (the submission is
`done`, `tests_passed = 0`) and in the runner spec (the row reads "Timed out" and
the page is still alive).

### 2.4 A hidden test's OUTPUT is withheld twice

Print the input back and you have the hidden test. So `executeTests()` sets
`stdout`, `stderr` and `compileOutput` to `null` for any test marked hidden, and
`complete_code_submission()` blanks the same three columns again in SQL — and
`get_code_run_results()` filters `hidden = false` even for staff, because an
invigilator's question is "did this candidate's code run" and the hidden tests'
contents belong to the mark scheme.

Two layers for one rule, because this rule is the pass.

### 2.5 An execution fault refuses to mark, rather than marking zero

If Judge0 is unreachable, or a batch never settles, `executeTests()` returns
`ok: false` — never "every test failed". `runGradingExecutions()` propagates it,
`gradeAttemptById()` answers `503`, the job fails and retries, and the backlog
sweeper keeps the attempt in view.

The attempt stays **ungraded**. Pass 8 established that the absence of a result
row is how this system says "we do not know the score yet"; publishing a zero for
an outage would be a wrong mark that looks exactly like a right one. The
integration suite asserts both halves: the 503, and that no `results` row exists
afterwards.

### 2.6 The rate limit is applied in the transaction that creates the row

The engine owns the numbers (`codeRunPolicy()`); `open_code_submission()` applies
them atomically against `code_runs_in_window` and `last_code_run_at`. A check in
Node cannot stop two simultaneous presses of the button both passing it — the Pass
5 shape, where the engine owns the coalescing window and Postgres applies it.

The window is **sliding**, and the refusal says when a run comes back rather than
"try again later". The runner shows "N of 30 runs used" throughout, so the limit
is something a candidate can see rather than something that ambushes them.

### 2.7 One creator, two authorities

`open_code_submission()` serves both `kind = 'run'` (a candidate's own act:
ownership, `IN_PROGRESS`, the active session, not paused, the section still
writable, then the rate limit) and `kind = 'grade'` (the system's: `app.is_system_caller()`
and nothing else). One function rather than two because the row, the audit entry
and the refusal order are identical — what differs is who may ask, which is an
`if`, not a second implementation.

The refusal **order** is Pass 5's: a finalised attempt answers "already
submitted" before anything about sessions or sections, because all of them may be
true and only one is useful to read.

### 2.8 A candidate never reports their own verdicts

On a coding item the test results **are** the mark. So:

* `ResponseValue` accepts `{ language, source }` and nothing else;
* `save_response()` refuses a `testResults` key outright, beside Pass 8's
  `artifactIds` refusal — asserted through the service **and** straight at the
  RPC, because Zod strips unknown keys and a shape the contract refuses is not
  thereby refused by the database;
* `complete_code_submission()` is `service_role` only — a candidate calling it is
  refused;
* the grading worker attaches results from `code_test_results`, never from
  anything a request carried.

Same rule as Pass 5's suspension: a verdict the server computes is never writable
with the credentials of the person it is about.

### 2.9 A coding question is not importable from a spreadsheet

Its tests are multi-line stdin and expected stdout, often with trailing newlines
that decide whether a correct program passes — exactly what a cell mangles. So
`mapRow()` refuses `coding` **by name**, where the type column is read, and says
to author it in the question bank console instead. (See §3.1: the first version of
this refusal could never run.)

### 2.10 A textarea, not a code editor library

CodeMirror and Monaco are both excellent and both wrong here. §10 asks for a
runner with minimal dependencies that keeps working when the network does not,
and a highlighting editor is 300 kB–2 MB of JavaScript that must load before a
candidate types their first character — on exam morning, on six hundred machines,
through one lab switch.

The textarea gets the parts that matter for writing code in a box: a monospace
font, a Tab key that indents instead of leaving the field, and no spell-check or
autocorrect mangling identifiers. It is deliberately **not** copy-blocked (Pass 5
blocks the stem): a candidate moves code around inside their own answer
constantly, and blocking that would make writing a program materially harder while
stopping nobody.

### 2.11 At least one hidden test is required

`validateCodingKey()` refuses an empty `hiddenTests`. An item graded only on its
visible tests can be passed by a program that prints their expected output and
nothing else — the one failure mode a coding question exists to avoid. Negative
marking is refused for the same kind of reason: a submission that passes no tests
already scores zero, and there is no wrong-answer event for a penalty to attach
to.

---

## 3. Defects found and closed in this pass

### 3.1 The spreadsheet refusal was unreachable

The refusal for `type = coding` was placed after the Zod layer in `mapRow()` —
where it could never execute. `resolveType('coding')` returns `null` (coding is
not in `TYPE_ALIASES`), so the row returned early with "unknown type … use
mcq_single, …", and even had it resolved, Zod would have failed first on the
missing payload. A control that enforces nothing is the Pass 6 inert-security-option
mistake in a new costume.

Fixed by moving it to where the type column is read, as a `REFUSED_TYPES` table
that is deliberately *not* part of `TYPE_ALIASES`: these do not resolve to a
question, they resolve to an instruction. An author who writes `coding` now reads
where to go instead, rather than "unknown type" about a type the system plainly
has. The integration suite asserts the specific message **and** that the generic
one is absent.

### 3.2 `z.record(enum, …)` is exhaustive in Zod 4

`CodingPayloadInput.starterCode` was `z.record(CodeLanguage, z.string())`, which
in Zod 4 demands a value for **every** member of the enum. A question offering
Python and JavaScript with starter code for both was refused — for having none for
Kotlin, and the message named Kotlin, which tells an author nothing about what
they did wrong. The engine's type (`Partial<Record<CodeLanguageKey, string>>`) had
said the right thing all along; the contract disagreed with it.

Fixed with `z.partialRecord`. Found by the typecheck, not by a test — the
integration fixture would not compile against the schema.

### 3.3 Starter code was invisible unless you changed language

`CodeAnswer` injected starter code only in `changeLanguage`, so the scaffolding an
examiner wrote was never shown to anyone who used the default language — which is
almost everyone. A candidate would have had to switch to another language and back
to discover it.

Fixed by rendering the starter code for the effective language when no response
exists yet. It is **displayed, not saved**: writing an answer nobody typed would
make an untouched question read as attempted, and Pass 7's "a cleared answer is a
saved act" is about an act the candidate performed — rendering a default is not
one. The moment they type, the stored value takes over, including an empty one, so
a candidate who deliberately clears the box keeps it cleared. Caught by the E2E
spec, which is the only place it could have been.

### 3.4 A leak assertion that failed on our own source code

The first version of the E2E leak check searched every response the browser
received for `hiddenTests` and `referenceSolution` — and failed, on
`validateCodingKey` in the client bundle. The question-type registry is shared
between server and runner (that sharing is what lets the runner render a new type
at all), so the validator names the keys it validates. That is code, and it
carries no keys.

Rewritten to assert about **data**: hidden-test ids, inputs and expected outputs,
and a marked reference solution. Two further corrections fell out of it — `600`
as a hidden expected output matched a `font-weight: 600` in the stylesheet, so the
fixture's hidden tests now use numbers that could only come from the answer key;
and the reference solution had been byte-identical to the correct program a
candidate types, so a leak search would have been satisfied by the candidate's own
echoed answer. It now carries a marker. A positive control was added so the search
cannot pass by having looked at nothing.

### 3.5 A re-mark cannot reach a submitted paper's answers

The integration suite initially proved fractional scoring by rewriting a submitted
attempt's stored answer and re-grading. Pass 3's finalise guard refused — for
`service_role` too, which is the point. The test's premise was wrong, not the
system: a re-mark must not be able to change *what is being marked*.

The refusal is now an assertion of its own, and the fractional case sits a second
paper.

---

## 4. Exit checks

| Check | Result |
| --- | --- |
| Author a coding question (languages, visible + hidden tests, limits) | ✅ `authorQuestion` with the coding branch; payload stored with both examples and the limits; the hidden tests land in `answer_key_jsonb`. |
| A student writes code, runs the visible tests, sees per-test results, submits | ✅ `tests/e2e/coding.spec.ts` — starter code, language selector, both examples pass with a status per row, submit, receipt. |
| The worker grades against all tests via an isolated Judge0, the engine scores | ✅ `grade` submission with `tests_total = 4` (2 visible + 2 hidden); grade 10/10 for a correct program, **7.5/10** for one that passes three of four. |
| Hidden tests and the reference solution proven never to reach the client | ✅ Four ways: the `get_attempt_questions()` payload (serialised and searched), the page HTML, every response the browser received during a whole exam, and the column itself — `select('answer_key_jsonb')` and `select('*')` both refused, for the examiner who wrote it too. |
| Resource limits enforced; an infinite loop is a timeout/fail, not a hang | ✅ Every submission carries `cpu_time_limit = 2`, `memory_limit = 131072`, `max_file_size = 256`, `wall_time_limit > cpu_time_limit`; the loop returns `timeout`, `passed = false`, submission `done`. Compile errors and output-limit kills are distinguished and named. |
| Run-tests is rate-limited | ✅ `too_soon` within the minimum interval (seen in the UI as "Give the last run a moment to finish — try again in 3 seconds", with the stale results cleared) and `rate_limited` once the window's allowance is spent, with a wait computed from the sliding window. |
| Judge0 runs as a separate isolated service | ✅ Own network, own profile, **no published port** — asserted by `tests/unit/judge0-containment.test.ts`; dev exposure is a separate file bound to `127.0.0.1`. |
| `npm run verify` green | ✅ 2379 tests / 70 files. |
| Migration proven both directions | ✅ §5. |
| Anon-callability guard green | ✅ 0 anon-executable functions in `public`; each new function also called as `anon` and refused. |

### The security patterns, carried forward

* **Judge0 is server-side only.** `server-only` on both modules, no client import,
  no `NEXT_PUBLIC_` variable, no published port — all four checked mechanically.
* **`app.is_system_caller()`, never `current_user`.** Both new privileged paths
  (`kind = 'grade'`, `complete_code_submission`) use it.
* **Both revokes on every new function.** `revoke all … from public, anon` then a
  narrow grant; the live probe reports 0, and `save_response` still has exactly
  **one** overload (the Pass 8 trap: adding a parameter makes a new function).
* **Zod on every input.** `RunCodeInput`, `CodingPayloadInput`, `CodingKeyInput`,
  the `ResponseValue` branch.
* **Scoring in `lib/engine`.** The route handler stages, the service executes,
  Postgres enforces, the engine decides.
* **Service-role only where RLS must be bypassed deliberately**, with a stated
  reason: recording an execution verdict.
* **No unqualified DML** — `npm run lint:sql` green.
* **Append-only `audit_log` on run and grade**, written on the way **in**, so a
  submission that never completes is exactly the one with a record. The entry
  carries the source's sha256 and the limits, never the source.

---

## 5. Migration 0015, both directions

Proven on a clean replay (`npx supabase db reset`, migrations `0001`–`0015`), then:

```
rollback/0015_coding_questions.down.sql
  code_submissions      → gone
  code_test_results     → gone
  public functions      → 0 of 3 remain
  app predicates        → 0 of 2 remain
  save_response         → 1 definition (the 0013 body restored)
  type check allows 'coding' → false
  anon-callable in public    → 0
```

then forward again: both tables back, three functions back, one `save_response`,
the type check allowing `coding`, still 0 anon-callable.

The down migration also **refuses** while a published exam version contains a
coding question (`55006`) — which it did, on the working database, after the test
runs had published six such papers. That is the guard working: rolling back would
leave those papers asking for code with no way to mark them. It is why the proof
was done on a clean replay rather than by forcing it, and the message names what
to do (retire those exams first).

---

## 6. Reach, in one line per actor

| Actor | Can | Cannot |
| --- | --- | --- |
| Candidate | Read their own `kind = 'run'` submissions and the **non-hidden** results of them; run the examples within the rate limit while the attempt is live, unpaused, in-session and in a writable section | See any hidden test or its output; see a `grade` submission at all; write a verdict; run after submit (`423`); reach Judge0 |
| Another candidate | Nothing of the above | Read either table for an attempt that is not theirs |
| Invigilator / examiner | Watch a sitting's submissions and their **non-hidden** results | See hidden rows, even directly; `get_code_run_results()` filters them |
| Grader | Nothing here — a coding item is auto-marked | — |
| `anon` | Nothing | Execute any of the three new functions |
| System (`service_role`) | Open a `grade` submission, record verdicts | — |

---

## 7. Deployment-step verifications (manual, noted honestly)

Two things in this pass cannot be asserted by the automated suites in this
environment, and are recorded here rather than implied.

**1. The real `judge0/judge0` container was not run here.** Pulling
`judge0/judge0:1.13.1` exhausted the system drive mid-extraction (4.1 GB free
against an image that needs more), which took down the Docker engine and with it
the local Supabase stack; recovering it took a Docker Desktop restart and a
`wsl --shutdown`, and the orphaned `judge0-db`/`judge0-redis` containers and their
volume have since been removed. The drive has ~4.9 GB free, so the pull cannot be
retried here without risking the same outage.

What that means precisely:

* **Exercised against a real socket, with the real client:** the batch submit and
  poll protocol, base64 encoding, status-id mapping, the limits on every
  submission, hidden-output withholding, the timeout path, the compile-error and
  output-limit paths, the "did not settle" fault path, the rate limit, the audit,
  the RLS, and the engine's scoring of what came back. `executeTests()` runs
  unmodified and does not know what is on the other end.
* **Not exercised:** isolate's actual sandboxing, and the real image's language
  ids. The first is Judge0's own guarantee, which is why Judge0 is used unmodified
  rather than reimplemented; the second is why `judge0LanguageId()` returns `null`
  rather than guessing, and why every id is env-overridable
  (`JUDGE0_LANGUAGE_<KEY>`) and documented as checkable with
  `curl -s $JUDGE0_URL/languages`.

**On a machine with disk to spare:**

```bash
docker compose --profile judge0 up -d          # from docker/
docker compose --profile judge0 ps             # judge0 shows NO published port
docker compose exec app curl -s http://judge0:2358/languages | head
curl -s http://127.0.0.1:2358/languages        # must FAIL: nothing is published
```

Then sit the Pass 12 fixture exam and confirm a real infinite loop returns status
5 rather than holding the request, and that the ids in `languages.ts` match the
image's.

**2. Firewalling at deploy.** The compose network is the dev equivalent of a
separate host or VPC. At deploy, Judge0 must be reachable from the API and worker
hosts only — a security-group rule, not an application control — and the GPL-3.0
licence check belongs to the same step.

This is the same framing Pass 11 used for the real SEB client and the real
identity provider.

---

## 8. Still out of scope

Per BUILD-SPEC §14, the remaining phases extend the same engine as plugins:
QTI import/export, third-party proctoring providers, and syntax highlighting in
the editor (a Pass 14 question, behind the same "does it load on exam morning"
test).
