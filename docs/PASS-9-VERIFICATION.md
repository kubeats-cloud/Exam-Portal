# Pass 9 — Proctoring + identity capture · verification

Built to `docs/BUILD-SPEC.md` §15.1, on top of Pass 8.

> **Start-of-exam identity check (per-exam toggle):** before the timer starts, the
> student (a) uploads a photo of their **ID card** and (b) has a **face photo
> captured via webcam**. Both stored in Supabase Storage (signed URLs), linked to
> the attempt, shown on the invigilator dashboard for manual verification.
> Requires explicit consent copy; minimal data, short retention, reviewer-only
> access (DPDP Act 2023).
>
> **Live/remote proctoring (separate switchable module):** periodic webcam
> snapshots during the exam, surfaced to the invigilator/review queue. Snapshots,
> not continuous video; no face-geometry/biometric processing by default.

---

## 0. The one-sentence summary

A per-exam identity check that the server will not start a timer without, a
separately switchable series of periodic stills, both gated behind a consent
screen with a working non-camera alternative, all stored in a bucket no session
can reach, visible only to the people who invigilate or review the sitting, and
destroyed on a schedule the exam itself sets — with **no processing of any image,
of any kind, anywhere in the pass**.

---

## 1. What was built

| Layer | What |
| --- | --- |
| `supabase/migrations/0012_proctoring_identity.sql` | `media_assets` gains `kind`/`bucket`/`attempt_id` and loses content addressing for captures; the private `proctor-captures` bucket; `attempt_identity`; `storage_purge_queue` + its tombstone trigger; 8 new integrity-event types; 4 new invigilator actions; 11 RPCs; the identity gate inside `start_attempt()` |
| `supabase/migrations/rollback/0012_…down.sql` | Reverses all of it, refusing while a capture still exists |
| `lib/engine/proctoring/` | `ProctoringSettings` + resolution, `identityGate()`, `captureAccepted()`, `snapshotPlan()`, `snapshotCapFor()`, retention maths — pure, 70 unit tests |
| `lib/contracts/proctoring.ts` | The Zod surface, the byte sniffer, the fixed per-kind descriptions |
| `lib/services/proctoring/` | Byte inspection, the two Storage clients, the ten service functions |
| `app/api/v1/attempts/[id]/identity/{consent,captures,verify,bypass}` | Consent, capture, the invigilator's verdict, the waiver |
| `app/api/v1/attempts/[id]/snapshots`, `…/captures`, `…/captures/[id]`, `…/captures/purge` | The still, the timeline, one image, the erasure |
| `app/(student)/exam/[attemptId]/identity-check.tsx` + `use-proctoring.ts` | The consent screen, the capture screen, the decline route, the snapshot loop |
| `app/_components/camera-capture.tsx` | Pass 8's camera, lifted out and shared |
| `app/(invigilator)/invigilator/attempts/[attemptId]/` | The per-attempt panel: captures, verify/reject/waive, the snapshot timeline with flags |
| `worker/processors/proctor-retention.ts` | The retention sweep and the tombstone drain |
| `tests/` | 70 engine unit tests, 22 contract unit tests, 28 integration tests, 2 E2E specs |

---

## 2. The decisions, and why

### 2.1 `media_assets` holds captures — but not the way it holds figures

§15.1 names `media_assets` for the snapshots, so this extends that table rather
than adding a rival. Three columns make a row say which it is (`kind`, `bucket`,
`attempt_id`), and `media_assets_kind_shape` makes it say so **wholly** — a
`kind = 'question'` row with an `attempt_id`, or a capture in the question
bucket, is refused.

The important part is what was **withdrawn**. Pass 7's `unique (org_id, sha256)`
makes the same picture one row with one description, which is exactly right for a
figure an examiner uploads twice. Applied to candidate photographs it is a
**disclosure**: two candidates whose webcams produce identical bytes — a covered
lens, a dark room, a failed capture that writes a uniform frame — would collide,
and the second upload would either fail or silently attach the first candidate's
image to the second candidate's attempt. Either outcome is a privacy incident and
the second one would put the wrong person's face in front of an invigilator. So
the uniqueness became a **partial index over question media only**, and
`tests/integration/proctoring.test.ts` §6 inserts two captures with one sha256
across two candidates to prove it.

### 2.2 Consent is a precondition, not a screen

Every write path to a capture checks `attempt_identity.consent = 'consented'`
first — the identity photographs **and** the stills, in `lib/engine`'s
`captureAccepted()`, in `attach_identity_capture()`, and in
`record_proctor_snapshot()`. A candidate who declined, or who has not been asked,
has no accepted capture kind at all, so "never silently capture on decline" is the
absence of a reachable code path rather than the behaviour of a screen. The
integration suite asserts it by trying **every kind, after a decline**, and then
checking the bucket prefix is empty.

The hook adds one more layer for a reason worth stating: a *waived* decliner (an
invigilator let them sit it in the lab) would otherwise have `getUserMedia` called
every interval for three hours and be refused server-side each time. The right
place for "never capture without consent" is as close to the camera as it gets.

