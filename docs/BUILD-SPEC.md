# Exam Portal — Build Spec v1
### Phase 0 (Foundations) + Phase 1 (MCQ MVP) — the dev doc to build to

This is the authoritative build spec. **Build to it, in passes.** Drop it in the repo (`docs/BUILD-SPEC.md`) and keep it as Claude Code context (a short `CLAUDE.md` can point to it). Each pass is a self-contained unit of work with exit checks; nothing moves to the next pass until typecheck, lint, tests and build are green.

**Assumptions (correct before starting if wrong):**
- Fresh repo and a **new, dedicated Supabase project** (not the KUbeats project).
- API + worker run on an **always-on Node host** (Railway recommended; Docker-portable, so Fly.io/Render/VPS also work). **Not** Cloudflare Workers — that per-request CPU ceiling is what throttles KUbeats, and exam grading/import/PDF are far heavier.
- First build = the **MCQ MVP** scope below.

---

## 1. Locked decisions

- **Server owns the exam.** Time, paper composition, answer keys and scoring live server-side. The browser is a thin, resilient terminal.
- **Exams are config + strategy**, never hard-coded screens. New exam types later = new `ExamMode` / `QuestionType` plugins, no engine rewrite.
- **Scale target:** 500–600 concurrent per batch comfortably; design and load-test the synchronized start to **2× peak**.
- **The hard KUbeats lessons carry over:** no heavy work on Workers; automated tested backups (not manual `pg_dump`); and **no unqualified `DELETE`/`UPDATE` in any SQL/RPC that runs as `authenticated`** — Supabase preloads `safeupdate`, so always use `where true` or a real filter (this bit us on `replace_leads`).

---

## 2. Architecture

```
┌─────────────────────────────────────────────────────────────┐
│  Cloudflare (CDN / WAF / rate limits)   ← optional in front   │
└───────────────┬─────────────────────────────────────────────┘
                │
┌───────────────▼───────────────┐      ┌────────────────────────┐
│  Next.js app (Node host)       │      │  Worker (Node + BullMQ) │
│  - UI (admin/examiner/         │      │  - pre-create attempts  │
│    invigilator/student runner) │◄────►│  - auto-submit (delayed)│
│  - API route handlers          │ Redis│  - grading              │
│  - calls engine (pure)         │      │  - PDF + email          │
└───────┬────────────────────────┘      │  - import parsing       │
        │                               └───────────┬────────────┘
        │  Supabase JS (RLS enforced)               │
┌───────▼───────────────────────────────────────────▼────────────┐
│  Supabase: PostgreSQL (RLS) · Auth · Storage                    │
└─────────────────────────────────────────────────────────────────┘
```

- **Next.js app** serves all four UIs and the write-light student API (start / save / heartbeat / submit). Hosted on a Node runtime (not Workers).
- **Worker** is a separate always-on process sharing the repo; consumes a Redis/BullMQ queue for everything heavy or time-delayed.
- **Redis**: Upstash (managed, free tier to start) or self-hosted on the same box.
- **`lib/engine`**: framework-free, I/O-free, **100% unit-tested** — scoring, randomization/draw, timing math, the attempt state machine. **No scoring or state logic inside React components or route handlers.** This single rule is the difference from a vibe-coded exam app.

*Alternative (not used here): a Turborepo monorepo with a separate NestJS API. Choose it only if you want harder service separation; this spec uses the single-app shape for build speed and KUbeats consistency.*

---

## 3. Repo structure

```
exam-portal/
├─ app/                         # Next.js (App Router)
│  ├─ (admin)/…                 # admin console
│  ├─ (examiner)/…              # faculty console
│  ├─ (invigilator)/…           # live dashboard
│  ├─ (student)/exam/[attemptId]/   # the runner (client-rendered, minimal deps)
│  └─ api/…                     # route handlers (thin — delegate to services)
├─ lib/
│  ├─ engine/                   # PURE: scoring, draw, rng, state-machine, timing  (no I/O)
│  │  └─ __tests__/             # exhaustive unit tests
│  ├─ question-types/           # mcq-single/ mcq-multi/ true-false/ numeric/  (pure handlers)
│  ├─ services/                 # DB-touching logic: attempts, grading, imports…
│  ├─ db/                       # Supabase clients (anon / service-role, isolated)
│  └─ contracts/                # Zod schemas shared by UI + API
├─ worker/                      # BullMQ processors (own entrypoint)
├─ supabase/
│  ├─ migrations/               # 0001_init.sql, 0002_…  (versioned, forward + rollback)
│  └─ seed/                     # demo org/users/questions
├─ tests/
│  ├─ integration/              # against local Supabase
│  ├─ e2e/                      # Playwright (incl. offline + timeout)
│  └─ load/                     # k6 synchronized-start script
├─ docs/BUILD-SPEC.md           # this file
└─ .github/workflows/ci.yml
```

