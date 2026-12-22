# Backend ↔ frontend parity

The integration + audit pass. The question it answers is narrow and checkable:
**does every number on every screen come from the database, does every control
reach a real endpoint, does every role have a console, and does every backend
capability have somewhere a human can use it?**

Scope: data wiring and presentation only. No schema, no RLS policy, no migration
and no security control was changed. One route-group membership changed
(`analyst`, §C) and one broken test assertion was fixed (§F) — both recorded
below with their reasoning.

Gate: `typecheck` · `lint` · `test` (2 804 tests, 83 files) · `build`, all green.

---

## 0. What this pass found

The prototype port (`docs/PROTOTYPE-PORT-VERIFICATION.md`) had already removed
the reference's demo data, its role selector, its lab-code button, its Add
student dialog, its editable policy toggles and its **warning simulator**. This
pass confirms that: there is no simulated, mock, demo or sample behaviour
anywhere in `app/`, and no "preview" or "demo" mode. The camera, the QR phone
hand-off and the readiness system check are all real (Pass 8/9), and were
verified as such rather than assumed.

What it did find was five defects of a single shape — **a figure that looked
like an answer and was structurally zero** — plus four Pass-2/8/11 features that
were fully built in the backend and had no console surface at all, and two roles
that could sign in and reach nothing useful.

| # | Defect | Effect | Fix |
| --- | --- | --- | --- |
| 1 | `overview-screen.tsx` read a `head: true` COUNT query as `data.length` | Faculty overview's **Question bank** tile read `0` on a bank of 6 917 questions | Destructure `count`. Verified live: the tile now reads 6917, matching `select count(*) from public.questions` |
| 2 | `overview-screen.tsx` selected `grading_tasks.id` — the primary key is `attempt_item_id` | PostgREST refused the whole request; **Awaiting evaluation** read `00` forever | Select the real column |
| 3 | `settings-screen.tsx` selected `sso_role_mappings.provider_slug` — the column is `provider` | Request refused; **Claim-based role mappings** reported `0 configured` on a configured deployment | Select the real columns. Verified live: reads `1 configured` with one rule present |
| 4 | `results-screen.tsx` derived its `results` query from the schedule ids | An `analyst` — who may read `results` but not `schedules` — got a wholly blank page | Read `results` first, enrich with whatever sittings RLS returns |
| 5 | `banks-screen.tsx` claimed "ten question TYPES" | Wrong since Pass 15 | Eleven |

None of these produced an error anywhere: each was a query whose shape and whose
reader disagreed, with `?? 0` or `?? []` swallowing the difference. A mechanical
sweep of every `.from(…).select(…)` in the repository against the generated
`database.types.ts` is what found #1–#3; it is the check worth repeating after
any schema change.

---

## A. Screen-by-screen data source

Every screen below is a Server Component that reads under the **caller's own**
Supabase session, so RLS decides the rows. "Empty state" means a sentence naming
what is absent and who can change it — never a placeholder row.

### Student portal — `(student)`

| Screen | Real source | Empty state |
| --- | --- | --- |
| `/student` Dashboard | `student/_data.ts` → `schedules` + `attempts` + `cohort_members`; `lib/services/results` | "No examination has been scheduled for you yet." |
| `/student/exams` My examinations | `loadCandidateExams()` | per-tab, falls back to the first non-empty bucket |
| `/student/exams/[scheduleId]` | `loadCandidateExams()` + `OpenExamButton` | — |
| `/student/schedule` Exam schedule | `loadCandidateExams()` | "Nothing scheduled." |
| `/student/results` My results | `lib/services/results` (released rows only — `results_select_own` requires `released_at is not null`) | "No result has been released to you yet." |
| `/student/results/[attemptId]` | `get_attempt_review()` behind four gates | — |
| `/student/practice` Practice test | `loadCandidateExams()`, filtered by the sitting's own NAME | "No practice sitting has been scheduled for you." **Never a hard-coded demo paper** |
| `/student/profile` My profile | `SessionProfile` + `orgs` + `cohort_members` | read-only by design (§D) |
| `/student/help` Help centre | static copy describing THIS portal | — |
| `/exam/[attemptId]` The runner | `lib/services/attempts`; clock is `deadline_at − server_now`; answers via the IndexedDB outbox | — |
| `/capture/[token]` Phone hand-off | `lib/services/artifacts`, authorised by the hashed single-use token | — |

### Invigilation — `(invigilator)`

