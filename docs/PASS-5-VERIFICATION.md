# Pass 5 — Integrity + invigilation · verification

Built to `docs/BUILD-SPEC.md` §6 (exam-day hot path), §12 (invigilation API),
§13 (engineering standards: single session, account+IP rate limit, append-only
audit) and §14 (build order), on top of Pass 4. This records what exists, why it
is shaped the way it is, what was proven, and what was deliberately left out.

**PDF-assisted import is deferred to Pass 6**, as scoped. §14 pairs it with
integrity in one pass; the integrity half is the one a supervised pilot needs,
and splitting them keeps each migration to one concern.

---

## 1. The governing rule

**The server owns the count, and the server owns the decision to end an exam.**

The browser reports what it saw. It does not count, it is never asked how many
times something has happened, and there is no field in any request body through
which it could say. The count is `count(*)` over `integrity_events`, taken
inside the same transaction as the insert that changed it.

| Property | Where it is enforced |
|---|---|
| The count is rows, not client state | `public.record_integrity_event()` returns `count(*)`; `ReportIntegrityInput` has no count field |
| Warn / suspend is decided once, purely | `lib/engine/integrity/counting.ts` → `integrityDecision()` |
| A suspension cannot be performed with a candidate's credentials | `public.suspend_attempt()` is granted to `service_role` ONLY and guarded by `app.is_system_caller()` |
| A suspended paper is final | it goes through Pass 3's `finalize_attempt()`; late writes are refused by RLS *and* by a trigger |
| One candidate, one live session | `attempts.active_session_id`; `save_response()` refuses a write that does not carry it |
| A paused candidate cannot answer | `app.attempt_is_live()` now requires `paused_at is null`, and both `responses` write policies already consult it |
| Every invigilator action is recorded | each RPC writes `invigilator_actions` **and** `audit_log` **and** an `integrity_events` row, in the same transaction as the change |

The practical test of all this is in `tests/e2e/integrity.spec.ts`: mid-exam the
candidate's `localStorage`, `sessionStorage` and IndexedDB are all wiped and the
page reloaded. The warning count comes back unchanged, because nothing the
candidate can reach was ever the source of truth.

**What this does not claim.** A candidate who disables JavaScript, blocks the
report endpoint or sits the exam on a second machine reports nothing, and no
web page can make them. T1 is a deterrent and a *record*, not a lockdown — SEB
and proctoring are later phases (§14). What it does buy is a timeline an
invigilator can read and an appeal can be decided on, and a cost to the easy
routes. The live board's presence column is the complement: a candidate whose
heartbeats stop is visible whether or not their browser is cooperating.

---

## 2. Migration 0008

`supabase/migrations/0008_integrity_invigilation.sql`, rollback in
`supabase/migrations/rollback/0008_integrity_invigilation.down.sql`.

**Tables**

- `integrity_events(id, attempt_id, user_id, schedule_id, org_id, type, counted,
  warning_number, session_id, detail_jsonb, client_ts, ip, user_agent,
  server_ts)` — the append-only timeline. `counted` is the column the allowance
  is measured in.
- `invigilator_actions(id, attempt_id, schedule_id, org_id, actor_id,
  subject_user_id, action, reason, detail_jsonb, ts)` — append-only.
- `login_attempts(account_key, ip_key) pk` — the throttle counter. **The primary
  key is the policy.**

**Columns on `attempts`:** `paused_at`, `paused_total_sec`, `active_session_id`,
`session_claimed_at`, `last_seen_at`, `reopened_count`. No new *status*: a
paused attempt is `IN_PROGRESS` with its clock stopped and a suspended one is
`AUTO_SUBMITTED` with a reason. Adding statuses would have meant revisiting
every predicate, policy and sweeper written in Passes 3 and 4, and "paused" is a
property of a running exam rather than a different kind of exam.

`submit_reason` gains `'integrity_suspended'`.

**Functions** (all `revoke`d from `public` and `anon`, then granted narrowly):

| Function | Who may call it |
|---|---|
| `suspend_attempt()`, `login_throttle_state/fail/reset()`, `record_login_lock()` | `service_role` only |
| `get_attempt_integrity()`, `record_integrity_event()`, `claim_exam_session()`, `attempt_heartbeat()` | the owning candidate (or watching staff) |
| `pause_attempt()`, `resume_attempt()`, `extend_attempt()`, `reopen_attempt()`, `unlock_login()`, `schedule_live_view()` | `app.can_invigilate_*()` |
| `finalize_attempt()`, `save_response()`, `due_attempts()` | rewritten — see §3 |