---

## 4. Data model (Supabase PostgreSQL — MVP subset)

All timestamps `timestamptz`, stored UTC. Type-specific payloads in JSONB. Every table has RLS enabled.

```sql
-- Identity & access
orgs(id uuid pk, name text, settings_jsonb jsonb, created_at timestamptz);   -- referent for every org_id (added Pass 0)
profiles(id uuid pk references auth.users, org_id uuid references orgs, full_name text, status text, created_at timestamptz);
roles(key text pk);                               -- super_admin, org_admin, examiner, reviewer, grader, invigilator, analyst, student
user_roles(user_id uuid, role_key text, scope_type text, scope_id uuid);  -- scoped RBAC
cohorts(id uuid pk, org_id uuid, name text);
cohort_members(cohort_id uuid, user_id uuid, primary key(cohort_id, user_id));

-- Question bank (immutable versions)
question_banks(id uuid pk, org_id uuid, name text, owner_id uuid);
questions(id uuid pk, bank_id uuid, current_version_id uuid, tags text[], difficulty int, status text);
question_versions(
  id uuid pk, question_id uuid, version int, type text,          -- mcq_single|mcq_multi|true_false|numeric
  stem_rich text, payload_jsonb jsonb,                           -- options, tolerance, etc.
  answer_key_jsonb jsonb,                                        -- NEVER selected on candidate endpoints
  default_marks numeric, negative_marks numeric default 0, created_by uuid, created_at timestamptz);
media_assets(id uuid pk, org_id uuid, storage_key text, mime text, sha256 text, alt_text text);

-- Exam definition (immutable versions)
exams(id uuid pk, org_id uuid, title text, mode_key text, status text);  -- mode_key -> ExamMode
exam_versions(id uuid pk, exam_id uuid, version int, settings_jsonb jsonb, published_at timestamptz);
sections(id uuid pk, exam_version_id uuid, ord int, title text, duration_sec int, scoring_policy_jsonb jsonb);
section_rules(id uuid pk, section_id uuid, kind text,            -- 'fixed' | 'draw'
  question_version_id uuid, pool_filter_jsonb jsonb, draw_count int, marks_override numeric);

-- Scheduling
schedules(id uuid pk, exam_version_id uuid, opens_at timestamptz, closes_at timestamptz,
  timezone text, centre_id uuid, late_start_limit_sec int);
assignments(id uuid pk, schedule_id uuid, cohort_id uuid, user_id uuid);
accommodations(id uuid pk, user_id uuid, exam_id uuid, time_multiplier numeric default 1.0);

-- Delivery
attempts(id uuid pk, schedule_id uuid, user_id uuid, status text, seed bigint, paper_jsonb jsonb,
  started_at timestamptz, deadline_at timestamptz, submitted_at timestamptz, submit_reason text,
  unique(schedule_id, user_id));                                 -- one attempt per student per schedule
attempt_items(id uuid pk, attempt_id uuid, position int, section_id uuid,
  question_version_id uuid, option_order int[], max_marks numeric);
responses(attempt_item_id uuid pk, value_jsonb jsonb, seq int, flagged bool default false,
  visited bool default false, updated_at timestamptz);
response_events(id bigserial pk, attempt_item_id uuid, seq int, value_jsonb jsonb,
  idempotency_key text unique, client_ts timestamptz, server_ts timestamptz default now());

-- Grading & results
grades(attempt_item_id uuid pk, score numeric, auto bool, grader_id uuid, rubric_jsonb jsonb, graded_at timestamptz);
results(attempt_id uuid pk, total numeric, section_scores_jsonb jsonb, released_at timestamptz);

-- Integrity & audit
integrity_events(id bigserial pk, attempt_id uuid, type text, detail_jsonb jsonb, server_ts timestamptz default now());
invigilator_actions(id bigserial pk, attempt_id uuid, actor_id uuid, action text, reason text, ts timestamptz default now());
audit_log(id bigserial pk, actor_id uuid, action text, entity text, entity_id uuid,
  before_jsonb jsonb, after_jsonb jsonb, ip inet, ts timestamptz default now());  -- append-only
```

