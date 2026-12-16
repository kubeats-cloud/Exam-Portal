# Pass 8 — manual grading + written / uploaded answer types · verification

Built on top of Pass 7. `docs/BUILD-SPEC.md` §15.2 (photo answers) and §14
(manual grading as a plugin on the same engine) are the clauses this pass
implements.

Passes 3–7 were built on an assumption that is now false: that an attempt's score
is known the instant it is submitted. Everything in this pass follows from
breaking that assumption carefully — one new attempt status, one new score
sentinel, and an audit of every predicate, policy, sweeper and release rule
written since Pass 3 to decide what each of them should do with an attempt whose
total does not exist yet.

---

## 1. The score that isn't a number

```ts
export const NEEDS_MANUAL = 'needs_manual' as const;
export type Score = number | ManualScore;
export function isNeedsManual(score: Score): score is ManualScore;
```

`QuestionTypeHandler.grade()` now returns `Score`, and the interface gained a
companion field:

```ts
readonly manual: boolean;
```

The two must agree, and a registry-wide unit test enforces it: for every
registered type, every sample response is validated through *that handler's own*
`validateResponse` and then graded, and a handler declaring `manual: true` must
return `NEEDS_MANUAL` for all of them while a handler declaring `manual: false`
must never return it for any. Adding a ninth type cannot quietly produce one that
claims to be auto-marked and then refuses to produce a number.

A sentinel was chosen over `null`, over `-1`, and over a second method. `null`
would have been absorbed silently by every `?? 0` on the existing grading path;
`-1` is a legal score under negative marking; a separate `gradesAutomatically()`
method would let the two answers disagree, which is the whole failure this guard
exists to prevent. A string literal in a `number | string` union makes every
existing arithmetic site a **type error** until it is looked at — the compiler
performed the audit of Passes 3–7 that §1's opening paragraph describes, and
`gradeItem` refuses at runtime too if a handler returns the sentinel without
`manual: true`.

---

## 2. The three types

All three are manually marked. None of them has an answer key —
`validateManualDefinition` refuses a non-empty one, and refuses negative marking
outright (there is nothing to be wrong *about* at submit time).

### 2.1 `essay`

```ts
payload   { wordLimit?: number, minWords?: number, rows?: number, media? }
answerKey {}                                   // empty, enforced
response  { text: string } | null
```

`countWords()` is in the engine, because the limit the runner shows a candidate
and the limit the server enforces must be the same count — a word counter that
disagrees with itself is how a candidate loses marks for a paragraph they were
told was within the limit. It splits on Unicode whitespace, treats a hyphenated
compound as one word, and ignores stray punctuation.

The word limit is **advisory at the boundary and hard past it**: the runner warns
as the count approaches, and `validateResponse` refuses a submission past the
limit. `minWords` does not block a save at all — a candidate must be able to
leave an essay short — it is surfaced to the marker as context.

### 2.2 `file_upload`

```ts
payload   { accept: string[], maxFiles: number, maxBytes?: number, media? }
response  { artifactIds: string[] } | null
```

### 2.3 `photo_upload` (§15.2)

```ts
payload   { maxImages: number, instructions?: string, media? }
response  { artifactIds: string[] } | null
```

Both artifact types share one handler module. The response is a list of
**artifact ids**, never bytes and never a path: the candidate's browser uploads
through the attempt path, gets an id back, and the response row references it.
`validateResponse` checks the count against the payload's cap and that the ids
are UUIDs; whether an id *belongs to this attempt item* is not something a pure
function can know, so it is a database constraint instead (§4.2).

---

## 3. The attempt state machine

One new status. `NEEDS_MANUAL` joins `ATTEMPT_STATUSES` and `TERMINAL_STATUSES`,
and the state machine gained two actions:

| action | from | to |
|---|---|---|
| `queue_manual` | `SUBMITTED`, `AUTO_SUBMITTED` | `NEEDS_MANUAL` |
| `manual_complete` | `NEEDS_MANUAL` | `SUBMITTED` or `AUTO_SUBMITTED` |