All five screens share `invigilator/_data.ts` → `listSittings()` (`schedules`,
RLS-filtered) + `boardFor()` → `schedule_live_view()`. The overview, the board,
the incident list, the identity queue and the session directory therefore cannot
disagree about how many candidates are flagged.

| Screen | Real source | Empty state |
| --- | --- | --- |
| `/invigilator` Live overview | `schedule_live_view()` counts and rows | "No sitting is open or recently closed." |
| `/invigilator/schedules/[id]` Live board | `lib/services/invigilation`, polled every 5 s | — |
| `/invigilator/incidents` Incident review | board rows + `integrity_events` | "No integrity event has been recorded." |
| `/invigilator/identity` Identity verification | board + `attempt_identity` | "Captured, not yet reviewed" / none |
| `/invigilator/sessions` Candidate sessions | board rows | "Nobody has been assigned to this sitting yet." |
| `/invigilator/policies` Proctoring policies | `schedule_delivery_policy()` — **not** a client-side default (the Pass 9 fix) | — |
| `/invigilator/attempts/[id]` | `attempts` + `integrity` + `proctoring` + `profiles` | — |
| `/invigilator/help` Help centre | static copy | — |

### Staff consoles — `(admin)` and `(examiner)`

Shared screens live once in `app/_screens/` and are rendered by both consoles
with a three-line route; `kind` chooses the heading, RLS chooses the rows.