**Constraints / indexes:** unique `(schedule_id, user_id)` on attempts; GIN index on `questions(tags)`; index `attempts(schedule_id, status)`; a trigger rejecting writes to `responses` when the attempt is finalized (enforced in service **and** DB).

---

## 5. RBAC + RLS

- Roles are scoped (`user_roles.scope_type` = org / exam / centre). Enforce in **two layers**: Supabase RLS policies **and** per-request ownership checks in services (defence in depth; blocks IDOR).
- **Students:** `select`/`update` only their own `attempts`/`responses` (RLS: `user_id = auth.uid()`).
- **answer_key_jsonb is never returned to a candidate.** Candidate paper is built by `toCandidatePayload()` which strips keys; grading reads keys server-side only. Enforced by **withholding the column GRANT** (not just RLS) so Postgres refuses it pre-RLS, plus a build-time guard.
- **Reviewer** role has **org-wide read-only** access to banks and answer keys within its org (for moderating questions before publish), audited. Tighten to bank-level sharing later if the client wants per-bank reviewer assignment.
- **Service-role key** is used only where RLS must be bypassed deliberately (e.g. a controlled admin RPC), never for routine bulk writes — write as the signed-in admin so RLS still applies (KUbeats rule).
- Every RPC/function running as `authenticated` uses qualified DML only (`where true` minimum) — `safeupdate` will otherwise reject it at runtime.

---

## 6. Exam-day hot path (exact behaviour)

1. **T−30 min — pre-create (worker):** for each assigned student, create an `attempt` (`status=PRECREATED`), resolve `section_rules` with a per-attempt `seed` (draw N from pool, shuffle questions/options), store the built paper in `attempts.paper_jsonb` with **answer keys stripped**. Cache to Redis too.
2. **Start — `POST /api/attempts/:id/start`:** flips to `IN_PROGRESS`, sets `started_at`, computes `deadline_at = min(started_at + duration × accommodation_multiplier, schedule.closes_at)`, enqueues a **BullMQ delayed job** at `deadline_at + grace`, returns the paper + `server_now` + `deadline_at`. O(1) read — no composition work at start time.
3. **During — `PUT /api/attempts/:id/responses/:itemId`:** body `{ value, seq, idempotency_key, client_ts }`. Accept only a **higher `seq`**; upsert `responses`, append `response_events` (idempotency_key unique → safe retries). Client keeps an **IndexedDB outbox** and replays on reconnect. Heartbeat every ~30s re-syncs server time + pulls invigilator changes.
4. **Submit — explicit or the delayed job:** one transaction → `status = SUBMITTED | AUTO_SUBMITTED`, enqueue grading. Writes after finalize are rejected with a clear message; the client shows "submitted at HH:MM".
5. **Grading (worker):** auto-gradable items scored by the engine; results written; released per policy.

Client timer = `deadline_at − server_now` (never the device clock).

---

## 7. Question types (MVP) + the handler interface

Each type is a **pure module** implementing:

```ts
interface QuestionTypeHandler {
  validateDefinition(payload): Result        // authoring-time validation
  toCandidatePayload(version): CandidateView  // strips answer key, applies option_order
  validateResponse(value): Result            // shape/range check
  grade(value, answerKey, policy, payload?): number  // pure scoring; numeric reads tolerance from payload, not the key
  toQtiExport?(version): Result              // Pass 13, OPTIONAL: the QTI 2.1 fragment for this type
}
```

MVP handlers: `mcq_single`, `mcq_multi` (policies: all-or-nothing / partial / partial-with-penalty), `true_false` (mcq_single variant), `numeric` (absolute/relative tolerance; on-screen keypad). All grading is pure and unit-tested against a table of cases.

`toQtiExport` is optional because a type QTI 2.1 cannot express must be REPORTED as unexportable with the format's own reason, never approximated into a different question — `coding` is that case.

**Images in questions** are content, not a separate type: any stem or option can carry an image (stored as `media_assets`, served via signed URLs, alt-text required at authoring). Available across types. A distinct **photo-answer** type where the *student* supplies an image is a later type — see §15.2.