`manual_complete` restores the status the attempt *had* — which is why
`attempts.submit_reason` is the input to `applyManualCompletion(from, reason)`
and why `statusForSubmitReason()` exists. An attempt that ran out of time and
then needed marking must still read as auto-submitted afterwards; collapsing both
back to `SUBMITTED` would erase, for every essay paper, the one fact an appeal
turns on.

Pass 5's lesson — "No new attempt STATUS" — was weighed and deliberately
overruled here, for a reason the pass records. Paused and suspended are
*situations within* a lifecycle whose end state is unchanged, so they rode on
existing statuses plus a column. Awaiting marking is a genuinely new terminal
state: it is the one state in which an attempt is finished, correct, and has no
score. Encoding it as `SUBMITTED` + `pending_manual > 0` would have put that
predicate into every policy, sweeper and query that Pass 5's note was trying to
protect — the opposite of what the note is for. The audit that followed is §3.1.

### 3.1 What every pre-existing predicate had to decide

| thing, and the pass it came from | decision |
|---|---|
| `app.attempt_is_live` (3) | `NEEDS_MANUAL` is **not** live — a candidate writes nothing more |
| `app.reject_write_after_finalize` (3) | fires for `NEEDS_MANUAL` too, with the artifact cascade exemption of Pass 4 §18 preserved |
| `finalize_attempt()` idempotency (3) | an attempt already in `NEEDS_MANUAL` returns `alreadyFinal: true`; a second submit cannot reset it to `SUBMITTED` and lose the queue |
| the auto-submit sweeper's `due_attempts()` (3) | excludes it — it is finalised |
| `attempts_finalised_shape` (new, 0011 §2) | `NEEDS_MANUAL` requires `submitted_at` and a `submit_reason`, exactly like the other two terminal statuses |
| `get_attempt_review()`'s four gates (4) | a fifth was **not** added: "no sitting still open" already covers it, because an unreleased result fails the release gate first |
| `results_select_own` (4) | unchanged, and that is the point — there is no result row to select (§5.2) |
| the release sweeper (4) | now reads `attempts_ready_for_result()`, which excludes anything with pending marks |
| `app.is_delivery_staff()` (5) | `grader` is **not** in it (§6.1) |
| `app.can_invigilate_attempt()` (5) | unchanged; marking is not invigilation |
| the reopen path (5) | reopening a marked attempt discards its marks along with its grades — a reopened paper is re-sat, so it is re-marked |

---

## 4. Migration 0011

2,532 lines forward, 620 back. Four new tables, one new column, one bucket,
twenty-three functions (nine re-emitted from earlier passes because the new
status or the new argument list changed their bodies).

### 4.1 `question_versions.rubric_jsonb` — protected the Pass 1 way

The rubric is authoring-side knowledge. A candidate must not read "4 marks for
naming the device clock" during the exam, so the column is protected exactly as
`answer_key_jsonb` is: `authenticated` has the column named in its `INSERT` grant
and **no** `SELECT` grant on it, so `select('*')` on `question_versions` is
refused by Postgres itself. The only read path is
`public.get_question_rubric()`, SECURITY DEFINER, which checks that the caller
may mark the schedule the question was sat under.

A `question_versions_rubric_shape` trigger validates the structure, because
`question_versions` is append-only and a malformed rubric could never be fixed in
place.

### 4.2 `answer_artifacts`

One row per uploaded file: the attempt item it belongs to, the storage key, the
sniffed mime, the byte count, the capture **method** (`upload` · `camera` ·
`phone`), the scan verdict, and `created_at`. There is no `user_id`: the owner is
whoever owns the attempt the item hangs off, and storing it twice would be a
second thing to keep in step.

`app.guard_answer_artifact()` enforces what a pure function cannot:

* an artifact may only be attached to an attempt item of a **live** attempt;
* the response referencing an artifact id must be a response **for that same
  attempt item** — this is the check §2.3 defers to the database, and it is what
  stops one candidate citing another's photograph;
* a finalised attempt's artifacts cannot be added to, replaced or detached, but
  **can** be deleted by a cascade from the attempt (Pass 4 §18, applied
  preemptively again).