### 2.3 The gate holds the timer; the verdict does not

`identityGate()` is the single definition, restated in SQL by
`app.identity_gate_satisfied()` because §5 requires a boundary to exist in more
than one layer. Its order is the design:

1. **a waiver beats everything, including a rejection** — an invigilator standing
   next to the candidate has better evidence than a photograph, and a waiver
   overridden by a stale verdict would mean the humane path is the one that does
   not work;
2. **a decline is reported before the missing photographs** — re-prompting
   somebody who declined is how a "working alternative" becomes a loop;
3. **a rejection is last**, because there is nothing to reject before the
   captures exist.

`verified` is deliberately **not** required to start. §15.1 puts verification on
the dashboard "for manual verification" — a human looking at a photograph, on
their clock. Holding six hundred candidates at a consent screen until somebody
clicks Verify would turn a safeguard into an outage. Capture gates the start; a
**rejection** stops the paper.

### 2.4 Snapshots, not video — enforced by arithmetic as well as by intent

`MIN_SNAPSHOT_INTERVAL_SEC = 60` is refused at publish with a message that says
why: "a shorter interval is continuous recording with extra steps, which §15.1
rules out". And `snapshotCapFor()` derives a hard ceiling from the paper's own
length, so "we only ever hold at most N images of you" is a sentence the consent
screen can make because a `count(*)` in the inserting transaction makes it true.

Both policy numbers are the **engine's** and are applied by **Postgres** — the
Pass 3 shape, where `start_attempt` is handed an allowance rather than a deadline.
A check in Node cannot stop two tabs uploading simultaneously; a check against
`max(created_at)` in the inserting transaction can.

### 2.5 Snapshots require the identity check, and that is not a coupling

The two switches are independent everywhere else. They are joined at exactly one
point: `validateProctoringSettings()` refuses `live_snapshots` without
`identity_check`, because the identity-check screen is **the only place this
system asks**. Photographing somebody who was never asked is not an option the
system offers. `resolveProctoring()` neutralises the combination as well, so a
hand-edited row or a restored backup cannot express it either.

### 2.6 An erasure cannot leave bytes behind

Destroying a capture is two operations that cannot be one transaction: the row
(Postgres) and the object (an HTTP call to Storage). There are two ways a capture
row goes away and only one of them is a function we wrote — the other is the
**cascade** from `attempts`, `schedules` or `orgs`, which nothing in application
code can intercept.

So both are funnelled through a `BEFORE DELETE` trigger that tombstones the
storage key, and the worker drains the queue. The trigger **inserts** and never
raises, because Pass 4 §18 and Pass 5 both established that a DELETE trigger which
aborts makes the whole tree undeletable. A failed removal stays queued with its
reason rather than being marked done: a bucket that is briefly unreachable must
not quietly become a bucket of kept faces.

The integration suite proves the cascade case explicitly — it deletes an
**attempt** with the service client, with no service function involved, and
asserts the tombstone appeared and the object is then gone.

### 2.7 Retention is per capture, not per attempt

The first draft selected attempts whose captures were *all* expired. That
over-retains: a reopened sitting (Pass 5) takes fresh stills days after the
original ones, which would hold the first photograph back until the last aged out.
Retention is a promise about an **image** — `captureExpiresAtMs()` measures from
when it was taken — so the sweeper honours it image by image.

### 2.8 No biometric processing, stated as an absence

There is no face geometry, no template, no comparison, no score and no
third-party call anywhere in this pass. The service reads the first twelve bytes
of an upload to decide its mime and nothing else. This is written into the module
headers in those words, so that a reader auditing for it finds that **there is no
such code path to audit** rather than having to satisfy themselves about one.

### 2.9 Alt text: the one place the author is the server

Pass 7 made `media_assets.alt_text` required at four layers because a blind
candidate sitting an unreadable paper is discovered on exam day. A capture is the
one case with no author to write one — there is no examiner, and the readers are
the candidate themselves and a reviewer. So the **server** writes a true, fixed
sentence per kind (`PROCTOR_ALT_TEXT`), which describes what the photograph *is*
and never what is in it: describing the content would mean looking at the face.

---

## 3. Defects closed in this pass

Three, all found by writing the tests rather than by reading the code.

### 3.1 `settings_jsonb.grading` was silently stripped — a Pass 8 defect

`ExamSettingsInput` is a plain `z.object()`, which **strips unknown keys**.
Pass 8's `grading` block was never added to it, so an examiner who switched on
double marking in the builder had it discarded on the way to the database, and
`resolveDoubleMarking()` then read the absence as "off". The engine, the queue,
`grading_tasks.required_marks` and the reconciliation RPCs were all correct; the
setting simply never arrived.

Found because Pass 9's `proctoring` block vanished the same way — the second
instance is what identified the first. Both are now declared in the schema and in
`ExamSettings`, as `Loose<T>` (every key optional, explicit `undefined`
permitted), because what is stored is whatever an author supplied and the engine's
resolvers fill the gaps.

