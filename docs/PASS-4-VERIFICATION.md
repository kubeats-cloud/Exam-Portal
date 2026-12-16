# Pass 4 — Grading + results · verification

Built to `docs/BUILD-SPEC.md` §11 (results delivery) and §14 (build order), on top
of Pass 3. This records what exists, why it is shaped the way it is, what was
proven, and what was deliberately left out.

---

## 1. The governing rule

**A result exists the moment grading finishes. A candidate sees nothing until it
is released.**

That is enforced in Postgres, not in the UI:

| Gate | Where |
|---|---|
| `results_select_own` requires `released_at is not null` | RLS policy, migration 0007 §6 |
| `grades_select_own` requires the attempt's result to be released | RLS policy |
| `get_my_results()` filters on `released_at is not null` | SECURITY DEFINER function |
| `get_attempt_result_summary()` returns a shape with **no score field at all** while held | SECURITY DEFINER function |
| `authenticated` has no INSERT/UPDATE/DELETE grant on `grades` or `results` | grants |

Staff read reach is `app.is_results_staff()` (delivery staff **plus** `grader`
and `analyst`), org-scoped. `grades` uses `app.can_read_grades()` rather than
Pass 3's `app.can_watch_attempt()`: a grader is not delivery staff, and reusing
the Pass 3 predicate would have handed them a total with no way to see the
per-item marks it is made of. Reading marks is not releasing them — that needs
`app.can_release_results()` (the exam's owner or an org admin).

The held receipt shape is worth calling out: it does not carry `total: null`, it
carries no `total` key. A client bug cannot reveal a mark the server never sent.

---

## 2. Migration 0007

`supabase/migrations/0007_grading_results.sql`, rollback in
`supabase/migrations/rollback/0007_grading_results.down.sql`.

**Tables**

- `grades(attempt_item_id pk, attempt_id, score, max_marks, auto, grader_id, rubric_jsonb, graded_at)`
- `results(attempt_id pk, schedule_id, exam_version_id, org_id, user_id, total, max_total, section_scores_jsonb, counts, engine_version, release_policy, graded_at, released_at, released_by)`
- `result_deliveries(attempt_id, channel) pk` — the email idempotency ledger
- `schedule_analytics(schedule_id, kind) pk` — the async analytics cache

**Triggers**

- `app.assert_attempt_finalised()` — a grade or result may only exist for a
  SUBMITTED/AUTO_SUBMITTED attempt, enforced for `service_role` too.
- `app.reject_unrelease()` — release is one-way. Telling a cohort their marks and
  then taking them back is not a state this system models; a correction is a
  re-mark, not a retraction.

**Functions**

| Function | Who may call it |
|---|---|
| `get_attempt_grading_inputs()` — the answer keys | `service_role` only, and only for a finalised attempt |
| `apply_attempt_grade()` — grades + result in one transaction | `service_role` only |
| `release_schedule_results()` | the exam's owner or an org admin (manual), or the worker (automatic) |
| `due_result_releases()`, `pending_result_emails()`, `claim_result_email()`, `mark_result_email()`, `release_failed_result_email()`, `upsert_schedule_analytics()` | `service_role` only |
| `get_my_results()`, `get_attempt_result_summary()`, `get_attempt_review()`, `request_schedule_analytics()`, `schedule_delivery_stats()` | an authenticated session |

**Proven both directions** against local Supabase:

```
supabase migration up      → 4 tables, 5 policies, 24 public functions (0 callable by anon)
node scripts/db-rollback.mjs → 0 tables, 0 functions; Passes 0–3 untouched (8 tables intact)
supabase migration up      → re-applies cleanly
npm run db:types           → regenerated
```

---

## 3. Three defects found and closed

All three predate this pass and were found by Pass 4 tests. They are the most
important thing in this document.

### 3.1 `current_user` is useless inside a SECURITY DEFINER function

Every "only the worker may do this" guard in Pass 3 and in the first draft of
Pass 4 was written as:

```sql
if current_user not in ('service_role', 'postgres', 'supabase_admin') then …
```

Inside a `SECURITY DEFINER` function `current_user` is the function's **owner**,
not the caller — it is `postgres` for everybody. Those checks passed for anyone
who could reach the function and were enforcing nothing.

Found by the Pass 4 test that asserts a signed-in examiner is refused
`get_attempt_grading_inputs()`; the call succeeded, answer keys and all.

**Fix:** `app.is_system_caller()`, which reads `request.jwt.claims ->> 'role'`
(PostgREST sets it per request, and it survives the definer boundary) and falls
back to `session_user` — which, unlike `current_user`, *is* the original session
role inside a definer function — for direct superuser connections.

### 3.2 `revoke … from public` does not make a function private on Supabase

Supabase ships:

```sql
alter default privileges in schema public
  grant all on functions to postgres, anon, authenticated, service_role;
```

so every function created in `public` is granted to `anon` and `authenticated`
**by name** the moment it exists. Revoking from the `PUBLIC` pseudo-role leaves
those named grants untouched, and `grant execute … to service_role` adds nothing
because the role already had it. Every `service_role`-only grant written in
Pass 3 was decorative.

Combined with 3.1, that left:

- `get_attempt_grading_inputs()` — and the **answer keys** it returns — callable
  by any signed-in user;
- `finalize_attempt()` callable by **anon**. Without an `auth.uid()` its
  ownership check is skipped by design (that is how the worker auto-submits), so
  an unauthenticated caller could submit someone else's exam mid-sitting;
- `due_attempts()` — every overdue attempt in every org — readable by any
  signed-in candidate.

**Fix:** migration 0007 §17 revokes the named grants. No function in `public` is
now reachable by `anon`, and the worker-only functions are not reachable by
`authenticated` either. Verified:

```
select count(*) … where has_function_privilege('anon', p.oid, 'execute')  →  0
```

Two integration tests keep it that way: *"the worker-only RPCs are unreachable
from a signed-in session"* and *"no RPC in this system is reachable without a
session"*.

The rollback deliberately does **not** restore those grants. A rollback undoes a
change; it is not a reason to reinstate a defect.

### 3.3 An attempt with saved answers could never be deleted

`app.reject_write_after_finalize()` (Pass 3) fires on DELETE as well as
INSERT/UPDATE and raises `P0002` when it cannot find the attempt. During a
cascade that is exactly what happens: deleting an attempt removes the attempt row
first and then its responses, so the trigger looks up a parent the same statement
has already removed and the whole statement aborts with

```
ERROR: attempt … does not exist
```

Any attempt with a single saved answer was therefore undeletable by anyone,
`service_role` included — and with it the schedule, the exam version, the exam and
ultimately the org. Removing a cancelled sitting, retiring an old exam, or
erasing a candidate's data on request were all impossible, and the error named a
row that plainly existed a moment earlier. Found while tearing down the Pass 4
fixtures.

**Fix** (migration 0007 §18): a DELETE whose parent attempt is already gone is a
cascade from that attempt's own removal, which is governed by the DELETE grant on
`attempts` (staff and the system only — a candidate has none). Deleting an
attempt wholesale and editing a submitted paper's answers are different acts, and
only the second is what the guard exists to stop:

| Operation | Before | After |
|---|---|---|
| cascade DELETE, attempt already gone | aborted | allowed |
| targeted DELETE on a finalised attempt's responses | rejected | still rejected (and `service_role` has no DELETE grant anyway) |
| INSERT / UPDATE on a finalised attempt | rejected | still rejected |

"A submitted paper is evidence" is unchanged for every write that could alter a
mark. The rollback restores the Pass 3 body, faithfully.

---

## 4. Engine (pure, 100% unit-tested)

New modules under `lib/engine`, all inside the purity guard — no I/O, no clock,
no randomness:

- `grading/` — `gradeAttempt()`, `gradeItem()`, `effectiveNegativeMarks()`
- `results/release.ts` — `releaseDecision()`, `releaseAtMs()`, `resultVisibility()`,
  `normaliseReleasePolicy()`
- `analytics/` — `scoreDistribution()`, `itemDifficulty()`, `flagItems()`

Decisions worth recording:

- **`total` is not floored at zero.** Negative marking is a real scheme and a
  negative total is a real mark. Any floor is a presentation decision.
- **The total is the sum of the marks actually stored**, each rounded to
  `numeric(8,3)`. Three items worth 4 × ⅓ total 3.999, not 4 — because 1.333 is
  what the candidate sees on each line and the breakdown must add up.
- **`correct` means full marks.** Partial credit is answered-but-not-correct, and
  item difficulty uses the same definition, so the two reports cannot disagree.
- **A response that fails its own type's validation scores 0** and records why in
  the rubric. It is never coerced into a guess that might award marks.
- **An item whose section is unknown still grades**, into an "Unassigned" bucket.
  A result that silently omits marks is worse than an ugly one.

---

## 5. Release policy

Stored in `exam_versions.settings_jsonb.feedback.releasePolicy`. The canonical
values are unchanged from Pass 2 — `after_close` (default), `immediate`,
`manual` — and the spec's alternative spellings `hold_until_close` and `instant`
are accepted on input and normalised. Accepting both vocabularies at the edge is
cheap; storing two of them would mean every reader had to know both.

| Policy | Released by |
|---|---|
| `after_close` (default) | the worker, at `schedules.closes_at` |
| `immediate` | the grading job, as soon as marks exist |
| `manual` | a staff member only |

Two paths to an automatic release, exactly as auto-submit has two:

1. a delayed BullMQ job queued at schedule creation (and re-queued when the
   window moves — `enqueue(replace: true)`, because BullMQ treats `add` with an
   existing job id as a no-op and would otherwise keep the stale delay);
2. a sweeper over `due_result_releases()`.

Both call `release_schedule_results(… 'window_close')`, which refuses to act
before the window has actually closed: the delayed job can fire a moment early,
and a clock, not a timer, is what decides.

`immediate` results that were never released (a queue outage during grading) are
picked up by the close-time pass. A candidate whose policy promised an instant
result must not end up with the only permanently hidden one in the cohort.

### The answer review is gated twice over

An exam may opt in to showing correct answers (`feedback.showCorrectAnswers`).
`get_attempt_review()` then requires **all four** of:

1. an authenticated session that owns the attempt (or delivery staff);
2. the result is released;
3. the exam opted in;
4. **no sitting on the schedule is still open** — the window has closed, or every
   attempt on it is finalised.

(4) is the one that is easy to forget. Releasing a score early is a choice;
releasing a key early is a leak. Pass 2's publish validation already refuses
`showCorrectAnswers` with an `immediate` policy; this is the second, finer layer
that also covers a manual release made while a lab is still working.

---

## 6. Results delivery, three ways

**On-screen** — `ReceiptResult` extends the Pass 3 receipt. It polls slowly
(15s, giving up after ten minutes) because the answer can change while the tab is
open, and stops the moment it is released. It decides nothing.

**Portal** — `/student/results` and `/student/results/[attemptId]`: score,
section breakdown, and the answer review where the exam allows it, with options
in the candidate's own permutation.

**Email** — the worker, through a provider abstraction:

- `catcher` — writes each message to `MAILBOX_DIR`. The default outside
  production, and what the E2E suite reads off disk.
- `resend` — one `fetch` with a bearer token. No SDK.
- `ses` — SES v2 with SigV4 signed in-process via `node:crypto`. No AWS SDK: the
  signing helpers are unit-tested against AWS's own published worked example
  (signing key, canonical-request hash and final signature all match), so the
  decision not to pull in tens of megabytes to sign one POST is backed by
  evidence rather than optimism.
- `none` — refuses to send. The production default when nothing is configured, so
  a misconfigured deployment fails visibly instead of writing files nobody reads.

**A candidate is never emailed twice about the same result.** Not by being
careful — by `result_deliveries`, whose primary key is `(attempt_id, channel)`.
The worker CLAIMS the row with `insert … on conflict do nothing` *before* it
sends; exactly one caller wins. Claiming before sending trades "might not send"
for "might send twice", which for a result email is the right way round: a
candidate who never got the email can read the portal, while one who got two
contradictory ones files a complaint. A retryable failure releases the claim; a
successful one is permanent and nothing in the system can clear it.

**Rate limiting** is a BullMQ limiter on the `results.deliver` queue
(`EMAIL_RATE_MAX` per `EMAIL_RATE_WINDOW_MS`, default 8/s). The limiter is per
job, which is exactly why a schedule release fans out into one job per candidate
rather than looping inside a single one — a 600-row loop would be one job and no
limiting at all.

---

## 7. Analytics

Score distribution and per-question difficulty (percent correct), per schedule.

**Never computed in a request.** `GET /api/v1/analytics/schedules/:id` reads the
`schedule_analytics` cache; on a cold cache it marks the row pending and answers
`202 { status: "pending" }`. The worker computes. A 600-candidate,
200-question paper is 120,000 grade rows, and an examiner holding down F5 must
not be able to start that on a request thread.

Item difficulty is paginated (`limit`, `offset`); the cached payload holds the
whole report and the API slices it. Recomputation is debounced 15s on the
schedule, so a hundred grading jobs finishing together produce one pass.

---

## 8. API surface added

| Method | Path | Who |
|---|---|---|
| `POST` | `/api/v1/schedules/:scheduleId/release-results` | staff (audited) |
| `GET` | `/api/v1/schedules/:scheduleId/results` | staff |
| `GET` | `/api/v1/analytics/schedules/:scheduleId` | staff |
| `GET` | `/api/v1/me/results` | candidate |
| `GET` | `/api/v1/attempts/:attemptId/result` | candidate |
| `GET` | `/api/v1/attempts/:attemptId/review` | candidate, four gates |

---

## 9. Audit trail

Appended inside the same transaction as the change it records:

- `result.generate` / `result.regrade` — by `apply_attempt_grade()`
- `result.release` — by `apply_attempt_grade()` (grading-time release) and by
  `release_schedule_results()` (manual and automatic). The action is audited even
  when it released nothing: a release that found nothing to do is still a staff
  decision.
- A second row carries the staff member's free-text note, which the RPC cannot
  know.

---

## 10. What was proven

```
npm run verify     → typecheck · lint (+ lint:sql) · 998 tests in 32 files · build   GREEN
npx playwright test → 8 passed
```

**`tests/integration/grading-results.test.ts`** (38 cases) — against local
Supabase:

- marks match an independent recomputation by the pure engine, per item and in
  total, to the thousandth;
- the section breakdown sums to the total;
- re-running grading changes no mark and adds no row — the result row is a total,
  never a running sum;
- grading refuses an attempt that has not been submitted;
- **held:** the owning candidate cannot read their own `results` row, their own
  `grades`, their own score through `My Results`, or the review — and the receipt
  carries no score field;
- **released:** all of the above become visible, with the exam title a candidate
  cannot otherwise read;
- a released result cannot be un-released, even by `service_role`;
- an attempt with saved answers CAN be deleted wholesale (cascade and all), while
  a targeted delete of a submitted paper's answers is still refused;
- a `grader` — results staff, but not delivery staff — can read the per-item
  marks and cannot release them. Verified by flipping the policy back to Pass 3's
  `can_watch_attempt()` and watching the test fail;
- releasing twice is a no-op and preserves the original timestamp;
- a candidate cannot release; an examiner cannot claim a system trigger;
- the worker-only RPCs are unreachable from a session, and no RPC at all is
  reachable without one;
- the review publishes only when the exam opts in **and** nobody is still
  sitting;
- one email per result however many times delivery is asked for, with the
  rendered message read back off disk;
- email switched off records a skip rather than retrying forever;
- analytics compute, cache, and stay away from candidates.

**`tests/e2e/results.spec.ts`** — the Pass 4 exit check, a full pilot:

1. a candidate sits the pilot exam and submits;
2. the **real worker** grades it off the **real queue**;
3. the result is held — no score on the receipt, not listed on the portal, no
   email;
4. an examiner releases it through the console, with an audit note;
5. the score appears on-screen, on the portal list, and on the detail page with
   its section breakdown;
6. the result email is caught in a local mailbox and read off disk — one email,
   carrying the right total;
7. a second test proves the **default** path: nobody clicks anything, the window
   closes during the test, and the worker releases the cohort on its own.

Test hygiene was fixed along the way. Fixtures deleted exams before schedules,
and `schedules.exam_version_id` is `ON DELETE RESTRICT`, so nothing was being
removed at all; combined with 3.3 the candidate rows could not have been removed
even in the right order. Cleanup now deletes the **schedule**, which cascades to
the attempts, responses, grades and results of the shared demo candidate — that
is the part that matters, and it only became possible once 3.3 was fixed.

The exam and its bank are deliberately left behind once the version has been
published: `app.reject_published_version_change()` refuses, and rightly — a
published version is the definition of a paper candidates sat, and the point of
Pass 2's freeze is that it cannot be removed out from under them. A little
accumulated exam metadata in a local database is the price of that guarantee.
After a clean `npm run verify`: 0 results, 0 attempts, 0 orphan schedules.

---

## 11. Deliberately not in this pass

- **Manual grading / `GET /grading/queue`.** Every MVP question type is objective,
  so every item auto-grades. The `grades.auto` and `grades.grader_id` columns and
  their CHECK constraint exist now so the essay queue can be added without a
  migration.
- **Result PDFs.** §2 lists them beside email on the worker; §11 does not require
  them for results delivery. They belong with the certificate/transcript work.
- **Analytics beyond §11.** Score distribution and item difficulty only — no
  discrimination index, no cohort comparison.
- **A per-exam pass mark.** `scoreDistribution()` takes one and counts passes, but
  nothing stores one yet.

---

*Pass 4 complete. Next: Pass 5 — integrity + PDF import (`docs/BUILD-SPEC.md` §14).*