### 4.3 `grading_tasks` and `grader_marks`

`grading_tasks` is the queue: one row per manual item, carrying the schedule, the
attempt item, the question version, the marks available, the number of marks
required, and a soft claim (`claimed_by`, `claimed_at`). **It has no `user_id`
and no candidate column of any kind** — see §6.1.

`grader_marks` holds each independent mark: the grader, the score, optional
per-criterion awards, optional feedback, and `created_at`. Marks are never
updated; a reconciliation is a new row with `is_reconciliation = true`.

### 4.4 `capture_tokens`

A token row holds `token_hash` (sha256), the attempt item, `expires_at`,
`consumed_at`, and the issuing attempt. **The plaintext is generated in Node and
never sent to the database** — `issueCaptureToken` hashes it first and returns
the plaintext only in the HTTP response that renders the QR. A dump of this table
does not yield a usable capability.

### 4.5 The private bucket

`answer-artifacts`, `public = false`, **no storage policy at all**. Not a
restrictive policy — none, so no session can read, write or list it. Bytes move
only through `lib/services/artifacts`, with the service-role client, after the
caller's own client has established through RLS that they may. Candidate uploads
and grader reads both end at a server-minted signed URL with a short expiry.

The rollback leaves the bucket in place: `storage.protect_delete()` refuses to
drop a non-empty one, and an unmarked candidate's photographs are not something a
schema rollback should destroy.

---

## 5. Submit → queue → mark → release

### 5.1 The split that keeps a human mark safe

`gradeAttempt` returns its items in three groups, and `gradeAttemptById` passes
them to three different parameters:

```ts
const marks   = grade.items.filter((item) => !item.pending && !item.manual);
const pending = grade.items.filter((item) => item.pending);
```

* `marks` → `p_items`, upserted into `grades` with `auto = true`.
* `pending` → `p_pending`, which `apply_attempt_grade()` turns into
  `grading_tasks` rows and which puts the attempt into `NEEDS_MANUAL`.
* Manual items that are **already marked** are in neither. Their scores still
  reach the total via `p_result`, but they are never re-written — a recompute,
  a sweeper pass or a deliberate re-grade cannot clobber a human's mark with
  `auto = true` and no `grader_id`. (This was found by `grades_grader_shape`
  rejecting exactly that write, which is the constraint doing its job.)

`apply_attempt_grade()` is idempotent in the Pass 4 sense: it recomputes, never
accumulates.

### 5.2 A partial total never exists

The release rule is enforced in three places, and the innermost one is a
**schema** fact rather than a policy:

1. `gradeAttemptById` passes `p_release: decision.release && grade.complete`.
2. `apply_attempt_grade()` **writes no `results` row at all** while any mark is
   pending — not an unreleased one, not a zero one.
3. `results_select_own` (Pass 4) requires `released_at is not null`.

Point 2 is the one that matters. A held-but-existing result row is a row someone
can later release by hand, by sweeper or by bug, and it would carry a total
missing every essay. The correct representation of "we do not know the score
yet" is the absence of a score.

The release decision itself is unchanged Pass 4 policy — `immediate`,
`on_schedule_close`, `manual` all behave as they did. Pass 8 only adds the
precondition.

### 5.3 The worker

| queue / sweeper | what changed |
|---|---|
| `attempt.grade` | logs `awaitingManual`; an attempt that enters `NEEDS_MANUAL` is not an error |
| `artifact.scan` (new) | concurrency 2, plus a `pending_artifact_scans()` sweeper — a scan the queue lost must still happen |
| `results.release` | reads `attempts_ready_for_result()` |
| the mark path | `recordMark`'s `onAttemptComplete` callback enqueues the re-grade with `replace: true` (Pass 5's lesson, which bit a third time: `grade-<attemptId>` already existing made the completing mark a no-op) |