**Proven both directions** against local Supabase:

```
supabase migration up        → 29 tables (+3), 39 public functions (+15),
                               3 policies, 6 new attempt columns,
                               0 functions callable by anon
node scripts/db-rollback.mjs → 26 tables, 24 functions, 0 attempt columns,
                               save_response back to 7 args,
                               submit_reason back to the Pass 3 vocabulary,
                               0 functions callable by anon
supabase migration up        → re-applies cleanly
npm run db:types             → regenerated
```

The rollback was exercised four times during the pass, each time to carry a fix
through properly rather than to patch a live schema.

### What the rollback deliberately does NOT undo

- **The grant hardening.** What survives is `anon` losing `save_response`,
  `finalize_attempt` and `due_attempts`. That is a hole, not a feature.
- **`finalize_attempt`'s `current_user` check.** The Pass 3 body is restored
  *except* for that guard, which `app.is_system_caller()` replaces. Faithfully
  restoring a check that enforces nothing, as a side effect of rolling back an
  unrelated feature, is not fidelity.
- **The rows.** `audit_log` is append-only and stays whole; the two new tables go
  with their schema. One row type *is* rewritten: an attempt finalised as
  `integrity_suspended` would violate the narrowed CHECK, so those become
  `'invigilator'` — the nearest true statement the Pass 3 vocabulary can make.
  The detail that explains them survives in `audit_log`.

---

## 3. The Pass 3 traps, carried forward explicitly

Pass 4 found two defects of a kind that recur. This pass was required not to
reintroduce them, and it nearly did — which is the useful part of this section.

### 3.1 `current_user` — the last one is gone

`public.finalize_attempt()` still carried
`current_user not in ('service_role', 'postgres', 'supabase_admin')` for its
no-session branch. Inside a `SECURITY DEFINER` function `current_user` is the
function's **owner**, so that branch passed for everybody. It mattered less than
the cases 0007 fixed — by then `anon` had lost the grant, leaving only
`service_role` and superusers able to reach the branch at all — but a guard that
enforces nothing should not sit in the schema as a pattern for the next person
to copy. It is now `app.is_system_caller()`, and every new system-only function
in this pass uses the same predicate.

### 3.2 `revoke … from anon` is only HALF the fix

**This migration shipped the bug before it shipped the fix, and the first
mechanical guard written for it passed anyway.**

§15 originally read:

```sql
revoke all on function public.suspend_attempt(uuid, jsonb) from anon, authenticated;
```

which is exactly the lesson Pass 4 wrote down — and every one of the fifteen new
functions was still callable by `anon`:

```
select count(*) … where has_function_privilege('anon', p.oid, 'execute')  →  16
```

Two grants exist, and both have to go:

| Grant | Comes from | Removed by |
|---|---|---|
| `PUBLIC` has EXECUTE on every new function | the SQL standard | `revoke … from public` |
| `anon` and `authenticated` have EXECUTE by name | Supabase's `alter default privileges` | `revoke … from anon, authenticated` |

Pass 3 did the first and not the second. This migration's first draft did the
second and not the first. The result is identical: `anon` reaches the function,
through `PUBLIC` instead of by name.

Every revoke in §15 now names both, and two guards keep it that way:

- **`tests/unit/sql-security-guards.test.ts`** reads the migrations *the way
  Postgres applies them* — in order, keeping the last definition of each
  function — and asserts that no applied function body contains `current_user`,
  that every `public` function is revoked from **both** `public` and `anon`,
  that nothing grants EXECUTE to `anon`, and that every forward migration ships
  a rollback. Reading the applied schema rather than grepping every file is what
  lets it stay strict: a guard that flagged the superseded Pass 3 body of
  `finalize_attempt` for ever would have had to be suppressed, and a suppressed
  guard is not one.
- **`tests/integration/integrity-invigilation.test.ts` §1** asks the database,
  which is the only authority on grants: every new RPC is called as `anon` and
  must be refused.

Both exist because the static one passed while the schema was wrong.

