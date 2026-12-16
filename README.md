# Exam Portal

Server-authoritative online examination platform. The server owns exam time,
paper composition, answer keys and scoring; the browser is a thin, resilient
terminal.

Built to [`docs/BUILD-SPEC.md`](docs/BUILD-SPEC.md), in passes.
**Passes 0–3 are complete** — see [what is built](#what-is-built) below.

## Stack

| Piece | Choice | Why |
| --- | --- | --- |
| App | Next.js 16 (App Router), TypeScript strict | All four UIs plus the write-light student API |
| Host | Always-on Node (Railway / Fly.io / Render / VPS) | Grading, import and PDF work exceeds a per-request CPU ceiling — explicitly **not** Cloudflare Workers |
| Worker | Separate Node process, BullMQ | Pre-create, auto-submit, grading, PDF + email, imports |
| Data | Supabase — PostgreSQL with RLS, Auth, Storage | Row Level Security is the authorisation boundary |
| Queue | Redis (Upstash or self-hosted) | Delayed jobs for timed auto-submit |

## Quick start

Requires Node 22+ and Docker.

```bash
npm install
npm run db:start                 # starts local Supabase; prints URL + keys
cp .env.example .env.local       # paste the printed anon + service-role keys
npm run db:seed                  # demo org, one user per role
npm run dev                      # http://localhost:3000
```

In a second terminal:

```bash
npm run worker:dev
```

### Demo credentials

Password for all six: `DemoExam2026` (override with `SEED_PASSWORD`).

| Role | Email | Lands on |
| --- | --- | --- |
| `super_admin` | `superadmin@demo.exam-portal.test` | `/admin` |
| `org_admin` | `admin@demo.exam-portal.test` | `/admin` |
| `examiner` | `examiner@demo.exam-portal.test` | `/examiner` |
| `reviewer` | `reviewer@demo.exam-portal.test` | `/examiner` (read-only) |
| `invigilator` | `invigilator@demo.exam-portal.test` | `/invigilator` |
| `student` | `student@demo.exam-portal.test` | `/student` |

## Verifying

```bash
npm run verify             # typecheck · lint · test · build — the gate for every pass
npm run test:integration   # RLS, append-only audit log, answer-key confidentiality, import
npm run smoke:login        # Pass 0 exit check against a running app
npm run smoke:import       # Pass 1 exit check against a running app
npm run smoke:exam         # Pass 2 exit check against a running app
npm run test:e2e           # Pass 3 + 4 exit checks: offline-drop, timeout, and the
                           # full results pilot (Playwright)
npm run load:prepare       # seed 1,200 candidates for the load test
npm run load:run           # synchronized start at 2x peak (k6, via Docker)
```

`npm run lint` includes `lint:sql`, which fails on any unqualified
`DELETE`/`UPDATE` in `supabase/` — the rule that `safeupdate` enforces at runtime.

## Database

```bash
npm run db:migrate    # apply pending migrations
npm run db:rollback   # undo the latest (supabase/migrations/rollback/*.down.sql)
npm run db:types      # regenerate lib/db/database.types.ts — after EVERY migration
```

Every migration ships a matching rollback in `supabase/migrations/rollback/`, and
both directions are exercised locally before merge. `npm run db:rollback -- 0001`
targets a specific version. Both migrations have been applied → rolled back →
re-applied on local Supabase, individually and as a chain, with the integration
suite passing on every forward run.

Regenerate `lib/db/database.types.ts` after **every** migration — the types are
generated from the live schema, never hand-written.

## Docker

```bash
docker build -f docker/Dockerfile.app \
  --build-arg NEXT_PUBLIC_SUPABASE_URL=... \
  --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY=... \
  -t exam-portal-app .

docker build -f docker/Dockerfile.worker -t exam-portal-worker .

# app + worker + Redis together (Supabase stays on the host via npm run db:start)
docker compose -f docker/docker-compose.yml up --build
```

The service-role key is never baked into an image; it is injected at run time and
only where an RLS bypass is deliberate.

## What is built

### Pass 0 — Foundations

- Next.js app + separate `worker/` entrypoint in one repo, TypeScript strict.
- `supabase/migrations/0001_init.sql`: `orgs`, `profiles`, `roles`, `user_roles`,
  `cohorts`, `cohort_members`, append-only `audit_log` — RLS enabled on all seven,
  22 policies, plus a forward/rollback pair.
- Supabase Auth with email + password, and role-gated route groups
  `(admin) (examiner) (invigilator) (student)`.
- `lib/engine/` and `lib/contracts/` as test-ready modules, with a purity guard
  that fails the build if the engine acquires I/O.
- `lib/db/` with isolated anon and service-role clients.
- CI: typecheck · lint · test · build, plus a database job that proves the
  migration round-trip, CodeQL, `npm audit` and both Docker images.
- Seed: one demo org, one user per role, one cohort.

Exit check met: pipeline green, login works for each role, `audit_log` records an
action. See [`docs/PASS-0-VERIFICATION.md`](docs/PASS-0-VERIFICATION.md).

### Pass 1 — Question bank + import

- `supabase/migrations/0002_question_bank.sql`: `question_banks`, `questions`,
  immutable `question_versions`, `media_assets` — RLS on all four, 36 policies
  across the schema, plus a rollback.
- **Answer-key confidentiality by construction.** `authenticated` has `INSERT`
  but no `SELECT` grant on `question_versions.answer_key_jsonb`, so Postgres
  refuses the column — `select('*')` on that table fails for an examiner too. The
  one read path is `public.get_answer_key()`, which checks authoring role *and*
  bank access. A build-time guard fails CI if the column name appears in app code.
- The four MVP `QuestionType` handlers in `lib/engine/question-types/`, pure and
  exhaustively tested: `mcq_single`, `mcq_multi` (all-or-nothing / partial /
  partial-with-penalty), `true_false`, `numeric` (absolute + relative tolerance).
  Pass 7 adds `matching` and `ordering` to the same registry; Pass 8 adds
  `essay`, `file_upload` and `photo_upload`, which return `needs_manual` instead
  of a score.
- XLSX import with a **dry-run preview**: columns matched by header text (never
  by position), per-row validation in three layers (cell → Zod → engine), and a
  commit that writes only when every row is clean.
- Examiner UI: question banks, upload → row-by-row preview with errors → confirm.

Exit check met: a sample bank imports end to end; a malformed sheet is rejected
at dry-run with clear per-row errors and nothing is written; the engine covers
every grading case. See [`docs/PASS-1-VERIFICATION.md`](docs/PASS-1-VERIFICATION.md).

### Pass 2 — Exam builder + scheduling

- `supabase/migrations/0003_import_atomic_reviewer.sql` — two Pass 1 carry-overs:
  the question import is now **atomic** (one SECURITY INVOKER RPC taking JSONB, so
  a failure writes nothing), and the **reviewer** role has org-wide read access
  with every answer-key read audited.
- `supabase/migrations/0004_exam_builder.sql` — `exams`, `exam_versions`,
  `sections`, `section_rules`, `schedules`, `assignments`, `accommodations`.
  18 tables, RLS on all, 66 policies.
- **Publishing freezes a version.** `published_at` is write-once; triggers reject
  any later change to the version, its sections or its rules — `service_role`
  included. Only a published version can be scheduled.
- **Selection is pure and reproducible.** `lib/engine/draw` canonicalises the
  candidate pool, then draws and shuffles from the attempt seed, with a sub-seed
  per decision. The same seed always rebuilds the same paper; the database only
  fetches the pool.
- Builder UI: create an exam, add sections (order, duration, scoring policy incl.
  negative marking), add fixed questions or a "draw N from a pool filtered by
  tags/difficulty/type" rule, see a live publish verdict, preview any
  candidate's paper.
- Scheduling UI: open a window (stored UTC, rendered in the exam's zone), set a
  late-start limit, assign cohorts, set per-candidate time multipliers.

Exit check met: an exam was built from the Pass 1 sample bank with a mix of fixed
and pool-draw sections, published, scheduled and assigned; the draw is
deterministic per seed. See [`docs/PASS-2-VERIFICATION.md`](docs/PASS-2-VERIFICATION.md).

### Pass 3 — Delivery core

The exam-day hot path, server-authoritative throughout.

- `supabase/migrations/0005_delivery_core.sql` — `attempts`, `attempt_items`,
  `responses`, `response_events`. 22 tables, RLS on all, 77 policies.
- `supabase/migrations/0006_audit_log_survives_actor_deletion.sql` — drops the
  `audit_log` and `question_versions` foreign keys to `profiles`. A key's
  `ON DELETE SET NULL` is an UPDATE, which the append-only triggers reject, so no
  audited account could be deleted at all. An audit record outlives the actor.
- **A candidate reads their own attempt and writes their own responses; nothing
  else.** They have no UPDATE grant on `attempts` at all — transitions go through
  `start_attempt()` / `finalize_attempt()`, which check ownership explicitly.
- **Finalisation is enforced twice**: RLS filters the row out of a candidate's
  write, and a trigger rejects it outright — `service_role` included. A
  submitted paper is evidence.
- **Pre-create** at `opens_at − 30min` builds every assigned candidate's paper
  with the pure engine draw, keys stripped, and caches it to Redis. **Start is
  O(1)** — duration, grace and the accommodation multiplier were resolved then,
  so no composition happens on the hot path.
- **Nothing is load-bearing on the queue.** No pre-create → the start endpoint
  builds lazily. No auto-submit job → an interval sweeper finalises from
  `due_attempts()`. A Redis outage degrades exam day; it does not stop it.
- **The runner**: system check → declaration → one question at a time with a
  five-state palette (colour *and* shape), a server-synced timer that never
  reads the device clock, autosave through an **IndexedDB outbox** that survives
  a reload and a network drop, then summary → confirm → receipt.

Exit check met: Playwright proves the offline-drop and timeout scenarios
end to end, and k6 proves the synchronized start at 2× peak. See
[`docs/PASS-3-VERIFICATION.md`](docs/PASS-3-VERIFICATION.md).

### Pass 4 — Grading + results

Marks exist the moment grading finishes. A candidate sees nothing until they are
**released**.

- `supabase/migrations/0007_grading_results.sql` — `grades`, `results`,
  `result_deliveries`, `schedule_analytics`. RLS on all four.
- **Held is an RLS fact, not a UI decision.** `results_select_own` requires
  `released_at is not null`, and the held receipt shape carries no `total` key at
  all — not a null one a client is trusted to hide.
- **Auto-grading** runs in the worker off the `attempt.grade` queue, scoring
  every item with the pure engine against keys read through a
  `service_role`-only function that refuses an unsubmitted attempt. It is
  idempotent because it recomputes a total rather than accumulating one.
- **Release policy** per exam: `after_close` (default), `immediate` or `manual` —
  the spec's `hold_until_close` / `instant` spellings are accepted and
  normalised. Automatic release has a delayed job *and* a sweeper, like
  auto-submit. Release is one-way: a trigger rejects un-releasing, `service_role`
  included.
- **Three delivery channels**: the receipt, a "My Results" portal with the
  section breakdown and an optional answer review, and an email sent by the
  worker through a provider abstraction (local catcher · Resend · SES, the last
  signed with SigV4 in-process and tested against AWS's published vectors).
  A candidate is never emailed twice — the `result_deliveries` claim, not the
  queue, is the guarantee.
- **The answer review is gated four ways**: ownership, release, the exam opting
  in, and *no sitting on the schedule still open*. Releasing a score early is a
  choice; releasing a key early is a leak.
- **Analytics** — score distribution and per-question difficulty — are computed
  by the worker, cached and paginated. The API reads the cache and answers `202`
  on a cold one. Nothing aggregates inside a request.
- **Three inherited defects closed.** `current_user` inside a `SECURITY DEFINER`
  function is the owner, not the caller, and `revoke … from public` does not undo
  Supabase's default grants to `anon` and `authenticated` — between them,
  `finalize_attempt()` was callable anonymously and the answer keys were readable
  by any signed-in user. Separately, a cascade DELETE tripped the finalise guard,
  so an attempt with a single saved answer could never be deleted, nor could its
  schedule, exam or org. See §3 of the verification doc.

Exit check met: a Playwright pilot sits a real exam, the real worker grades it,
the result is held, an examiner releases it, and the score appears on screen, on
the portal and in an email read back off disk — plus a second test where nobody
clicks anything and the worker releases the cohort when the window closes. See
[`docs/PASS-4-VERIFICATION.md`](docs/PASS-4-VERIFICATION.md).

### Pass 5 — Integrity + invigilation

The server owns the warning count and the decision to end an exam. The browser
reports what it saw and is told what happened.

- `supabase/migrations/0008_integrity_invigilation.sql` — `integrity_events`,
  `invigilator_actions`, `login_attempts`. RLS on all three.
- **T1 integrity**, per exam
  (`settings_jsonb.integrity = { fullscreen_required, max_warnings, on_exceed }`).
  The runner asks for full screen and watches for the tab being hidden, the
  window losing focus and full screen being left. Each one is **reported to the
  server**, which counts rows — so clearing `localStorage`, wiping IndexedDB,
  reloading or opening a private window changes nothing. Each counted event
  raises a blocking "Warning 2 of 3" overlay; exceeding the allowance suspends
  and submits the attempt in one transaction, through the same Pass 3 finalise
  path, with late writes still refused.
- **The suspension cannot be performed with a candidate's credentials.**
  `suspend_attempt()` is granted to `service_role` alone, so "the server
  decided" stays distinguishable from "the browser asked".
- **One candidate, one live exam session.** A second window, device or sign-in
  claims the attempt; the previous one's writes are refused in the database, its
  next heartbeat tells it so, and the takeover is recorded.
- **Copy, cut and the context menu are blocked on the question stem**, and each
  attempt is recorded. A deterrent, not a lock — a screenshot still works. What
  it removes is the effortless path.
- **Login rate limiting by (account, IP)** with capped backoff — never IP-only,
  because a lab shares one NAT address and locking it would cancel the exam for
  the whole room. An invigilator can unlock an account from the live board.
- **The invigilator console**: a near-real-time board of a sitting — presence,
  progress, integrity flags, time left — and five audited actions: **pause**
  (stops the clock; answers are refused and the auto-submit defers), **resume**
  (gives the paused seconds back), **extend** (reaches the candidate's timer on
  the next heartbeat), **reopen** (a finalised or suspended attempt, on a fresh
  deadline, refused once the result has been released) and **unlock**. Each one
  writes `invigilator_actions`, `audit_log` and an `integrity_events` row in the
  same transaction as the change.
- **Three more inherited defects closed**: the last inert `current_user` guard,
  and two BullMQ jobs where `add` with an existing id is a no-op rather than a
  reschedule — an extension moved the deadline but not the auto-submit, and a
  reopened paper's re-grade was dropped.

Exit check met: Playwright proves a candidate is suspended and submitted
server-side with the count surviving a reload and cleared client state, an
invigilator reopens them onto a new deadline, a second sign-in invalidates the
first session, and a locked-out account does not lock out the next desk. See
[`docs/PASS-5-VERIFICATION.md`](docs/PASS-5-VERIFICATION.md).

### Pass 6 — PDF-assisted question import

Upload last year's paper; get draft questions; read every one of them; confirm.
**Nothing auto-publishes.**

- `supabase/migrations/0009_import_drafts.sql` — `import_drafts` and
  `import_draft_files`. RLS on both.
- **Parsing runs in the worker**, never in a request: the upload handler stages
  the bytes and returns, and a hundred-page paper is a minute of CPU that a
  request thread has no business holding.
- **Text extraction** with [`unpdf`](https://github.com/unjs/unpdf) — Mozilla's
  pdf.js packaged for servers, 2.5 MB, **zero dependencies**, audit clean. The
  37 MB `pdfjs-dist` and the native-binary `pdf-parse` were both rejected, for
  reasons recorded beside the choice.
- **Assisted structuring**, pure and unit-tested against the layouts papers
  really use: numbered questions, lettered options, inline `Ans: B` keys and
  `ANSWER KEY` tables at the back, marks hints, wrapped lines, page furniture.
  Lines are rebuilt from positioned text runs, because a real PDF splits one
  printed line into many.
- **Flag, never guess.** Where the document does not state an answer, the draft
  comes back empty and flagged — not with a plausible letter waiting to be
  approved by someone in a hurry. Where the paper contradicts itself, neither
  answer is used. Figures are flagged for manual attachment, not extracted.
- **A mandatory review screen** renders each draft with the exam runner's own
  `QuestionView`, so "as the student would see it" is a shared component rather
  than a second renderer that drifts. Edits are saved as you go; the confirm is
  disabled until every question is complete.
- **One commit path.** A reviewed draft becomes template cells and goes through
  the identical mapping, validation and `import_questions_batch()` RPC an XLSX
  import uses — proven by importing the same content both ways and comparing the
  stored questions field by field, answer keys included.
- **A document that cannot be read writes nothing** and says what to do instead.
  A scan, a renamed text file, a truncated PDF and a set of meeting minutes each
  get their own honest message.

Exit check met: Playwright uploads a sample PDF question bank, the real worker
parses it, an examiner edits and confirms it into versioned questions, a flagged
question blocks the import until its answer is supplied, and a scan shows the
manual-entry state with nothing written. See
[`docs/PASS-6-VERIFICATION.md`](docs/PASS-6-VERIFICATION.md).

### Pass 7 — Matching / ordering question types + image authoring

Two new question types, and pictures on questions.

- **`matching`** — prompts paired with targets, with distractors and with one
  target allowed to answer several prompts. Scored all-or-nothing, per correct
  pair, or per correct pair with a per-wrong-pair penalty.
- **`ordering`** — a set of items put into sequence. Scored exactly, or partially
  by **pairwise concordance**: the share of item pairs in the correct relative
  order. Not "how many items are in their correct absolute position", which gives
  zero to a candidate who had the whole sequence right and inserted one item at
  the front. Both awkward properties of the metric are documented — it collapses
  to all-or-nothing at two items, and a random permutation earns about half
  marks, which is what `partial_with_penalty` is for.
- Both reuse the Pass 2 seeded Fisher–Yates: matching shuffles **both** columns
  and ordering the presented sequence, per attempt, derived from the attempt's
  stored seed so a disputed paper is still reconstructible from it alone.
- `supabase/migrations/0010_question_types_media.sql` — the two types become
  storable, and the media write path Pass 1 left schema-only opens: a private
  `question-media` Storage bucket with **no policy for any session**, alt text
  required by constraint, SVG refused, and reach narrowed from "anyone in the
  org" (which would have let a candidate enumerate every unreleased figure) to
  the authoring roles plus a read-only reviewer.
- **Alt text is required at four layers** — the form disables its own button, Zod
  refuses it, `lib/engine` refuses it, and a CHECK constraint refuses it. The
  failure mode is a blind candidate sitting a paper they cannot read, discovered
  on exam day.
- **A figure is served by an attempt-scoped signed URL.** The browser holds an
  attempt id and an asset id; every fetch is re-authorised by
  `attempt_media_asset()` against the candidate's own paper; the URL's path is
  `<orgId>/<sha256>` and names neither the bank, the question, the exam nor
  anything key-shaped.
- **A third way to create a question** — `POST /api/v1/banks/:id/questions` and
  an authoring form with a live preview in the runner's own renderer — writing
  through the same `import_questions_batch()` RPC the XLSX and PDF paths use.
  Proven by authoring and importing the same matching question and comparing the
  stored rows field by field, answer keys included.
- **Neither new control is drag-and-drop**: a `<select>` per matching prompt and
  Move up / Move down per ordering item, because §10 requires full keyboard
  operation and an accessible drag-and-drop is a second parallel interface to
  build, teach and test.

Exit check met: matching and ordering questions are authored and imported and
grade identically; 139 engine cases cover every policy and the metric's edges; an
image-bearing question is authored with required alt text, renders in the real
runner (asserted by `naturalWidth > 0`, which found the Pass 0 CSP silently
blocking the Storage origin) and is served by a signed URL that exposes neither
the bank nor the key. See
[`docs/PASS-7-VERIFICATION.md`](docs/PASS-7-VERIFICATION.md).

### Pass 8 — Manual grading + written / uploaded answer types

The first answer this portal cannot mark by itself.

- **A score that may not be a number.** `grade()` returns
  `number | 'needs_manual'`, so every arithmetic site written in Passes 3–7
  became a type error until it was looked at — the compiler performed the audit.
  A handler also declares `manual: boolean`, and a registry-wide test fails if
  the two ever disagree.
- **Three manually marked types**: `essay` (a word count the runner and the
  server share, so the limit a candidate is shown is the limit enforced),
  `file_upload`, and `photo_upload` — §15.2's photographed answer, capturable
  three ways and the candidate picks.
- **§15.2's three capture methods, all real**: the file picker; the in-browser
  camera via `getUserMedia`, drawn to a canvas and uploaded as a real JPEG; and a
  **QR hand-off to a phone** — the runner shows a QR encoding a short-lived URL
  bound to that one attempt item, the phone opens it with no session at all, and
  the photograph lands straight back on the attempt.
- **The capture token is a capability and nothing more.** 32 random bytes minted
  in Node; only the sha256 reaches the database; single-use, attempt-item-scoped,
  expiring. It cannot read the item, the response, the exam or the bucket, and it
  is consumed *after* a successful store so bad reception does not burn it.
- **A private bucket with no policy at all** — `answer-artifacts`, not a
  restrictive policy but none, so no session can read, write or list it. Bytes
  move only through the attempt path on the way in and the grading path on the
  way out, each end a server-minted signed URL.
- `supabase/migrations/0011_manual_grading.sql` — `grading_tasks`,
  `grader_marks`, `answer_artifacts`, `capture_tokens`, and
  `question_versions.rubric_jsonb` protected exactly as the answer key is: named
  in the `INSERT` grant, absent from `SELECT`, readable only through
  `get_question_rubric()`.
- **A new terminal attempt status.** On submit, auto items grade immediately and
  manual items enter the queue; the attempt goes `NEEDS_MANUAL` — finished,
  correct, and scoreless. Pass 5's "no new statuses" was weighed and overruled,
  because this is a state rather than a situation, and every predicate, policy
  and sweeper from Passes 3–7 was audited one at a time against it.
- **A partial total never exists.** `apply_attempt_grade()` writes *no* `results`
  row while any mark is pending — not a held one, not a zero one. A held row
  carrying a total missing every essay is a row some later release can publish.
- **Blind marking is schema-shaped.** `grading_tasks` has no candidate column and
  the `grader` role has no `SELECT` on `attempts`, so a grader has no way to
  learn whose paper they are marking. Not a flag hiding a name a query still
  returns.
- **Optional double marking, off by default** — two independent marks within a
  tolerance resolve by average, highest or a third marker; outside it, a
  reconciliation by someone holding a *different* authority from the markers.
  Distinct markers are counted, so one grader cannot satisfy both slots.
- **A content-type gate that says what it is.** `ARTIFACT_SCANNER=local` verifies
  magic bytes against the declared mime, caps size and refuses archives and SVG;
  it is named as a gate, not as antivirus, and `clamav` is one variable away.

Exit check met: an essay, a file answer and a photo answer are authored; a
candidate answers all three, photographing via the file picker, the real camera
and a genuine QR-to-phone round trip in a second cookie-less browser context;
submit queues three manual items with no result row; a grader marks blind against
the rubric; the combined auto + manual total releases per the Pass 4 policy and
reaches the candidate; the used token is refused on re-visit. See
[`docs/PASS-8-VERIFICATION.md`](docs/PASS-8-VERIFICATION.md).

## What is next

The BUILD-SPEC's Pass 0–6 scope is built, plus Passes 7 and 8. §14's remaining
phases — SEB lockdown, coding questions via Judge0, SSO, QTI and proctoring —
extend the same engine as new plugins and are out of scope for this spec.