The AV scan is behind a provider abstraction, `ARTIFACT_SCANNER=local|clamav|none`,
defaulting to `local`. The local inspector verifies the magic bytes against the
declared mime, refuses anything that is not actually the type it claims, caps
size, and rejects archives and SVG. Its header says plainly that it **is not
antivirus** — it is a content-type gate, and a deployment handling untrusted
files should point `ARTIFACT_SCANNER` at a real clamd. Pretending otherwise is
the inert-security-option mistake Pass 6 recorded.

---

## 6. The grader workflow

### 6.1 Blind marking is schema-shaped, not screen-shaped

"The grader does not see candidate identity" is implemented by the grader having
**no way to learn it**:

* `grading_tasks` carries no candidate column, so the queue cannot leak one.
* `grader` is absent from `app.is_delivery_staff()`, so it has no `SELECT` on
  `attempts` — the table holding `user_id` — and no RLS path to it.
* `get_grading_item()` returns the response, the artifacts, the marks available
  and the rubric. It does not select `attempts.user_id` at all, so there is
  nothing for a careless `select('*')` to pick up later.

This was the alternative to a `blindMarking` flag that hides a name a query still
returns. The flag exists (`settings_jsonb.grading.blindMarking`, default `true`)
and governs what a *delivery-staff* marker — an examiner, who legitimately can
read `attempts` — is shown. For the `grader` role the answer does not depend on a
setting.

### 6.2 Double marking

Off by default: `DEFAULT_DOUBLE_MARKING = { enabled: false, requiredMarks: 1,
toleranceMarks: 0, resolution: 'average' }`, configurable per exam under
`settings_jsonb.grading`.

`reconcileMarks` is pure and returns one of four states:

| state | meaning |
|---|---|
| `awaiting_marks` | fewer distinct markers than required |
| `agreed` | enough marks, spread within tolerance → resolved by `resolution` |
| `disagreement` | enough marks, spread outside tolerance → a third marker is needed |
| `reconciled` | a reconciliation mark exists and **wins outright** |

It counts **distinct** markers, so one grader cannot satisfy a two-marker
requirement by marking twice. `app.can_record_mark()` and
`app.can_reconcile_mark()` are separate predicates for the same reason an
invigilator and a reviewer were separated in Pass 5: resolving a disagreement is
a different authority from creating one.

### 6.3 The screens

`/examiner/grading` lists pending items across the schedules the signed-in user
may mark; opening one claims it softly (a claim is advisory, so a grader who
closes the tab does not strand the item) and shows the response, the artifacts as
signed-URL figures, and the rubric as a per-criterion mark entry with a running
total. A mark is either a direct score **or** a complete set of criterion awards,
never both and never a partial set — `RecordMarkInput` enforces the exclusivity
in Zod and `scoreFromRubric` treats a missing criterion as an error, not a zero.

---

## 7. The QR hand-off (§15.2), end to end

1. The runner `POST`s `…/items/:itemId/capture-token`. The server mints 32 random
   bytes (43 base64url characters), stores **only** the sha256, and returns the
   plaintext plus a URL.
2. The runner renders it as an inline-SVG QR (`qrcode-generator`, rendered by our
   own component — no image host, no runtime fetch) with the short code beside it,
   for a phone that cannot scan.
3. The phone opens `/capture/:token`. That page is deliberately **outside** the
   `(student)` route group, because that group's layout calls `requireGroup` and
   the phone has no session. The page is the capability.
4. The phone uploads to `/api/v1/capture/:token/upload`. The server resolves the
   hash, checks expiry and prior consumption, inspects the bytes, stores them,
   **then** consumes the token, then records the artifact.
5. The runner's poll picks the new artifact up.

The token grants exactly one thing: upload one artifact to one attempt item. It
carries no session, cannot read the item, cannot read the response, cannot read
the exam, cannot list the bucket, and cannot be presented twice.

Consumption happens **after** a successful store, not before, so a dropped
connection mid-upload leaves the capability usable; it is single-use against
replay, not against bad reception. The expiry is short and configurable, and the
E2E spec re-visits the URL after use to assert the refusal.

### 7.1 The base-URL defect the E2E run found