### 3.3 Two more queue no-ops of the Pass 4 kind

`enqueueAutoSubmit` and `enqueueGrading` both took `add` with a fixed job id to
mean "reschedule". It does not — BullMQ returns the job it already has.

- **Auto-submit:** an extension would move the deadline the candidate sees and
  auto-submit them at the old one anyway. Now `enqueueAutoSubmit(…, replace)`,
  passed by every action that moves a deadline.
- **Grading:** after a reopen and a re-submit, `grade-<attemptId>` already exists
  (completed jobs are kept seven days), so the re-grade was silently dropped.
  Now always replaces.

### 3.4 A delete-rejecting trigger was NOT added, on purpose

`integrity_events` and `invigilator_actions` are append-only — but by UPDATE and
TRUNCATE triggers plus **withheld DELETE grants**, not by a DELETE trigger.
Pass 4 §18 is the reason: `responses` had exactly such a trigger and it aborted
the cascade from deleting an attempt, which made any attempt with a saved answer
permanently undeletable and took the schedule, exam and org with it. Here the
cascade is unaffected, and a direct delete is impossible for every role that
goes through PostgREST, `service_role` included.

---

## 4. Engine (pure, unit-tested)

New modules under `lib/engine/integrity`, all inside the purity guard:

- `types.ts` — the event taxonomy. Three groups, and the grouping is the design:
  **countable** (`visibility_hidden`, `window_blur`, `fullscreen_exit`),
  **observed** (returning to fullscreen, a blocked copy), **server-written**
  (`auto_suspended`, `session_superseded`, the four invigilator actions, the two
  login events). Only the first two are client-reportable — refused at the Zod
  edge *and* again inside `record_integrity_event()`, because a client that
  could post `auto_suspended` could forge the timeline an appeal is decided on.
- `policy.ts` — `normaliseIntegritySettings()`, `validateIntegritySettings()`,
  `resolveIntegrity()`.
- `counting.ts` — `isCountableEvent()`, `integrityDecision()`,
  `integrityStateView()`, `COUNT_COALESCE_WINDOW_SEC`.
- `throttle.ts` — `loginLockSeconds()`, `loginThrottleVerdict()`,
  `accountKey()`, `ipKey()`.
- `invigilation.ts` — `canPause/canResume/canExtend/canReopen`,
  `validateExtension()`, `validateReopenAllowance()`, `presenceFrom()`,
  `progressPercent()`.

Decisions worth recording:

- **"Exceeds" is the brief's word and it is the kind one.** With
  `max_warnings: 3` a candidate sees "Warning 1 of 3", "2 of 3", "3 of 3", and
  the *fourth* event suspends. The last warning is a warning, not a trap.
- **T0 records and never acts.** The tier is applied by `resolveIntegrity()`, in
  one place, so a T0 exam still writes `counted = true` rows for review but
  raises no overlay and suspends nobody. Switching an exam to T1 then changes
  the policy, not the history.
- **The coalescing window is a policy number, applied atomically in SQL.** One
  alt-tab fires `visibilitychange` *and* `blur`; counting both would burn two of
  three warnings on a single switch. The engine owns how long the window is
  (2s); Postgres applies it against the last counted row inside the inserting
  transaction, which is the only way two simultaneous reports cannot both count.
  Same shape as `start_attempt(p_allowance_sec)`.
- **A frozen version has no `integrity` block.** Every exam published in Passes
  2–4 predates this pass, so absence resolves to the defaults rather than being
  an error, and `ExamSettings.integrity` is optional in the type.
- **`max_warnings: 0` with `suspend_and_submit` is refused at publish** — legal,
  but it ends an exam on the first alt-tab with no warning at all, and an author
  who means that should have to say so twice.
- **A failed integrity report is never retried.** The count lives on the server,
  so a report that never arrived did not happen as far as the allowance is
  concerned: a network problem treats the candidate more leniently, never more
  harshly. Queueing these in the answer outbox would mean being suspended
  minutes later for something that happened while the connection was down.

---

## 5. Login rate limiting — account + IP, never IP alone

> §13: "Rate-limit login by **account + IP** with capped backoff + invigilator
> unlock (never IP-only — labs share NAT)."

The parenthesis is the whole design, and it is the primary key of
`login_attempts`. An on-campus lab sits behind one NAT address; an IP-only
limiter locks out sixty candidates because one of them fumbled a password.

