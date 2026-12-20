# Pass 10 — Navigation & timing modes · verification

Built to `docs/BUILD-SPEC.md` §14, on top of Pass 9.

> **Pass 10 — Navigation modes:** per-section timing, linear and sectional-lock
> `ExamMode` strategies.
>
> …and §1's locked decision that the whole system turns on: *"Exams are config +
> strategy, never hard-coded screens. New exam types later = new `ExamMode` /
> `QuestionType` plugins, no engine rewrite."*

---

## 0. The one-sentence summary

Three navigation strategies and two timing strategies, decided by pure functions
in `lib/engine` from state the **server** holds — so a linear paper refuses a
revision the candidate has moved past, a sectional paper locks a section the
candidate leaves, and a per-section clock expiring locks that section in Postgres
whether or not any browser is still running.

---

## 1. What was built

| Layer | What |
| --- | --- |
| `lib/engine/exam-mode/` | `resolveExamMode()`, `describeExamMode()`, `validateExamModeShape()`; the section clock (`sectionAllowanceSec`, `computeSectionDeadline`, `sectionStatus`, `sectionLockAtMs`, `sectionsDueToLock`, `nextOpenSection`, `canEnterSection`); the navigation strategies (`canNavigateTo`, `linearClosedPositions`, `acceptLinearWrite`, `acceptItemWrite`, `reachablePositions`) — pure, 72 unit tests |
| `lib/engine/attempt/answered.ts` | `isAnsweredValue()` — one definition of "answered" for all nine question types, lifted out of the runner where it covered three |
| `supabase/migrations/0013_navigation_timing.sql` | `attempt_sections` + RLS; 9 `app.*` helpers; 5 new RPCs; the closed-section write trigger; `save_response()`, `start_attempt()`, `resume_attempt()`, `extend_attempt()` and `reopen_attempt()` re-emitted; a backfill for sittings already in flight |
| `supabase/migrations/rollback/0013_…down.sql` | Reverses all of it and restores the five prior bodies verbatim, refusing while a sectional or section-timed attempt is in progress |
| `lib/contracts/sections.ts`, `exams.ts` | `EnterSectionInput`/`FinishSectionInput`; `TimingModeInput`/`NavigationModeInput`, which accept the spec's `global`/`per_section` spellings and store Pass 2's |
| `lib/services/attempts/sections.ts` | `loadSectionState()`, `enterSection()`, `finishSection()`, `lockDueSections()`, `armSectionLocks()` |
| `app/api/v1/attempts/[id]/sections`, `…/sections/[sectionId]/{enter,finish}` | The section state, opening a section, finishing one |
| `lib/queue` + `worker/processors/section-lock.ts` | `attempt.section.lock` — the delayed per-section job and the sweeper behind it |
| `app/(student)/exam/[attemptId]/section-nav.tsx` | Section tabs, the per-section timer, the leave-section confirmation, the locked-section notice, the ready-screen rules |
| `tests/` | 98 engine unit tests (72 for the strategies, 26 for `isAnsweredValue`), 34 integration tests, 3 E2E specs |

Totals after this pass: **2089 unit + integration tests green, 24 E2E specs
green, `npm run verify` green.**

---

## 2. The decisions, and why

### 2.1 Two questions, not one: may the cursor move, and may this answer be written

`canNavigateTo()` and `acceptItemWrite()` look like the same question and are
not, because they are answered from different evidence.

"Has this candidate visited question 7" is a client assertion the save path
records and nothing can verify. "Has this candidate **answered** question 7" is a
row. So the UI rule may use `visited` — it is deciding what to disable — and the
server rule uses only what is written down.

The consequence is that the server is deliberately slightly **more permissive**
than the interface: a candidate who answers question 1, walks forward to question
9 without answering anything, and then edits question 1 is refused by the runner
and accepted by the server. That is the right way round. The guarantee a linear
paper actually makes is *"you cannot revise an answer once you have answered later
material"*, and that is what `acceptLinearWrite()` enforces; a stricter server
rule would have to trust a flag the candidate controls.

### 2.2 The server starts the first section's clock, not the browser

`start_attempt()` opens the first section from the same `now()` the attempt
started at. This is load-bearing rather than tidy: if a section clock only began
when the browser said so, a candidate could sit on section 1 for the whole paper
and the "20 minutes per section" the exam advertises would mean nothing.

It is also why `app.section_allowance_sec()` exists at all — see §2.6.