The QR first encoded `http://0.0.0.0:3100` — a standalone Node server binds
`0.0.0.0`, so `new URL(request.url).origin` is a URL no phone on earth can open.
The route now resolves its public origin from a chain, most trustworthy first:
`APP_BASE_URL` → `x-forwarded-proto`/`x-forwarded-host` → `Host` → the request
URL, with the request URL last precisely because it is the one that is wrong in
production. Found by the spec's phone context failing with `ERR_ADDRESS_INVALID`,
which is the value of doing the round trip for real rather than asserting a QR
element is present.

---

## 8. Defects found and fixed in existing code

### 8.1 `saveResponse` flattened five refusals into one sentence

Every `42501` from `save_response()` was reported to the candidate as *"This
attempt was already submitted"*. Five distinct refusals reach that branch — not
your attempt, already submitted, paused, another session is active, and now an
artifact id that is not yours — and four of them were being described as the
fifth. Pass 5's own note says "refusal order is part of the message"; the message
was then being discarded.

It surfaced when Pass 8's new artifact-ownership refusal appeared on a *live*
attempt as "already submitted", which is not merely unhelpful but false. The
branch now passes the database's own message through, with status 423.

### 8.2 A placeholder a later pass overtook

Five test files used the string `'essay'` as their example of an *unknown*
question type. When essay became real, those tests stopped testing anything —
silently, while still passing. They now use `'not_a_type'`, with a comment saying
why: a placeholder chosen from the roadmap is a test with an expiry date on it.

### 8.3 A circular import that broke every route

`lib/contracts/questions.ts` → `grading.ts` → `questions.ts` produced
`ReferenceError: Cannot access 'G' before initialization` at build time, failing
every page. The rubric schema moved to its own leaf module,
`lib/contracts/rubric.ts`.

### 8.4 An overload where a replacement was intended

Re-emitting `save_response()` with a ninth parameter created a **second**
function rather than replacing the first, and Supabase's default privileges made
the new one anon-callable. `create or replace` matches on the argument list;
adding or removing a parameter is a new function, not a new body. The
anon-callability probe is what caught it, having counted 1 where it must count 0.

### 8.5 The camera preview raced its own element

The first `CameraCapture` attached the stream inside a `requestAnimationFrame`
after `getUserMedia` resolved, which races the render that creates the `<video>`:
under load the frame fired before the element existed and the preview stayed
blank with no error anywhere. The stream now lives in state and is attached by an
effect keyed to it, so React guarantees the ref is populated; readiness comes
from `loadedmetadata`/`canplay` and gates the shutter button. It failed only in
the full suite and passed when run alone — the shape of a real race, not a slow
machine.

---

## 9. Security patterns carried forward

| rule | how Pass 8 honours it |
|---|---|
| no `current_user` in a DEFINER | none of the twenty-three uses it; the static guard over the applied schema would fail |
| BOTH revokes on every new public function | 0011 §18 does `revoke all … from public, anon` for each, then grants narrowly |
| no new anon-callable surface | `has_function_privilege('anon', …)` count is **0** against the freshly-migrated database. The capture routes are anon-reachable *by design*; they are HTTP routes bearing a capability, not grants — they call DEFINER functions granted to `service_role` only |
| the QR token grants nothing beyond its one attempt item | §7 |
| Zod on every input | `RecordMarkInput`, `IssueCaptureTokenInput`, `UploadArtifactInput`, `GradingQueueQuery`, `RubricInput`, the widened `QuestionDefinitionInput` and `ResponseValue` |
| pure scoring / rubric aggregation only in `lib/engine` | `lib/engine/grading/rubric.ts` — `scoreFromRubric`, `reconcileMarks`, `resolveDoubleMarking`; the purity guard covers them |
| no business logic in components | `marking-screen.tsx` renders a rubric and POSTs awards; every total it shows came back from the server |
| service-role only where RLS must be bypassed | the bucket, the scan sweeper, `suspend`-style system calls. A mark is recorded with the **grader's own** client, so RLS decides who may mark |
| no unqualified DML in `authenticated` SQL | `npm run lint:sql` green |
| append-only `audit_log` on every grade and release | `grading.mark`, `grading.reconcile`, `grading.claim`, `artifact.attach`, `artifact.detach`, `capture.issue`, `capture.consume`, plus the existing `result.release` — each written inside the transaction that performs the act |