| Setting | Value | Why |
|---|---|---|
| Free attempts | 5 | enough for a mistyped password |
| First lock | 30s, doubling | makes scripted guessing pointless |
| Cap | 15 min | an exam starts at a fixed minute; a lockout must not outlast the sitting |
| Quiet-period reset | 1 h | yesterday's struggle does not shorten today's allowance |

The curve lives in `lib/engine/integrity/throttle.ts`; the database stores the
counter and applies the lock window it is handed. `login_attempts` has **no
grant and no RLS policy at all** — a table naming which accounts are being
guessed at is not something a signed-in user should be able to read.

The throttle is **fail-open**. If the counter cannot be read, sign-in proceeds
and the failure is logged loudly: the risk it manages is credential guessing,
which is slow, and the risk of failing closed is a hall of candidates locked out
at 09:00.

This is the one place a service-role client is used before a session exists,
documented as such, and memoised per process so its deliberate "RLS bypassed"
warning stays readable rather than printing three times per login.

**What it does not defend against, stated plainly.** The address comes from
`x-forwarded-for`, which is client-supplied: an attacker who can set that header
gets a fresh bucket per request and walks past the lock. The reverse proxy in
front of this app **must** overwrite the header with the real peer address —
that is a deployment requirement, not optional hardening, and it belongs in the
runbook beside HSTS and the CSP. It is deliberately not patched here by adding a
per-account lock that ignores the address: that would hand anyone a way to lock
a named candidate out of their own exam by failing their password six times,
which is a worse attack than the one it prevents. That trade-off is why §13
specifies account+IP, and why the invigilator unlock exists beside it.

`clientIp()` now also *validates* what it reads. Both `audit_log.ip` and
`integrity_events.ip` are `inet` columns, so a header of `not-an-ip` made the
cast fail and took the whole insert with it — for an integrity report, that was
a way for a candidate to stop their own warnings being recorded by sending a
junk header. Anything that is not an address is now null, which the column
accepts. (`tests/unit/client-ip.test.ts`.)

---

## 6. The invigilator's console

`/invigilator` lists open and recently-closed sittings;
`/invigilator/schedules/[id]` is the live board.

**Short-poll, not WebSocket.** §12 writes `GET /schedules/:id/live (WS)` and the
brief allows either. The app is a Next.js route handler on a Node host with no
socket server of its own; Supabase Realtime would mean exposing these tables to
a channel and re-deriving the authority check in a second place; and the data
moves on a 30-second candidate heartbeat. A five-second poll of one indexed
query is less machinery for the same freshness, and it degrades to "a few
seconds stale" rather than "silently disconnected".

Presence is **not stored**: `last_seen_at` goes out raw and `presenceFrom()`
turns it into online / slow / stale, so "two missed heartbeats is a lost
candidate" is a tested rule rather than a number buried in SQL. The board shows
it by colour **and** shape, the same rule the candidate palette follows.

### Who may act

`app.can_invigilate_attempt()` — `super_admin`, `org_admin`, `examiner`,
`invigilator` — deliberately **not** Pass 2's `app.is_delivery_staff()`, which
also includes `reviewer`. A reviewer reads papers; ending, extending or
reopening a candidate's exam is a different authority, and conflating "can see
it" with "can change it" is how an auditor acquires the power to alter what they
are auditing. Same reasoning as Pass 4's split between `is_results_staff()` and
`can_release_results()`, and there is a test that holds the line.

### The five actions

| Action | What it does |
|---|---|
| **pause** | stops the clock; writes are refused by RLS, and the auto-submit path *defers* rather than firing |
| **resume** | adds the paused seconds back onto `deadline_at`, re-arms the auto-submit job |
| **extend** | adds seconds to `deadline_at`; reaches the candidate's clock on the next heartbeat, with no reload |
| **reopen** | puts a finalised or suspended attempt back in progress on a fresh allowance |
| **unlock** | clears a candidate's login lockout |

Three decisions inside those:

- **Resume is not clamped to `closes_at`.** A fire alarm at 11:55 does not
  shorten the paper. An invigilator with the authority to stop a sitting has the
  authority to let it finish, which is why the override is *recorded* three
  times over rather than prevented.