| Screen | Real source | Empty state |
| --- | --- | --- |
| Overview (`/admin`, `/examiner`) | `schedules` · `attempts` · `grading_tasks` · `questions` (COUNT) · `listAuditEvents()` · `orgs` — four queries, every tile counted from rows already read | "Nothing has been recorded yet." |
| Examinations | `exams` + versions | "No examination yet." |
| Question bank | `question_banks` + `questions` | "No bank is visible to you." |
| `/examiner/banks/[id]` | `question_banks` + `questions`; answer key only via `get_answer_key()` | — |
| `/examiner/banks/[id]/new` Authoring | `question_banks`; posts to `/banks/:id/questions` | — |
| Import questions | `imports` + `imports/drafts` + `question_banks` | "No import has been started." |
| `/examiner/import/drafts/[id]` Review | `lib/services/imports/drafts`, rendered through the runner's own `QuestionView` | — |
| Student management | `profiles` · `user_roles` · `cohort_members` · `cohorts` | "No profile is visible to you." |
| Schedules & batches | `schedules` · `exam_versions` (published only) · `cohorts` · `assignments` | "Nothing scheduled yet." |
| Evaluation | `listGradingQueue()` → `grading_tasks` (carries **no** candidate column) | "Nothing is waiting to be marked." |
| `/examiner/grading/[id]` Marking | `loadGradingItem()` + rubric + artifacts | "The candidate left this question blank." |
| Results & analytics | `results` **first**, then `schedules` (§0 #4) | "No sitting is visible to you." / "Nothing has been graded yet." |
| `/examiner/schedules/[id]/results` | `scheduleResultsSummary()` + `loadGradingProgress()` + `readScheduleAnalytics()` (cache only — never computed in a request) | "Being computed by the worker." |
| `/examiner/exams/[examId]` Builder | `exams` · `exam_versions` · `sections` · `section_rules` · `validateDraft()` · `accommodations` · `sebConfigStatus()` | "This exam has no version yet." |
| Create examination | `question_banks` + `cohorts`, read on the server | — |
| System settings | `orgs` · `schedules` (zones in use) · `sso_role_mappings` · `claimElevationEnabled()` | "No rule is configured." |
| Audit logs | `listAuditEvents()` → append-only `audit_log` | "Nothing recorded." |

### Ungated

`/login` reads `providerViews()` (slug and label only — no issuer, no client id,
no secret). `/no-access` and `/seb-required` are refusal screens with no data.

**No demo data remains.** The twelve array-of-object literals left in `app/` are
navigation items, readiness step labels, mark bands, FAQ copy, the true/false
option labels and the three type sizes — structure and copy, not rows.

---

## B. Control → endpoint map

### Wired in this pass (the endpoint existed; the control did not)

| Control | Endpoint | Verified |
| --- | --- | --- |
| **SEB panel** — key status, save keys, regenerate, download `.seb` (`app/(examiner)/examiner/exams/[examId]/seb-panel.tsx`) | `GET`/`PUT /api/v1/exam-versions/:id/seb-config`, `GET …/download` | Live: wrote a Config Key → `hasConfigKey: true`, `hasGeneratedConfig: true`; downloaded 1 820 bytes of plist; **asserted the key is absent from the file**; cleared it again |
| **Require Safe Exam Browser** toggle in the exam wizard | `POST /api/v1/exams` → `settings_jsonb.seb.require_seb` | `ExamSettingsInput.seb` accepted it since Pass 11 and nothing ever set it |
| **Accommodations panel** — grant / withdraw extra time | `GET`/`PUT /api/v1/exams/:id/accommodations` | Live: renders the existing `2×` provision; as an org admin the picker is populated |
| **Roles** per person on Student management | `POST /api/v1/admin/users/:userId/roles` | Live: granted `analyst`, saw the `role.grant` audit row carrying the reason, revoked it |
| **SSO role provisioning panel** on System settings | `GET`/`PUT /api/v1/admin/sso/role-mappings` | Live: created a rule, saw it on the screen, removed it; `super_admin` refused with the schema's own message |
| **Window / Cancel this sitting** per schedule row | `PATCH /api/v1/schedules/:id` | Live: changed `late_start_limit_sec` 900 → 1200 → 900 |
| **Claim on open / release on leave** in the marking screen | `POST /api/v1/grading/items/:id/claim` | Integration test extended to assert `status = 'in_review'` and `claimed_by`, then released back to null |
| **Marking outstanding** notice above the release button | `loadGradingProgress()` | The endpoint's own doc comment had described this screen since Pass 8 and nothing read it |

### Already wired (confirmed, not changed)

| Control | Endpoint |
| --- | --- |
| Sign in / Sign out | `POST /api/v1/auth/login`, `/auth/logout` |
| Institutional sign-in | `GET /api/v1/auth/sso/start` → `/callback` |
| Open my exam | `POST /api/v1/me/exams/:scheduleId/attempt` |
| Start / heartbeat / submit | `POST /api/v1/attempts/:id/{start,heartbeat,submit}` |
| Save an answer | `PUT /api/v1/attempts/:id/responses/:itemId` (outbox-queued, idempotency-keyed) |
| Claim this session | `POST /api/v1/attempts/:id/session` |
| Report an integrity event | `POST /api/v1/attempts/:id/integrity` — the browser reports, the **server** counts |
| Consent · identity photographs · periodic stills | `POST /api/v1/attempts/:id/identity/{consent,captures}`, `/snapshots`, `/captures` |
| Phone upload | `POST /api/v1/capture/:token/upload` |
| Answer artifacts | `POST`/`DELETE /api/v1/attempts/:id/items/:itemId/artifacts[/:artifactId]` |
| QR hand-off | `POST /api/v1/attempts/:id/items/:itemId/capture-token` |
| Run my code | `POST /api/v1/attempts/:id/items/:itemId/run` |
| Enter / finish a section | `POST /api/v1/attempts/:id/sections/:sectionId/{enter,finish}` |
| Pause · resume · extend · reopen · unlock | `POST /api/v1/attempts/:id/{pause,resume,extend,reopen,unlock}` |
| Verify · reject · waive identity | `POST /api/v1/attempts/:id/identity/{verify,bypass}` |
| Live board poll | `GET /api/v1/schedules/:id/live` |
| Create a bank · author a question | `POST /api/v1/banks`, `POST /api/v1/banks/:id/questions` |
| Upload a figure | `POST /api/v1/media` |
| Reveal an answer key | `GET /api/v1/question-versions/:id/answer-key` (audited per read) |
| Create an exam · add a section · add a rule · delete a rule/section | `POST /api/v1/exams`, `…/sections`, `POST /api/v1/sections/:id/rules`, `DELETE …` |
| Count a pool | `POST /api/v1/pools/count` |
| Compose a preview paper | `GET /api/v1/exam-versions/:id/preview?seed=…` |
| Publish a version | `POST /api/v1/exam-versions/:id/publish` |
| Export QTI 2.1 | `GET /api/v1/banks/:id/qti-export`, `/exam-versions/:id/qti-export` |
| Import: template · dry run · commit | `GET /api/v1/imports/template[?format=csv]`, `POST /imports/dry-run`, `/imports/commit` — CSV **or** XLSX, one schema and one pipeline |
| Import: stage · review · commit · discard a draft | `POST /api/v1/imports/drafts`, `GET`/`PUT`/`DELETE …/:id`, `POST …/:id/commit` |
| Record a mark | `PUT /api/v1/grading/items/:id` |
| Open an answer file | `GET /api/v1/grading/artifacts/:id` |
| Schedule a window · assign a cohort | `POST /api/v1/schedules`, `POST /api/v1/schedules/:id/assignments` |
| Release results | `POST /api/v1/schedules/:id/release-results` |
| Exports (roster, exams, audit, schedule) | server routes under each console, `no-store` |

**Every `<button>` in `app/` carries a handler, a submit type, or spreads props**
— checked mechanically, with the six hits confirmed as regex artefacts from `>`
inside a `disabled={…}` expression.

---

## C. Role → UI map

The backend has eight roles. Before this pass, **`analyst` belonged to no route
group at all**: `app.is_results_staff()` (migration 0007) has granted the role
`results`, `grades` and `schedule_analytics` since Pass 4, and `allowedGroups()`
returned `[]` — so the one role whose entire purpose is the results screen signed
in and was redirected to `/no-access` with nothing to explain it.

`analyst` was therefore added to `ROUTE_GROUP_ROLES.examiner`. **That widens no
RLS policy**; it is the UI-side half catching up with the authority Postgres
already grants, which is the same judgement Pass 5 recorded when it put
`examiner` into the invigilator group.

| Role | Workspace | Screens offered | Why that set |
| --- | --- | --- | --- |
| `super_admin` | Administrator → Faculty → Invigilator | everything in all three | global scope |
| `org_admin` | Administrator → Faculty → Invigilator | everything in all three | `app.is_org_admin()`; the only role that can read the candidate directory (`profiles_select_org_admin`) or change a role grant |
| `examiner` | Faculty → Invigilator | the full Faculty menu; the invigilator console too, because `app.can_invigilate_attempt()` admits the exam's examiner | Pass 5 |
| `reviewer` | **Reviewer** (Faculty) | Overview · Question bank · Results & analytics · Examinations · Schedules | org-wide READ from the Pass 2 carry-over fix. No authoring (`can_access_bank()` is owner-or-org-admin), no marking (`can_record_mark()` excludes the role), no invigilation (`can_invigilate_attempt()` excludes it) |
| `grader` | **Grader** (Faculty) | Overview · Answer evaluation | `app.can_grade_schedule()` and nothing else. Marking is **blind by schema**: `grading_tasks` holds no candidate column and the role has no `SELECT` on `attempts` |
| `invigilator` | Invigilator | all six invigilation screens | `app.can_invigilate_attempt()` |
| `analyst` | **Analyst** (Faculty) | Overview · Results & analytics | `app.is_results_staff()`. Verified live: signing in redirects to `/examiner`, the sidebar reads "Analyst workspace" and offers exactly `/examiner` and `/examiner/results` |
| `student` | Student | all seven portal screens + the runner + the phone hand-off | `student` only |

Two mechanisms keep this honest, both newly guarded in `tests/unit/roles.test.ts`:

* **`navSectionsFor()`** trims the Faculty menu per role, replacing Pass 0's
  one-off `onlyGrader` special case with a capability map. Two partial roles get
  the UNION of their subsets.
* **`canOffer()`** answers the same question from inside a screen's body. The
  live check that forced this: an analyst's `/examiner` page carried a correct
  two-item sidebar *and three links* into screens the role has no predicate for
  — a trimmed menu beside an untrimmed page is no better than no trimming.
  `/examiner` itself is matched exactly, not as a prefix; treating it as a prefix
  made every `/examiner/*` route allowed for every role, which the tests caught.

New guards:

| Guard | What it refuses |
| --- | --- |
| every seeded role lands somewhere | a role in `RoleKey.options` whose `allowedGroups()` is empty — so a role added next year fails on the day it is added, not on the day somebody is given it |
| every nav item's route exists | a nav `href` with no `app/(group)/…/page.tsx`, checked against the filesystem. Proved to fail by renaming `/admin/audit` |
| per-role menu subsets | authoring or marking appearing in a reviewer's or an analyst's menu |
| `canOffer()` | the Faculty overview offering "Create examination" or "Marking" to a role that cannot use them; a sibling route matched by prefix |

A **demo `analyst` account** was added to the seed
(`analyst@demo.exam-portal.test`), for the reason Pass 8 added a grader and
Pass 9 a second candidate: "every role has a usable UI" is only testable with a
session holding that role **and nothing else** — an administrator's session
reaches the same screen for a different reason and would pass with the analyst
locked out entirely.

---

## D. Removed, and why

Nothing was removed in this pass. The prototype port had already removed every
demo affordance, and §3 of `docs/PROTOTYPE-PORT-VERIFICATION.md` records each
with its reason. Re-confirmed as absent here, because the brief asks for zero
simulation specifically:

| Reference affordance | Status | Reason |
| --- | --- | --- |
| `warningMenu()` **warning simulator** | absent | The warning count is the server's, taken in the transaction that records the event. A control injecting one would corrupt the audit trail **and could end a real candidate's paper.** |
| Login "Preview role" select | absent | A role is a grant in `user_roles`. A control that appeared to let somebody choose one at the sign-in screen would misdescribe the one thing a login form must not. |
| Login "Campus lab access code" | absent | There is no lab-code grant. |
| `students()` Add student | absent | A candidate is an auth user provisioned by the directory or on first institutional sign-in. **Roles** (§B) changes an existing account's access; it does not invent accounts. |
| `policies()` / `settings()` editable toggles | read-only facts | Deployment configuration is a deploy; examination policy is a new published version. Both auditable; a console switch would make neither. The one genuinely configurable thing on `settings()` — which directory group grants which role — is now editable, because it is a table an administrator changes and every change is audited. |
| `builder()` upload toggles | states the facts | Capture methods are a property of the question TYPE. |
| Demo data everywhere | real rows through RLS | There is no demo mode. |
| `csv()` built in the browser | server routes, `no-store` | A download built from a page's props drifts from the database. |

Two things the reference lacks and this portal must have, kept: a **Sign out**
control, and **Live** as a status.

Only one thing changed shape rather than being removed: the accommodations
panel's empty picker now names *which role* can populate it
(`profiles_select_org_admin` is the only policy returning somebody else's
profile), instead of saying only that it is empty.

---

## E. Add-later list — prototype features with no backend

Each would need real backend work. None was built in **this** pass.

**#1, #2 and #10 have since been built** — see
`docs/PARITY-BACKLOG-VERIFICATION.md` for #2 and #10 and
`docs/CANDIDATE-PROVISIONING.md` for #1. Their rows below are kept as written,
with the outcome recorded beside each, because what they SAID was needed is the
record of why they were on this list.

| # | Feature | What it would do | Backend it would need |
| --- | --- | --- | --- |
| 1 | ~~**Candidate provisioning from the console**~~ **BUILT** | Create a candidate account and enrol them, without the directory | Auth admin API behind an audited org-admin RPC; an invite/first-password flow; a duplicate-identity policy. Deliberately refused so far — inventing accounts from an examination console is not a capability it should grow. → Built for the case the refusal did not cover: an **external** candidate with no institutional address, who will never appear in the directory or at the IdP. Migration `0022` (`profiles.phone` + three functions); the role key is a LITERAL inside `provision_candidate()`, so no field or argument can elevate. Individual and bulk (CSV/XLSX through the question import's own reader), dry-run → commit, duplicates skipped and reported, a credential CSV that works with `EMAIL_PROVIDER=none`, and a worker welcome email carrying a set-password link and never a password. |
| 2 | ~~**Cohort management**~~ **BUILT** | Create a cohort, add and remove members | `cohorts` and `cohort_members` exist with full grants and policies; there is no create/update endpoint and no screen. `deleteAssignment()` is a **service with no route** — the nearest thing to shovel-ready on this list. → Five routes, a service, a screen in both consoles and migration `0020` (ONE column: `status`). No policy or grant changed. There is deliberately no DELETE endpoint: `assignments.cohort_id` cascades, so archiving retires a cohort instead. |
| 3 | **Campus centres and seat allocation** | Bind a sitting to a lab, allocate seats, print a seating plan | `schedules.centre_id` exists and is read; there is no `centres` table, no seat model and no allocation. |
| 4 | **Editing a published paper's policy** | Change duration or warnings after publication | Structurally refused: a trigger freezes a published version. A real version would be "clone to a new version and re-point the sitting", which is a scheduling and candidate-notification problem, not a form. |
| 5 | **Alt-text correction on an existing figure** | Fix a description without re-uploading | `PATCH /api/v1/media/:assetId` **exists** and has no control. Not wired here because content addressing makes alt text per-IMAGE (Pass 7) and editing one changes it for every question using it — that needs a decision about frozen versions first. |
| 6 | **Retention purge from the console** | Delete one attempt's captures on request | `POST /api/v1/attempts/:id/captures/purge` **exists**, driven by the worker's sweeper. A console button needs a subject-request workflow and a rule about purging an unresolved integrity case. |
| 7 | **Notifications as records** | Real per-user notifications with read state | The bell renders exactly what the layout already loaded (next sitting, identity check outstanding) and says so when empty. Real ones need a `notifications` table, a fan-out and a read-state write. |
| 8 | **Candidate-facing exam chat / raise hand** | A candidate asks an invigilator a question mid-paper | No messaging model at all. Needs a table, a live channel, and a policy on what an invigilator may say to one candidate. |
| 9 | **Reinstating a cancelled sitting** | Un-cancel | Not offered: candidates and invigilators have been told it is off, so bringing it back is a new sitting with a new window. A real version needs a notification trail. |
| 10 | ~~**Per-sitting exports**~~ **BUILT** | Marksheet / attendance / incident CSV per sitting | The four existing exports are console-wide. Per-sitting ones are small server routes but need a decision on what a marksheet may contain before release. → **The decision: nothing.** The marksheet carries released rows only and is REFUSED with a 409 when nothing on the sitting is released. Attendance lists every assigned candidate (`ASSIGNED_NO_ATTEMPT`, never "absent"); incidents are `integrity_events`, counted and uncounted. Audited as `schedule.export`. |
| 11 | **Analytics beyond two reports** | Cohort comparison, item drift over sittings, grade boundaries | `schedule_analytics` caches `score_distribution` and `item_difficulty` only. Anything cross-sitting is a new `kind`, a new worker computation and a new payload contract. |
| 12 | **Third-party proctoring providers** | Commercial proctoring as a plugin | Explicitly out of scope in BUILD-SPEC §14; they extend the same engine as plugins. |

### Endpoints with no dedicated control, by design

Not gaps — these are read endpoints whose screen reads the **same service**
server-side, which is the better surface:

`GET /api/v1/me`, `/me/exams`, `/me/results`, `/audit`, `/grading/queue`,
`/banks/:id/questions`, `/exams/:id/versions`, `/exam-versions/:id/sections`,
`/schedules`, `/schedules/:id/results`, `/schedules/:id/assignments`,
`/exams`, `/attempts/:id`, `/attempts/:id/sections`, `/attempts/:id/review`,
`/auth/sso/providers`. They remain available for integrators.

`GET /api/v1/attempts/:id/seb` is read by the proxy-gated runner path, not by a
control. `GET /api/v1/exam-versions/:id/validate` is read by the builder page
through `validateDraft()`.

---

## F. One test fixed

`tests/integration/security-posture.test.ts` → "every core table carries exactly
the grants its policies need" **could never pass**. `querySql()` runs psql with
`-F|` and splits each line on that separator; the probe built each row as a
single cell `'orgs|authenticated|select|' || has_table_privilege(…)`, so the cell
arrived already shredded, every lookup missed, and the matrix reported all 41
pairs as wrong — *including the ones it wanted FALSE*, which is the shape of a
lookup failure rather than a grant failure, and is how it was found.

The probe now returns four columns and lets the separator do the splitting it is
there for. **The grants were correct all along** — this was a broken assertion,
not a broken database. Proved to fail by flipping one expectation: it then
reports exactly that one pair.

This is the repo's own "prove a guard can fail" rule earning its place a third
time. A guard that has never been seen to fail is a guard nobody has tested — and
one that has never been seen to *pass* is worse.

---

## G. Files changed

**Defects** — `app/_screens/overview-screen.tsx`, `settings-screen.tsx`,
`results-screen.tsx`, `banks-screen.tsx`.

**Role parity** — `lib/contracts/rbac.ts` (`analyst` → examiner group),
`app/_components/console-nav.ts` (capability map + `canOffer()`),
`app/_screens/overview-screen.tsx`, `supabase/seed/seed.mjs` (demo analyst).

**New surfaces** — `app/(examiner)/examiner/exams/[examId]/seb-panel.tsx`,
`accommodations-panel.tsx`, `app/_screens/sso-mappings.tsx`, `role-grant.tsx`,
`schedule-actions.tsx`; wired into `exams/[examId]/page.tsx`,
`settings-screen.tsx`, `students-screen.tsx`, `schedules-screen.tsx`,
`exam-wizard.tsx`, `grading/[attemptItemId]/marking-screen.tsx`,
`schedules/[scheduleId]/results/{page.tsx,results-console.tsx}`.

**Tests** — `tests/unit/roles.test.ts` (21 → 35), `tests/integration/manual-grading.test.ts`
(claim/release status), `tests/integration/security-posture.test.ts` (§F).

Every `data-testid` in the repository is unchanged; the new controls add their
own.