### 3.2 The invigilator's live board showed the wrong integrity policy — a Pass 5 defect

`loadLiveBoard()` read `exam_versions.settings_jsonb` with the **caller's**
client. But `exam_versions_select` is `app.can_read_exam()`, which admits the
exam's owner, org admins and reviewers — **and not invigilators**. So that read
returned nothing for the very role the board exists for, the service fell back to
`resolveIntegrity(undefined, undefined)`, and every invigilator has been shown
"tier T0 · 3 warnings allowed" whatever the exam actually said. The exam title
came back blank for the same reason.

It survived three passes because those defaults look plausible. Pass 9 caught it
immediately, because "identity check off" on an exam that has one does not.

Fixed with `public.schedule_delivery_policy()`, which returns the four things a
board needs to anybody who may watch the sitting. Widening `can_read_exam()`
instead would have handed invigilators the draft papers, the section structure
and the pool filters as well.

### 3.3 `start_attempt()` did not know about `NEEDS_MANUAL` — a Pass 8 carry-over

Pass 8 added the status and re-emitted every predicate that asked "is this
finalised?" — but not `start_attempt()`, which lists the finalised statuses
inline. A `NEEDS_MANUAL` attempt therefore fell through to the window checks and
failed on `update … where status = 'PRECREATED'` with "it changed concurrently",
which is true of nothing. 0012 re-emits the function with `NEEDS_MANUAL` in the
already-submitted branch; the rollback keeps it, because the defect belongs to
neither migration.

---

## 4. Exit checks

| Check | Where | Result |
| --- | --- | --- |
| With proctoring on, a student hits the consent screen | `tests/e2e/proctoring.spec.ts` | ✅ |
| …consents, uploads an ID, has a face photo captured | same, through a real fake camera | ✅ |
| …and the timer starts only then | `identity-continue` disabled until both land; `question` hidden before | ✅ |
| Periodic snapshots are taken during the exam | the chip reaches 1; `integrity_events(type='proctor_snapshot')` carries the capture id | ✅ |
| The invigilator verifies identity | panel → Confirm → `invigilator_actions` + `audit_log` + timeline | ✅ |
| …and reviews the snapshot timeline with flags | `snapshot-timeline`, `naturalWidth > 0` on every image | ✅ |
| A decline routes to the alternative with no capture | E2E + integration: every kind refused, bucket prefix empty | ✅ |
| Captures are private and attempt-scoped | integration §3: another candidate gets 403 on read and on sign; `media_assets` select returns `[]` even for the owner | ✅ |
| A candidate can enumerate no one else's | no SELECT policy on a capture row for any session | ✅ |
| The retention/erasure path purges them | integration §5: deliberate purge, retention sweep, and the CASCADE case | ✅ |
| `npm run verify` green | typecheck · lint · 1937 tests · build | ✅ |
| Migration proven both directions | `npm run db:rollback` → `db:migrate`, plus a full `db:reset` | ✅ |
| Anon-callability guard green | static guard + live probe: `has_function_privilege('anon', …)` = **0** over all of `public` | ✅ |

### The security patterns, carried forward

- Every new `SECURITY DEFINER` function authorises with `app.is_system_caller()`
  or an explicit role predicate. No `current_user` anywhere (static guard).
- Every new function has **both** revokes — `from public, anon` — and the live
  probe confirms zero anon-callable functions in `public`.
- `purge_expired_captures`, `claim_storage_purge` and `complete_storage_purge`
  are additionally revoked from `authenticated`: retention must not be
  triggerable *or suppressible* with anybody's session credentials.
- No unqualified DML (`npm run lint:sql`).
- `audit_log` on consent, decline, capture, verification, waiver and purge.
- Service-role client in exactly two places, both bucket operations the bucket's
  absent policy makes unavoidable.

---

## 5. Reach, in one line per actor

| Actor | Can |
| --- | --- |
| candidate | read and replace **their own** captures, through attempt-scoped functions |
| invigilator | see the captures of a sitting they may invigilate; verify, reject, waive |
| reviewer | see the same captures; **not** judge them (Pass 5's watching-vs-acting line) |
| examiner | the same as a reviewer for their own exam's sittings |
| grader | **nothing** — `grading_tasks` carries no candidate id and a face would undo blind marking in one click |
| org admin | all of the above, plus the erasure |
| worker | the retention sweep and the tombstone drain, and nothing else |
| anon | nothing. No function in `public` is anon-callable |

---

## 6. Still out of scope

§14's remaining phases are unchanged: SEB lockdown, Judge0, SSO, QTI and
third-party proctoring providers. §15.1's "provider-plugin shaped (Open edX
pattern)" is honoured by the shape rather than by a plugin interface — the whole
module is two booleans on a frozen exam version, so a deployment, a jurisdiction
or a single exam turns it off completely, which is what that sentence is for.
A future provider integration would add a capture SOURCE; everything downstream
of the bucket — the reach predicates, the timeline, the retention path — already
exists and is what such a provider would otherwise have had to be trusted with.