- **A reopen grants a fresh allowance measured from now**, not the remainder of
  the old window. It is a decision about how long this candidate now needs, not
  an attempt to reconstruct a clock that has already stopped.
- **A reopen deletes the HELD result and its grades.** Not tidiness: the grading
  sweeper looks for "finalised attempts with no `results` row", so a stale row
  would make the re-submitted paper invisible to the safety net and the final
  mark would silently be the one from before the reopen. A *released* result
  cannot be reopened at all — Pass 4 made release one-way, and reopening a mark
  a candidate has already been told would contradict it.

Every action is confirmed in the UI and asks for a reason. That is not
ceremony: these rows are what an appeal is answered from three months later.

---

## 7. The candidate's experience

- **Before the declaration**, the T1 conditions are stated in full: full screen,
  what is counted, how many warnings, what happens after them, that the count is
  server-side, and that only one window may sit the exam. A candidate agreeing
  to a rule they have not been shown has not agreed to anything. If warnings
  already stand against the attempt, the ready screen says how many.
- **Fullscreen is requested inside the click handler** of "I am ready". Browsers
  grant it only from a user gesture; asking after the start round trip would be
  asking from a promise callback, which Chrome and Firefox both refuse — and the
  candidate would then be warned for leaving a mode they were never put into. A
  refusal is explicitly not penalised, and the screen says so.
- **The warning overlay blocks.** A toast in the corner of a screen nobody is
  looking at warns nobody. It states the server's count, what happens next, and
  that reloading will not reset it.
- **The suspended screen leads with "your answers have been saved"** — the first
  thing a candidate fears — and points at the invigilator, who can reopen it.
- **The superseded screen is not an accusation.** The ordinary cause is a second
  tab, so it says "go back to the other window" and offers to take the exam back
  over. Reloading re-claims the session by design; the tab that loaded last owns
  the exam and every takeover is recorded.
- **The question stem is not selectable and cannot be copied.** A deterrent, not
  a lock — a screenshot still works and always will. What it removes is the
  effortless select-and-copy path, which is the one that actually walks a
  question bank out of the building. Each attempt is recorded, uncounted.

---

## 8. API surface added

| Method | Path | Who |
|---|---|---|
| `POST` | `/api/v1/attempts/:id/session` | candidate — claim the exam session |
| `POST` | `/api/v1/attempts/:id/integrity` | candidate — report one signal |
| `POST` | `/api/v1/attempts/:id/{pause\|resume\|extend\|reopen\|unlock}` | invigilator (audited) |
| `GET` | `/api/v1/schedules/:id/live` | invigilator |

`POST /attempts/:id/heartbeat` and `GET /attempts/:id` now take a session id and
carry the integrity view, the pause state and the moved deadline. That is how an
extension reaches a running candidate's clock without a reload.

---

## 9. Audit trail

Appended inside the same transaction as the change it records:

`attempt.integrity_suspend` · `attempt.session_superseded` · `attempt.pause` ·
`attempt.resume` · `attempt.extend` · `attempt.reopen` · `auth.login_locked` ·
`auth.unlock`

A suspension and a lockout are audited with a **null actor**, which is the
honest record: nobody was signed in. All eight are added to the closed
`AuditAction` vocabulary — not because the SQL needs it (these functions write
`audit_log` directly), but because that enum is also the filter vocabulary for
`GET /api/v1/audit`, and an action the console cannot ask for is an action
nobody will find.

---

## 10. What was proven

```
npm run verify      → typecheck · lint (+ lint:sql) · 1217 tests in 40 files · build   GREEN
npx playwright test → 14 passed
```

**`tests/integration/integrity-invigilation.test.ts`** (54 cases) — against
local Supabase:

- no function in `public` is callable by `anon`, asked of the database one
  function at a time; the server-only RPCs are refused to a signed-in examiner;
  `login_attempts` is invisible to an org admin;
- the policy is read from the frozen exam version; the first counted event warns
  with the server's number; a second signal from the same act is **recorded but
  not counted**; an observed-only type never counts;
- **a brand-new client that has never seen the attempt reads back the same
  count** — the honest form of "clearing client state";
- the last warning is a warning; the next event suspends, finalises, writes
  `auto_suspended`, audits with a null actor, and refuses a late write with 423;