---

## 10. Migration 0011, both directions

Applied, rolled back and re-applied against a clean eleven-migration chain:

```
Applying migration 0001_init.sql … 0011_manual_grading.sql
✓ Rolled back 0011. Re-apply with: npm run db:migrate
Applying migration 0011_manual_grading.sql
```

The rollback restored the 5-argument `apply_attempt_grade`, the Pass 3
`attempts_status_check`, and the earlier bodies of all nine re-emitted functions;
it dropped `rubric_jsonb` and the four new tables. After re-applying,
`anon_callable = 0`.

**The rollback refuses rather than destroys.** A pre-flight `DO` block stops with
an explanation if any manual question has been authored or any attempt is in
`NEEDS_MANUAL`, because narrowing the status check and the type check would
otherwise either fail opaquely or require deleting a candidate's unmarked paper.
The bucket is left in place (§4.5). `database.types.ts` regenerated.

---

## 11. Exit checks

| check | result |
|---|---|
| author an essay, a file-upload and a photo-answer question | the composer with its rubric editor, and `POST /api/v1/banks/:id/questions`; the E2E fixture authors all three |
| a student answers all three | `tests/e2e/manual-grading.spec.ts` — essay typed with a live word count, a PDF file answer, photographs |
| a photo via file upload | ✓ |
| a photo via in-browser camera | ✓ — Chromium's fake device, with `videoWidth > 0` before the shutter and a real JPEG drawn from the stream, sniffed and stored by the server like any other |
| a photo via the real QR-to-phone round trip | ✓ — a second, cookie-less browser context opens the URL the QR encodes, uploads, and the runner picks the artifact up |
| the token is signed, bound and expiring | hashed at rest, single-purpose, attempt-item-scoped; the spec re-visits after use and asserts the refusal |
| submit → auto graded, manual queued, attempt `NEEDS_MANUAL` | ✓ — 3 `grading_tasks` rows and **no** `results` row |
| a grader grades blind via the rubric | ✓ — signed in as the seeded `grader`, per-criterion awards, no candidate identity anywhere in the payload |
| the result combines auto + manual and releases per policy | ✓ — asserted as a relationship: the released total equals the sum of the `grades` rows |
| the student sees the combined result | ✓ |
| a grader cannot reach artifacts outside the grading path | §4.5, §6.1; the integration suite attempts direct bucket access and an unauthorised `get_grading_item` |
| the QR token can't be reused or widened | §7; integration asserts re-use, expiry, and a token used against a *different* attempt item |
| anon-callability guard green | static guard + live probe + a `has_function_privilege` count of 0 |
| `npm run verify` green | typecheck · lint · lint:sql · 1,808 tests (50 files) · build |
| migration proven both directions | §10 |

Playwright: **19 passed** — the Pass 8 spec plus every scenario from Passes 3–7,
so nothing regressed.

---

## 12. What this pass does not do

* **No rich-text essay editor.** The answer is a plain `<textarea>` with a word
  count. §13's DOMPurify-sanitised renderer is still outstanding, and until it
  exists, storing candidate HTML would be storing something we cannot safely show
  a marker.
* **The local scanner is not antivirus.** §5.3 says so in the code as well. A
  deployment accepting files from an untrusted network should set
  `ARTIFACT_SCANNER=clamav`.
* **No annotation of a candidate's artifact.** A marker sees the photograph and
  enters marks; they cannot draw on it. That is a real marking affordance and a
  real pass of its own.
* **No third-marker *routing*.** `disagreement` is computed, surfaced, and
  requires `can_reconcile_mark`, but nothing assigns a specific person — there is
  no marker-allocation model in this spec.
* **No bulk or offline marking.** One item at a time, in the browser. A
  downloadable batch is a different security problem (it takes artifacts out of
  the grading path, which §6.1 exists to prevent).
* **Marks are not versioned beyond append.** A correction is a reconciliation
  row, matching Pass 4's "a correction is a re-mark, not a retraction".