### 2.3 Time closes a section; the lock row records that we noticed

`sectionStatus()` returns `expired` and `locked` as different facts and the same
refusal. A section whose clock has run out is closed whether or not a lock has
been written: the delayed job may not have fired, Redis may be down, or the
candidate may have been offline for the whole of it.

So every write gate compares `now()` against the deadline —
`app.attempt_section_writable()`, the trigger, and `save_response()` — and the
job, the sweeper and `get_attempt_sections()` are what record the lock. The
integration suite asserts exactly this: clear the lock row as the service role,
and the write is **still** refused.

`save_response()` therefore does **not** try to record the lock on its way to
refusing. It cannot: raising aborts the transaction, so a lock written there
would roll back with the refusal, leaving an audit row that never existed. (The
first draft did exactly that, and the integration test that asserted the lock
afterwards is what found it.) Reading the state is what records it — which every
heartbeat does — so the record catches up the moment anybody looks.

### 2.4 A section expiring is not the exam ending

The per-section timer is a *section* strategy, not a second auto-submit. When a
clock runs out that section locks, the attempt stays `IN_PROGRESS`, and the
candidate moves on. The attempt's own deadline is the sum of its section clocks
(`loadScheduleContext()` already computed that), so the paper still ends when it
should, and the global auto-submit path is untouched.

This also bounds the one thing that looks like an exploit: a candidate who idles
through section 1 and opens section 2 late gets
`min(now + section 2, attempt deadline)` — their full section time where it is
available, and never past the end of the paper.

### 2.5 "Don't add a status" holds; "don't add a table" did not

Pass 5 rode paused and suspended on existing statuses, and Pass 8 drew the line
at a genuinely new terminal state. Pass 10 adds no status at all: a locked
section is a row in `attempt_sections`, and the attempt's lifecycle is the one
Passes 3–9 built.

A table was unavoidable. "Which section is this candidate in, when did its clock
start, when does it end, and is it locked" is four facts per section per attempt,
and the alternatives were a JSONB blob on `attempts` (no constraints, no partial
index for the sweeper, no row-level audit) or deriving it from `audit_log` (a log
is not a state machine). `attempt_sections` has no `authenticated` write grant,
which is what keeps the transitions in the RPCs.

### 2.6 Two engine rules are restated in SQL, and something checks that they agree

`app.attempt_mode()` restates `resolveExamMode()` and
`app.section_allowance_sec()` restates `sectionAllowanceSec()`, exactly as Pass
9's `app.identity_gate_satisfied()` restates `identityGate()`. The database needs
both because it is the only party present when a section clock has to start with
no client involved — `start_attempt()` opening the first section, and
`finish_attempt_section()` advancing to the next.

Restating a rule is only safe if something checks that the two still say the same
thing, so §6 of `tests/integration/navigation-timing.test.ts` asks psql directly:
`app.response_is_answered()` is compared with `isAnsweredValue()` over 22 stored
shapes, and `app.section_allowance_sec()` with `sectionAllowanceSec()` over five
duration × multiplier pairs.

`app.attempt_mode()` **reads rather than casts**. `(x ->> 'allowBackward')::boolean`
raises on anything that is not a boolean literal, and this function sits on the
delivery path: a hand-edited or imported row carrying `"yes"` would take the exam
down rather than be ignored. That is Pass 7's cast-free rule applied in advance
rather than discovered on exam day.

### 2.7 Leaving a section is an act, not a navigation

Under sectional navigation `canNavigateTo()` refuses to cross from one open
section into another, and that refusal is what stops the palette quietly
performing something irreversible. Moving between sections goes through
`finishSection()`, which asks the candidate to confirm — naming the section and
counting what they are locking away — and `FinishSectionInput` requires
`confirm: true` rather than defaulting it, because an endpoint that performs an
irreversible act on an empty body is one stray retry away from doing it by
accident.

`finish_attempt_section()` locks the current section **and** opens the next one
in one transaction. Two requests would leave a crash between them with a locked
section and nowhere to be.

### 2.8 The invigilator's powers had to learn about sections

Without this, per-section timing would quietly withdraw every one of them: a fire
alarm would stop the exam clock while the section clocks ran down behind the
pause screen, and an extension would hand a candidate time they could not spend
in the section they were working in.