- a candidate cannot forge a server-written event type, nor report on another
  candidate's attempt, and *can* read their own timeline — the evidence used
  against them;
- a T0 exam never warns and never suspends however many events arrive, and still
  records them;
- one live session: the first claims, the second supersedes and raises an
  integrity event, the superseded one is refused **in the database** (including
  when it omits the session id entirely), the heartbeat tells it so, and
  re-claiming the same session is a no-op;
- pause stops answers and hides the attempt from `due_attempts()`; a timeout
  finalisation **defers** rather than submitting; resume gives the seconds back;
  extend moves the deadline and the candidate's heartbeat carries it;
- every action writes three rows; both new tables refuse UPDATE and DELETE for
  `service_role`;
- a candidate cannot pause, extend or reopen; **a reviewer can watch and cannot
  act**;
- reopen restores an attempt, clears its session, deletes the held result and
  grades, and is refused once the result has been released;
- the throttle counts per pair, locks when told to, **leaves a second account on
  the same IP untouched**, clears on success, and audits with a null actor.

**`tests/e2e/integrity.spec.ts`** — the Pass 5 exit check:

1. a candidate sits a T1 exam with a two-warning allowance and answers a
   question;
2. leaving the exam raises "Warning 1 of 2" as a blocking overlay;
3. `localStorage`, `sessionStorage` and IndexedDB are **wiped** and the page
   reloaded — the count is still 1, on the page and in the database;
4. "Warning 2 of 2" says it is the last; the attempt is still `IN_PROGRESS`;
5. the third counted event suspends it: `AUTO_SUBMITTED` /
   `integrity_suspended`, an `auto_suspended` event, an audit row with no actor,
   the earlier answer intact, a late write refused 423, and a reload that still
   shows the suspension;
6. an **invigilator**, in their own browser, finds the row on the live board
   (shown as Suspended, 3 flags), reopens it with a reason, and the server
   really reopens it on a twenty-minute deadline with the action recorded three
   ways;
7. the candidate returns and answers again.

**`tests/e2e/integrity.spec.ts`** (second describe) — a second sign-in to the
same account from a different browser takes the exam over, the takeover is
recorded, the first window's save is refused 423 and it shows the superseded
screen, and the second window carries on normally.

**`tests/e2e/rate-limit.spec.ts`** — five failures cost nothing, the sixth earns
a capped lock, the seventh is refused 429 with a `Retry-After` and a message
naming the invigilator; **a second account from the same address is not locked
out**, and the real seeded candidate can still sign in from it; a lock is
audited with a null actor; and a successful sign-in clears the counter.

### A Pass 3 regression this caught

The full E2E run failed the *Pass 3* timeout spec: a late write after an
auto-submit came back "this exam has been opened in another window" instead of
"already submitted". The session check was running before the finalised check.
Both are true of that request and only one of them is useful, so the order is
now status → session → pause, in `lib/engine` and in `save_response()` alike,
with a unit test that pins it.

---

## 11. Deliberately not in this pass

- **PDF-assisted import** (§8 path 2, §14). Deferred to Pass 6 as scoped.
- **SEB / lockdown browser, proctoring, webcam.** §14 lists them as later
  phases. T1 is a deterrent and a record; nothing here pretends to be a kiosk.
- **A rich-text question renderer.** The stem is still rendered as text. §13
  asks for DOMPurify on rich text server-side; rendering as text is the safe
  side of that gap, not a substitute for it, and it belongs with the authoring
  work rather than with integrity.
- **Invigilator-initiated submit** (`submit_reason = 'invigilator'`). The reason
  exists from Pass 3 and `finalize_attempt()` accepts it; no UI calls it, because
  pause and reopen cover what an invigilator actually needs and a staff member
  ending a sitting on a candidate's behalf deserves its own confirmation flow.
- **A per-schedule integrity override.** The policy is a property of the exam
  version and is frozen with it, which is the right default — the same paper
  sat under different rules in different rooms is not a state this system should
  make easy.
- **Bulk actions on the live board.** Pausing a whole room at once is the
  obvious next thing a fire alarm asks for. One row at a time is correct and
  slow; the loop belongs with the UI work, not the authority model.

---

*Pass 5 complete. Next: Pass 6 — PDF-assisted import with a mandatory review
screen (`docs/BUILD-SPEC.md` §8, §14).*