---

## 8. Question ingestion (admin)

**Path 1 — XLSX template (reliable default; reuse the KUbeats xlsx-reader approach):** columns `type, stem, optionA..D, correct, marks, negative, section, tags, difficulty`. Upload → **dry-run preview** (row-by-row validation, errors flagged) → confirm → import. Nothing imports on error. **Commit is atomic:** all rows are written in one server-side transaction via a **batch RPC taking JSONB** (supabase-js can't do multi-statement transactions, and a partial import must be impossible) — same shape as the KUbeats `replace_leads` RPC, qualified DML only.

**Path 2 — PDF / Q-A document (and, since Pass 13, a QTI 2.1 content package):** upload → text extract → assisted structuring into draft questions → **mandatory review/edit screen** (admin confirms stem, options, answer key) → publish. **Never auto-publish.** Pick the data by header/pattern, not position (KUbeats sheet-picker lesson).

All of them write **versioned** questions into the bank, through one commit.

---

## 9. Exam builder + scheduling

Build an exam → pick questions or set `section_rules` (fixed + draw-from-pool) → settings (duration, sections, marking scheme incl. negative marking, navigation, feedback timing, integrity tier) → **publish** (freezes an `exam_version`). Schedule a window (opens/closes, timezone) → assign cohorts/individuals → set accommodations.

---

## 10. Student runner UI

Client-rendered route, minimal deps. Header (exam name, **large server-synced timer**, save-status chip); main (question, marks shown, full-width options ≥44px); right **palette** (5 states by **colour + shape**, live counts); footer (Previous · Mark & Next · Clear · **Save & Next** · Submit separated). **Autosave on change** (no NTA "lost answer" trap). Pre-exam system check + instructions + declaration (timer starts on "I am ready"). Submit → summary modal → confirm → **receipt with reference ID**. Accessibility: 18px base, A−/A/A+ zoom, high-contrast, full keyboard, radio/checkbox semantics, optional EN/HI/GU toggle. Mobile: palette → bottom drawer.

---

## 11. Results delivery

Objective items auto-graded on finalize. Delivered three ways per **release policy** (default: hold until `closes_at`): **on-screen** receipt/score, **portal** "My Results" page (score + section breakdown + optional review), **email** via a worker + transactional service (Resend/SES). Analytics for staff: score distribution, item difficulty — generated async, cached, paginated.

---

## 12. API surface (`/api/v1`)

- **Authoring:** `POST /banks`, `/questions`, `/questions/:id/versions`, `/imports` (dry-run|commit), `/exams`, `/exams/:id/versions/:v/publish`
- **Scheduling:** `POST /schedules`, `/schedules/:id/assignments`, `PUT /accommodations/:userId`
- **Student:** `GET /me/exams`, `POST /attempts/:id/start`, `GET /attempts/:id/paper`, `PUT /attempts/:id/responses/:itemId`, `POST /attempts/:id/heartbeat`, `POST /attempts/:id/submit`
- **Invigilation:** `GET /schedules/:id/live` (WS), `POST /attempts/:id/{pause|resume|extend|reopen|unlock}`
- **Grading/results:** `GET /grading/queue`, `PUT /grades/:itemId`, `POST /schedules/:id/release-results`, `GET /analytics/...`
- **Interchange (Pass 13):** `POST /imports/drafts` accepts a QTI 2.1 package as well as a document; `GET /banks/:bankId/qti-export`, `GET /exam-versions/:versionId/qti-export` return a content package. Both exports contain answer keys and are role-gated and audited accordingly.

---

## 13. Engineering standards (non-negotiable)

- TypeScript strict; **Zod validation on every API input**; DOMPurify on rich text (server-side too); strict CSP, HSTS.
- **Scoring/draw/state only in `lib/engine`**, pure and 100% unit-tested. Route handlers and components never grade.
- Auth: Argon2id (Supabase default), **MFA for staff**, server-side sessions, single active exam session per student.
- Rate-limit login by **account + IP** with capped backoff + invigilator unlock (never IP-only — labs share NAT).
- Append-only `audit_log` on every staff/invigilator action and attempt transition.
- Migrations: versioned, forward + rollback, exercised both directions locally; **no unqualified DML in `authenticated` RPCs**.
- Backups: automated + **tested restore before each exam season**.
- **Testing:** engine unit tests (tables of cases); integration against local Supabase; **Playwright E2E including an offline-drop and a timeout-auto-submit scenario**; **k6 load test of the synchronized start at 2× peak**.
- CI: typecheck · lint · unit · integration · build · SAST (Semgrep/CodeQL) · dependency + container scan.

---

## 14. Build order (passes for Claude Code)

Each pass: build → `typecheck && lint && test && build` green → verify behaviour → then next. No calendar dates; sequence only.

- **Pass 0 — Foundations.** Repo + Next.js + worker skeleton; Supabase project; `0001_init.sql` (profiles, roles, user_roles, cohorts, audit_log) + RLS; Supabase Auth wired; role-gated routing; CI pipeline; seed demo org/users; Docker for app + worker. *Exit: pipeline green; can log in as each role; audit log records an action.*
- **Pass 1 — Question bank + import.** Banks, questions, question_versions (+ RLS, answer-key confidentiality); the 4 QuestionType handlers in `lib/engine` with full unit tests; XLSX template import with dry-run preview. *Exit: import a sample bank; engine tests cover every grading case.*
- **Pass 2 — Exam builder + scheduling.** exams/exam_versions/sections/section_rules; builder UI; publish freezes a version; schedules/assignments/accommodations. *Exit: publish an exam and assign a cohort.*
- **Pass 3 — Delivery core (the heart).** Pre-create worker; start/save/heartbeat/submit endpoints; server-authoritative timer; IndexedDB outbox autosave; BullMQ auto-submit; the runner UI with palette. *Exit: Playwright offline-drop and timeout-auto-submit pass; k6 synchronized-start at 2× peak passes.*
- **Pass 4 — Grading + results.** Auto-grade worker; results on-screen/portal/email; release policy; basic analytics. *Exit: a full pilot exam end-to-end with emailed results.*
- **Pass 5 — Integrity + PDF import.** T0/T1 integrity (randomization, fullscreen + tab-switch logging, single session, account+IP rate limit); invigilator live actions; PDF-assisted import with review screen. *Exit: a supervised pilot with the invigilator dashboard.*

**Status:** Passes 0–13 complete and verified — every FEATURE pass in this build order is built. Pass 5 shipped the T1 integrity work (PDF import split to Pass 6); Passes 6–13 then delivered PDF-assisted import, the remaining question types and media, manual grading with the written/uploaded/photographed answer types, §15.1's proctoring with identity capture, the navigation/timing `ExamMode` strategies, SEB lockdown with institutional SSO, coding questions on an isolated Judge0, and QTI 2.1 import/export. Each has a verification document in `docs/`.

**Remaining build sequence — all confirmed client requirements, built before deployment.** Strategy: **finish ALL building (code, UI, question types, every feature) first; deployment + API keys are the LAST step.** Nearly everything below builds and tests fully locally with no external credentials; the only parts needing a key/config are email prod keys (code already done behind a local catcher), SSO (the university's IdP details), and the hosting/proxy — all of which land in the deployment step.

- **Pass 6 — PDF-assisted import** (review-before-publish; shares the atomic commit path with XLSX).
- **Pass 7 — More question types + media:** matching/ordering, file-upload, and image authoring in stems/options.
- **Pass 8 — Manual grading + written answers:** grader queue (rubrics, blind/double marking) + essay/descriptive + the **photo-answer** type (file / camera / QR-to-phone), all sharing the manual-grading queue.
- ~~**Pass 9 — Proctoring (§15.1):** start-of-exam ID-card + webcam capture, and live snapshot proctoring (switchable, consent-gated).~~ **Complete** — see `docs/PASS-9-VERIFICATION.md`.
- ~~**Pass 10 — Navigation modes:** per-section timing, linear and sectional-lock `ExamMode` strategies.~~ **Complete** — see `docs/PASS-10-VERIFICATION.md`.
- ~~**Pass 11 — High-stakes access:** SEB lockdown (server-side key verification) + SSO (OIDC/SAML; final IdP wiring at deploy).~~ **Complete** — see `docs/PASS-11-VERIFICATION.md`. OIDC is built and tested against a mock provider; SAML and LDAP are adapters behind the same identity-mapping layer.
- ~~**Pass 12 — Coding questions:** Judge0 as an isolated service (local container for dev).~~ **Complete** — see `docs/PASS-12-VERIFICATION.md`. The engine scores per-test results; Judge0 runs unmodified on its own network with no published port, reached only from the server. Running the real image is a deployment-step check (§7 of that document).
- ~~**Pass 13 — QTI 2.1 import/export.**~~ **Complete** — see `docs/PASS-13-VERIFICATION.md`. A QTI 2.1 content package is a third SOURCE for the §8 review-and-commit pipeline, not a third path: it is staged, parsed in the worker, reviewed question by question and committed by the same atomic RPC as a spreadsheet. The XML reader implements no DTD subsystem, so XXE and entity-expansion attacks are refused rather than disabled. Each question type exports itself; `coding` has no QTI 2.1 equivalent and is reported as such rather than approximated.
- ~~**Pass 14 — UI/UX design pass:** full visual design, branding, student-friendly polish, responsive.~~ **Complete** — see `docs/PASS-14-VERIFICATION.md` and the design system in `docs/UIUX-DESIGN-BRIEF.md`. A two-layer token system (Karnavati `--ku-*` primitives behind unchanged semantic aliases) re-skins every surface from one stylesheet, so no behavioural test moved; branding is three swappable asset slots plus the tokens. LIGHT THEME ONLY. The runner stays calm and focus-first with the A−/A/A+ control §10 asks for and a five-state palette carrying colour, silhouette AND glyph; the consoles carry the brand. **Caveat:** the integration and E2E suites could not be run (Docker unavailable on the build machine) — typecheck, lint, the 1987 unit/engine tests and the build are green, and §2.2 of the verification records the selector audit done in their place.
- ~~**Pass 15 — Fill-in-the-blank question type.**~~ **Complete** — see `docs/PASS-15-VERIFICATION.md`. The one type the Pass 14 design showed and no pass had built; the engine now has ELEVEN. A stem carrying `[[1]]`, `[[2]]` … markers, per-blank accepted answers with trim / case / collapse-spaces normalisation and an optional regular-expression alternative, scored all-or-nothing or by weighted fraction through the same `scoreFromCredit()` matching and ordering share. The accepted answers live in `answer_key_jsonb`, so Pass 1's missing-GRANT protection applies unchanged. Imports from a spreadsheet and from a QTI `textEntryInteraction`; exports single-gap items and REFUSES multi-gap ones with the format's reason. Migration `0017` widens one CHECK constraint and adds no function, so there is no new anonymous surface.
- ~~**Security-hardening pass — the gate before deploy.**~~ **Complete** — see `docs/SECURITY-VERIFICATION.md`, which carries the ASVS 4.0.3 Level 2 checklist, all 11 findings with their fixes, the accepted risks, and the 13-item manual pre-deploy list. Audited live against the database and the code, not against the migration text: 161 functions, 133 SECURITY DEFINER, 43 tables, 102 policies, 84 routes. Headline fixes: a nonce + `strict-dynamic` CSP replacing `script-src 'unsafe-inline'`; staff TOTP enabled and enforced; migration `0018` closing the `app` schema's never-revoked PUBLIC EXECUTE grants and revoking the default so it cannot come back. `anon` now reaches 0 functions and 0 tables in both schemas, proven by an exhaustive live probe that was itself proven load-bearing by rolling the migration back and watching it go red.
- **Deployment (last):** repo → commit → push → CI → hosting (app + worker + Redis + Supabase exam-window compute) behind a reverse proxy that absorbs the connection backlog **and** overwrites `x-forwarded-for`; email prod keys; SSO IdP; domain; automated tested backups; audited retention/erasure path.

The client's full requested list is detailed in §15; each ships as a plugin/strategy with no change to the core engine.

---

## 15. Confirmed client requirements (the client's own list — built as Passes 7–13 before deployment)

These are requirements the client explicitly sent, scheduled as build phases after the MVP core (see §14) and before deployment. Each extends the engine as a plugin/strategy and does not change the MVP data path. All build and test locally; none blocks on an external key.

### 15.1 Proctored exam mode + identity capture
- **Start-of-exam identity check (per-exam toggle):** before the timer starts, the student (a) uploads a photo of their **ID card** and (b) has a **face photo captured via webcam** (`getUserMedia`). Both stored in Supabase Storage (signed URLs), linked to the attempt, shown on the invigilator dashboard for manual verification. Requires explicit consent copy; minimal data, short retention, reviewer-only access (DPDP Act 2023).
- **Live/remote proctoring (separate switchable module):** periodic webcam snapshots during the exam, surfaced to the invigilator/review queue; provider-plugin shaped (Open edX pattern) so it is off by default and disableable per exam/jurisdiction. Snapshots, not continuous video; no face-geometry/biometric processing by default.
- Data: `attempt_identity(attempt_id pk, id_card_asset_id, face_asset_id, captured_at, verified_by, verified_at)`; proctor snapshots as `media_assets` linked via `integrity_events(type='proctor_snapshot')`.

### 15.2 Photo-answer question type (`photo_upload`)
Answer is one or more images the student supplies, captured three ways (student picks):
1. **File upload** from the device.
2. **In-browser camera capture** (`getUserMedia` on a lab/desktop webcam).
3. **QR-to-phone:** the runner shows a QR encoding a short-lived **signed URL** to a mobile capture page bound to this `attempt_item`; the student scans with their phone, takes the photo there, and it uploads straight back to the attempt.

**Manually graded** (rubric) — `grade()` returns `needs_manual`, routed to the grading queue (reuses the essay-pass queue). Images in Storage (signed URLs), size/type checks + virus scan, bound to `attempt_item_id`, each capture logged. Engine handler `photo_upload`: `validateResponse` confirms the asset references exist and belong to the attempt; no auto-score.

### 15.3 Configurable window/focus integrity policy (warnings → auto-suspend)
- **Per-exam settings** in `exam_versions.settings_jsonb.integrity`: `fullscreen_required: bool`, `max_warnings: int`, `on_exceed: 'suspend_and_submit'`.
- The runner detects `visibilitychange`, window blur, and fullscreen-exit → shows a **blocking warning overlay** with the count ("Warning 2 of 3").
- Every event is **reported to the server and counted server-side** (`integrity_events`, `type in ('tab_hidden','window_blur','fullscreen_exit','warning_issued')`). The count is authoritative on the server — it cannot be reset by client tampering, and it is auditable.
- When the server count **exceeds `max_warnings`**, the attempt is **auto-suspended and auto-submitted** in one transaction (`status=AUTO_SUBMITTED`, `submit_reason='integrity_suspended'`), an `integrity_events(type='auto_suspended')` row is written, and the student sees a clear suspended screen.
- An **invigilator can reopen/extend** a suspended attempt (audited) — a genuine incident (one accidental switch, a disconnect) is never a dead end.
- Adds `'integrity_suspended'` to `attempts.submit_reason`.

### 15.4 Where these land in the roadmap
- **15.3 window/focus policy** → extends the integrity pass (Pass 5): it is configuration + server-side counting on top of the T1 signals already planned there.
- **15.1 identity capture** → a proctoring pass after the MVP (high-stakes phase), per-exam toggle.
- **15.1 live proctoring + 15.2 photo-answer** → high-stakes / manual-grading phase, as plugins; 15.2 reuses the essay manual-grading queue.
- None are built in Passes 0–4.

---

## Appendix A — Claude Code kickoff prompt (Pass 0)

Paste into Claude Code in a fresh repo to start:

> Build **Pass 0 (Foundations)** of the Exam Portal per `docs/BUILD-SPEC.md`. Set up a Next.js (App Router, TypeScript strict) app plus a separate `worker/` entrypoint in one repo. Wire a new Supabase project: write `supabase/migrations/0001_init.sql` creating `profiles`, `roles`, `user_roles`, `cohorts`, `cohort_members`, and an append-only `audit_log`, with RLS enabled on all and policies so a user reads only their own profile and staff roles are scoped via `user_roles`. Integrate Supabase Auth with email+password and role-gated route groups `(admin) (examiner) (invigilator) (student)`. Add `lib/engine/` and `lib/contracts/` (Zod) as empty, test-ready modules. Add a `lib/db/` with isolated anon and service-role clients. Add CI (`typecheck`, `lint`, `test`, `build`) and Dockerfiles for the app and worker. Seed one demo org with one user per role. **Rules:** no business logic in components; every API input validated with Zod; no unqualified `DELETE`/`UPDATE` in any SQL running as `authenticated` (use `where true`); service-role client only where RLS must be bypassed deliberately. Provide forward + rollback for the migration and prove it applies on local Supabase. Stop at the exit check: pipeline green, login works for each role, audit_log records an action.

---

*Prepared by Pavan Thakor.*