So `resume_attempt()` gives the paused seconds back to every **open** section,
`extend_attempt()` extends them (clamped to the new attempt deadline), and
`reopen_attempt()` unlocks every section and resets its clock — a reopen that
left them locked would hand back an exam in which every question refuses to be
answered. A **locked** section is never touched by a pause or an extension: its
time is over, and an extension is not a reopening.

Each of the three also re-arms the delayed lock jobs with `replace: true`. That is
the Pass 4 trap — `add` with an existing job id is a no-op, not a reschedule —
which has now cost a bug in four passes, so `enqueueSectionLock` defaults
`replace` to **true** rather than false. There is no caller for whom the stale
delay is the right one.

### 2.9 A free, exam-timed paper pays nothing

`needsSectionState()` is false for free navigation on one clock — which is every
exam published in Passes 2 through 9 — so no `attempt_sections` rows are
materialised, the write gate's section branch is an index probe that returns
nothing, and the runner renders exactly the screen Pass 3 shipped. The
integration suite asserts the row count is zero, rather than trusting it.

Linear navigation needs no section rows either: it is a question-level rule.

### 2.10 The save path pays for the section gate, not for the whole mode

The first draft asked `get_attempt_sections()` inside `saveResponse()`, which
added an RPC round trip to **every save of every exam** — including the ones with
no sections at all — to answer a question most papers do not have. A save is the
hottest path in the system (§2's 500–600 concurrent candidates, autosaving on
change), so the gate was split:

* the **section** half runs in the service, from one indexed read of
  `attempt_sections` that returns no rows for a paper without section state, and
  only when the item belongs to a section at all;
* the **linear** half runs only in `save_response()`, because deciding it needs
  the exam's navigation mode (a frozen settings blob no candidate may read) and
  the set of positions currently holding an answer — a second round trip to
  produce a sentence the database already returns verbatim (Pass 8's rule that
  distinct refusals keep their own words).

`acceptItemWrite()` in `lib/engine` is still where the whole rule is written
down, with both halves and the order between them, and the SQL is its mirror.

### 2.11 The closed question is shown, not hidden

A question in a locked section, or closed by linear navigation, stays in the
palette and its section stays in the tab bar — disabled, struck through, and
marked `data-reachable="false"`. Hiding them would hide how long the paper is and
leave a candidate counting questions that are not there. The state **is** the
information, and it is carried by shape (a diagonal stripe, a line through the
title) as well as by dimming, because §10 requires the palette's states not to
depend on colour alone.

---

## 3. Defects closed in this pass

### 3.1 `isAnsweredValue` covered three question types out of nine — a Pass 7/8 defect

The runner's `hasAnswer()` checked `selectedOptionId`, `selectedOptionIds` and
`value`, and returned `false` for everything else. So from Pass 7 on, a matching
grid, an ordering, an essay and an uploaded file all read as **unanswered**: the
palette showed them blank, and `submissionSummary()` undercounted them on the
submit screen — a candidate who had answered every essay was told they had
answered none of them.

It was invisible because the three MCQ types are what every spec and every
fixture leads with. Pass 10 found it by needing the same predicate as a *rule*
rather than as a decoration: linear navigation closes a question once it has been
answered, and an answer check that under-reports would leave a question editable
that the paper says is finished.

Fixed by moving it into `lib/engine/attempt/answered.ts`, covering all nine
shapes including the cleared forms, and giving it a table-driven unit test. The
runner now imports it, so there is one definition.

**The lesson:** *a predicate that is only ever used for decoration is never
tested as hard as one that decides something.* Pass 8's registry-wide test found
the same class of gap by grading every type's sample through every handler; this
is the same medicine applied to a UI helper.

### 3.2 `reachable` asked the status rather than the engine

The first cut of `loadSectionState()` computed a section's reachability as
`status === 'active' || status === 'not_started'`, which is true of every later
section of a sectional paper — so the runner offered a tab for Part C while Part
A was still running. The engine already had `canEnterSection()`, which knows that
sections run in order.

Caught by the E2E spec asserting `section-tab-3` is disabled. **The lesson is the
one this codebase keeps relearning:** a service that answers a question the engine
already answers will answer it slightly differently.

---

## 4. Exit checks

| Check | Result |
| --- | --- |
| An exam authored and run in each navigation mode (free / linear / sectional) | ✅ `tests/integration/navigation-timing.test.ts` §1–3; `tests/e2e/navigation-timing.spec.ts` |
| An exam authored and run in each timing mode (global / per_section) | ✅ §1 (global, no section state at all) and §4 (two section clocks) |
| Linear refuses going back | ✅ §2 — the control is disabled, the palette cell is unreachable, the service answers 423, and `save_response()` refuses the same write sent straight at the RPC |
| Sectional locks a completed section | ✅ §3 — locked with `lock_reason = 'submitted'`, writes refused in the service **and** in Postgres, re-entry refused |
| A per-section timer expiring locks that section SERVER-SIDE | ✅ §4 — the sweeper locks it with the candidate doing nothing and no client involved; the E2E spec watches a 25-second section expire while the page sits idle |
| …and refuses late writes even if the client is offline | ✅ §4 — refused with the lock row present, and refused again with the lock row deliberately cleared, because the deadline is what closes a section |
| The ExamMode strategy logic is unit-tested at its edges | ✅ 98 tests: grace boundaries at ±1ms, the attempt-deadline clamp, `N = 1` sections, an unknown mode, snake_case keys, a cleared answer at the frontier, skipped questions, re-entry on and off |
| `npm run verify` green | ✅ typecheck · lint · 2089 tests (60 files) · build |
| Migration proven both directions | ✅ `npm run db:rollback` then `npm run db:migrate`, with the schema probed after each: 0 Pass 10 objects after the rollback, 5 public functions and the table after the re-apply |
| Anon-callability guard green | ✅ `tests/unit/sql-security-guards.test.ts` (static, 87 assertions) and the live probe: `has_function_privilege('anon', …)` over every function in `public` is **0** |

### The security patterns, carried forward

| Pattern | How this pass honours it |
| --- | --- |
| `SECURITY DEFINER` guards use `app.is_system_caller()`, never `current_user` | Every new function; the static guard enumerates each one |
| BOTH named and PUBLIC grants revoked | `revoke all … from public, anon` on all five new public functions and all nine `app.*` helpers; re-asserted for the five re-emitted functions |
| No new anon surface | Live probe: zero anon-executable functions in `public` |
| Zod on every input | `EnterSectionInput`, `FinishSectionInput`, `TimingModeInput`, `NavigationModeInput`; route handlers validate and delegate |
| Pure decisions live in `lib/engine` | Navigation, timing and lock decisions are all in `lib/engine/exam-mode`; the purity guard passes |
| No business logic in components | `section-nav.tsx` renders props; every rule it appears to apply comes from the engine through `useExamSession` |
| No unqualified DML in `authenticated` SQL | `npm run lint:sql` green; every UPDATE in 0013 is keyed |
| Append-only `audit_log` on section transitions and locks | `attempt.section.enter` and `attempt.section.lock`, written inside the same transaction as the change, with the lock reason and whether the system or a person applied it |
| Server owns section deadlines and lock state | No client sends a deadline; `attempt_sections` has no `authenticated` write grant; the integration suite asserts a candidate's direct INSERT and UPDATE are both refused |
| The client timer derives from the server deadline | `serverNowFromSync()` — the last server sync point advanced by `performance.now()`, never the device wall clock |

---

## 5. Reach, in one line per actor

| Actor | What they can do with section state |
| --- | --- |
| candidate | **read** their own sections; enter and finish one, through RPCs that check ownership, status, session and the navigation rules. They can write no row of `attempt_sections` directly, and cannot lock a section at all |
| invigilator | read the sections of an attempt they may watch; pause, resume, extend and reopen, each of which moves or clears the section clocks |
| reviewer | read the same sections (`can_watch_attempt`), and nothing else — Pass 5's rule that watching a sitting and acting on one are different authorities |
| the worker | `due_sections()` and `lock_due_sections()`, `service_role` only, guarded by `app.is_system_caller()` |
| `anon` | nothing. No function in this file is granted to it |

---

## 6. Still out of scope

- **Per-section navigation *within* a section** (a sub-paper that is itself
  linear) — the modes compose at the paper level, which is what §14 asks for.
- **A section-level submit receipt.** Finishing a section is audited and locks the
  section; the receipt remains the paper's.
- **Showing section clocks on the invigilator's live board.** The board shows the
  exam clock and the per-attempt actions; the per-section state is readable
  through `GET /attempts/:id/sections` for the attempt panel, and a board column
  belongs with Pass 14's design work.
- **SEB lockdown, SSO, Judge0, QTI, third-party proctoring** — Passes 11–13 and
  beyond, as before.
