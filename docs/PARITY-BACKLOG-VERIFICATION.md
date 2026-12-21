# Parity backlog §E — cohort management, per-sitting exports, CSV import

Three items taken off the add-later list in `docs/BACKEND-FRONTEND-PARITY.md`:
**§E #2 cohort management**, **§E #10 per-sitting exports**, and the
structured import's second input format — the one the prototype's own card has
always advertised (`CSV / XLSX`, `accept=".csv,.xlsx"`) and the port never
built.

Scope: endpoints, screens and tests, wired to real data. **No RLS policy was
created, altered or dropped. No grant was issued or revoked.** One migration
(`0020`) adds one column and does neither.

Gate: `typecheck` · `lint` · `test` · `build`, all green. Verified live against
the running application; what was exercised is in §5.

---

## 0. What each item needed, and what it got

| | Backend before | What was missing | What was built |
| --- | --- | --- | --- |
| **#2 Cohorts** | `cohorts` + `cohort_members`, four policies each and full grants since migration 0001; read by `assignments` on every sitting since Pass 2 | an endpoint, a screen, and one column (`status`) | 5 routes, a service, a shared screen in both consoles, a nav item, migration `0020` |
| **#10 Exports** | `attempts`, `results`, `integrity_events` with staff read policies; four console-WIDE exports | per-sitting routes, and **a decision about what a marksheet may contain before release** | 3 routes, a service, a panel on the per-sitting results screen |
| **CSV import** | the whole XLSX pipeline (Pass 1), shared by the PDF (Pass 6) and QTI (Pass 13) paths | a reader, a template, and container hardening the `.xlsx` path never had | `csv-reader.ts`, `tabular.ts`, `workbook-guard.ts`, a CSV template |

---

## 1. §E #2 — cohort management

### Endpoints

| Method | Route | Policy that decides |
| --- | --- | --- |
| `GET` | `/api/v1/cohorts` | `cohorts_select_own_org` (org-wide read) |
| `POST` | `/api/v1/cohorts` | `cohorts_insert_staff` |
| `GET` | `/api/v1/cohorts/:id` | `cohort_members_select_*` |
| `PATCH` | `/api/v1/cohorts/:id` | `cohorts_update_staff` |
| `POST` | `/api/v1/cohorts/:id/members` | `cohort_members_insert_staff` |
| `DELETE` | `/api/v1/cohorts/:id/members/:userId` | `cohort_members_delete_staff` |

Every write goes through the **caller's own** client. `lib/services/cohorts`
contains no service-role client and no role list used as a gate: a reviewer, an
analyst, a grader, an invigilator and a student are all refused by Postgres
without the service knowing their names.

### Migration `0020` is one column

`alter table public.cohorts add column status text not null default 'active'`
plus its CHECK. No policy, no grant, no function, no index. The existing
TABLE-level grant covers the new column — asked of the live catalog rather than
assumed, and now asserted by `security-posture.test.ts` ("a column added to
cohorts is covered by the table grant, with no grant of its own"), because
`profiles` in this same schema has COLUMN-level UPDATE and a new column there
would arrive unwritable.

Both directions were **run**, not read: applied, rolled back, re-applied.

### There is no DELETE endpoint, deliberately

`cohorts_delete_admin` exists and an org admin could use it. It is not offered
because `assignments.cohort_id` is `ON DELETE CASCADE` (migration 0004):
deleting a cohort silently removes its assignment from every scheduled sitting,
including one that opens tomorrow, and leaves any attempt already pre-created
behind with nothing explaining why its candidates are no longer assigned.

Un-assigning a sitting is a decision about an **exam** and belongs on the
schedule, where `assignment.delete` audits it. Retiring a cohort is
`status = 'archived'`, which is reversible — last year's Section A still names
who sat last year's paper. The dialog says all of this where the Delete button
would have been.

### Audit

`cohort.create`, `cohort.update`, `cohort.member_add`, `cohort.member_remove`.
The first, third and fourth have been in `AuditAction` since Pass 0 with nothing
emitting them; **`cohort.update` did not exist at all**, which is the Pass 13
trap — `recordAuditEvent()` validates against a closed enum and returns an error
the caller logs and ignores, so a missing action is silently not audited.

`cohort.update` carries the BEFORE state, because "Section A was archived" is
only useful beside what it was called when it happened.

### Who sees the controls

`MANAGE_ROLES` in `cohorts-screen.tsx` is exactly the three roles the four write
policies name (`super_admin`, `org_admin`, `examiner`) and decides ONE thing:
whether to render the controls. A reviewer or an analyst reaching the URL gets
the list — which `cohorts_select_own_org` genuinely grants them — and a sentence
naming who can change it. `FACULTY_SUBSET` lists `/examiner/cohorts` for none of
the partial roles, so `navSectionsFor()` omits the menu item and `canOffer()`
agrees from inside the screen.

### The asymmetry the integration suite pinned

`cohorts` is org-wide readable and `cohort_members` is not
(`cohort_members_select_staff` names four roles, not everyone). So a refused
RENAME is a 403 ("you can see it, you may not change it") and a refused member
REMOVE is, for an analyst, a 404 ("there is no such row as far as you are
concerned") — and for an **invigilator**, who can see the roll and not change
it, a 403. Both are the truth about what that session can observe; the
asymmetry is the policies', not the service's. Asserting the 403 branch with the
analyst would have passed while the branch was wrong, which is why the
invigilator case exists.

---

## 2. §E #10 — per-sitting exports

| Route | Contains |
| --- | --- |
| `GET /api/v1/schedules/:id/exports/attendance.csv` | every ASSIGNED candidate against their attempt status |
| `GET /api/v1/schedules/:id/exports/marksheet.csv` | **released results only** |
| `GET /api/v1/schedules/:id/exports/incidents.csv` | `integrity_events` for the sitting, counted and uncounted |

All three `no-store`, all three read as the caller.

### The content rule, which is what §E #10 was actually blocked on

> "Per-sitting ones are small server routes but need a decision on what a
> marksheet may contain before release."

**The answer is nothing.** A held result has `released_at is null` because a
human has not yet decided the cohort may know. Staff CAN read one on screen —
somebody has to look at the marks before deciding to publish them — but a CSV is
a copy that leaves the building, and it is the easiest thing in this portal to
forward to a candidate by accident.

So: the marksheet is **refused** with a 409 and a sentence when nothing on the
sitting is released, and contains only released rows when something is. Filtered
twice — in SQL and again in memory — so a refactor of either cannot quietly
widen it. An empty file with a header row would be a worse answer than a
refusal: a staff member opening it reads "nobody scored anything", which is a
claim.

**A refusal leaves no audit row**, because nothing was disclosed.

### Two further decisions

* **`ASSIGNED_NO_ATTEMPT`, not `ABSENT`.** A candidate with no attempt row did
  not open the paper in this portal; whether they were in the hall is an
  invigilator's observation and the file cannot know it. Pass 6's "flag, never
  guess", applied to a register. The attendance list is the union of assigned
  candidates and attempts, so an absence is visible at all — a register built
  from `attempts` alone cannot show one, which is the one thing a register is
  for.
* **A name appears only where RLS returns it.** `profiles_select_org_admin` is
  the only policy returning somebody else's profile, so an administrator's file
  is named and an examiner's carries candidate IDs with the name column EMPTY —
  left empty rather than filled with the ID, which would be a heading saying
  something untrue. Asserted both ways in one test, because "the column is
  empty" is also what a broken join looks like.

### The staff gate, and why it is not RLS

`schedules_select_assigned` lets an assigned CANDIDATE read their own sitting —
the student portal depends on it. So RLS alone does not refuse a candidate who
calls these routes: they would get a one-row "attendance sheet" of themselves.
Not a disclosure, but a misleading artefact and noise in the trail.
`STAFF_ROLES` mirrors `app.is_results_staff()` exactly and answers only
"is a staff report a report at all for this caller". **Found by the integration
suite asking what a candidate got, not by review.**

### Audit

`schedule.export`, one row per download, naming the report, the row count and
the filename — for the reason `qti.export` exists and the console-wide exports
do not have one: a marksheet is one sitting's released marks against named
candidates, the most disclosive file this portal produces.

---

## 3. CSV alongside XLSX

### One schema, two formats

`lib/services/imports/tabular.ts` is the **whole** of the difference. Above it
`dryRunImport()` and `commitImport()` do not know which was uploaded; below it
neither reader knows what a question is. Everything after — header matching, the
three validation layers, `toBatchRow()`, `import_questions_batch()` — is
literally the same code, which is the only way the claim stays true as both
change. The same move Pass 6 and Pass 13 made for their sources.

The integration suite proves it the way Pass 6 proved the PDF path: import the
same content both ways and compare the stored `question_versions` **field for
field, answer keys included**, across every type the sample sheet covers.
Quoted, unquoted and semicolon-separated CSVs all land identically.

### The format is decided by the BYTES

`file.name` is whatever the browser sent. A zip named `.csv` is reported as what
it is rather than decoded as text into a hundred incomprehensible per-row
errors. Pass 7's mime rule, applied to a spreadsheet.

### The container guard the `.xlsx` path never had

An `.xlsx` is a zip from a stranger, and Pass 13 established the rule for that
format: decide from the **central directory**, against declared sizes, BEFORE
inflating. `./zip.ts` already implemented it for QTI packages and a workbook
deserves no less. `workbook-guard.ts` runs first, the library second, and
refuses three things:

* a **zip bomb** — entry count, per-entry and total uncompressed bytes, ratio;
* a **macro-bearing workbook** — `xl/vbaProject.bin`, found in the ARCHIVE, so
  renaming an `.xlsm` to `.xlsx` changes nothing;
* a **password-protected or legacy workbook** — an OLE2 compound document, named
  as what it is rather than reported as "could not be read as a spreadsheet".

**It is not `ARTIFACT_SCANNER`.** That provider inspects candidate ANSWER files
and refuses the ZIP signature outright, on sight; running a workbook through it
would refuse every `.xlsx` ever uploaded. Different files, different threat
model. Recorded because "reuse the artifact scanner" is the obvious-looking
thing to do and it is wrong.

### Two extensions were dropped

`.xlsm` and `.xls` were accepted by the Pass 1 regex and are not any more — a
deliberate narrowing. An `.xlsm` IS a macro payload; an `.xls` is BIFF, not an
archive, so NONE of the container limits can apply to it and a macro inside a
compound document cannot be found by looking for an entry path. Both refusals
name the format and say what to do, because the author is one Save As away from
a file that works.

### Template in both formats

`importTemplateBytes()` and `importTemplateCsvBytes()`, generated from the SAME
`TEMPLATE_HEADERS` and `TEMPLATE_EXAMPLES` — "identical column meaning" is true
by construction, not by maintenance. The CSV carries a BOM on purpose: without
it Excel opens UTF-8 in the system code page and `m/s²` arrives as `m/sÂ²`, and
`readCsv` strips it again on the way in.

---

## 4. Defects found by running the thing

| # | Defect | How it showed | Fix |
| --- | --- | --- | --- |
| 1 | **A clean CSV preview failed at commit.** The wizard echoed the preview's REPORTED `sheetName` back; a CSV has no sheet, so the report is a description (`CSV (comma-separated)`) and sending it asked the server to select a sheet by that name | dry run said "3 rows, 3 valid", commit said "the sheet could not be read" — a preview and a commit disagreeing about the same bytes, the one thing the shared pipeline exists to prevent | both halves: the wizard sends its own INPUT (the fingerprint already pins the bytes, so "the first sheet" resolves identically), and `readTabular` accepts its own descriptor back while still refusing a real sheet name. Regression test for each half |
| 2 | **Every per-row dialog in the portal refused to wrap its text.** `.table` sets `white-space: nowrap` and every per-row action opens its dialog from a button inside a `<td>`, so the dialog inherits it: a 620px panel with 2 000px of content and a horizontal scrollbar | rendering the cohort rename dialog | `.modal-back { white-space: normal; text-align: initial }`. Fixed on the backdrop so it covers every dialog — Roles, Window / Cancel, Members, Rename — present and future, rather than on the one that showed it. **This was pre-existing**: `role-grant.tsx` and `schedule-actions.tsx` had it too, with content short enough not to notice |
| 3 | **An examiner's member picker showed one candidate: themselves.** `profiles_select_own` returns the caller's own row to everyone, so a "candidate directory" of one staff account rendered — and the sentence naming the role that CAN populate it never appeared | signing in as an examiner and opening it | the picker is empty unless a SECOND profile came back, so the honest empty state shows |
| 4 | **A staff report answered a candidate with themselves.** `schedules_select_assigned` is what let it through | the integration suite asking what a candidate got | `STAFF_ROLES`, mirroring `app.is_results_staff()` |

(2) and (3) are the Pass 14 rule earning its place again: **render the page
before believing the stylesheet** — and before believing a query's shape.

---

## 5. Verified live

Against the running application, signed in as each role in turn.

**Cohorts** — as `org_admin`: created "BTech CSE 2026 — Section B" (tile 1 → 2);
opened the member picker, which listed the real directory with role and status
badges; added Dev Student (row read "Members (1)", the picker dropped them);
removed them again; archived the cohort (Active 1 / Archived 1, badge
`archived`). Confirmed the archived cohort **disappeared from the schedule
picker** on Schedules & batches and that the Eligible-cohorts tile fell to `01`.
Confirmed four audit rows — `cohort.create`, `cohort.member_add`,
`cohort.member_remove`, `cohort.update` with before `{active}` and after
`{archived}`. As `examiner`: the create panel and both row controls render, the
member list shows IDs with "name not visible to your roles", and the picker
shows the empty state naming `profiles_select_org_admin`.

**Exports** — built a real sitting through the application's own services (two
assigned candidates, one sits, two integrity signals, submit, grade). Before
release: the Marksheet control renders as "Marksheet — not released" and the
route answers `{"error":"Results have not been released for this sitting…"}`
with **no `schedule.export` audit row**. Released from the console (Released 1,
Held 0): the control becomes a full button, the note changes to "1 result is
released", and the file downloads. Contents checked:

* `attendance` — both assigned candidates, `SUBMITTED` with real timestamps and
  `ASSIGNED_NO_ATTEMPT` for the one who never opened it;
* `marksheet` — one row, `Released (UTC)` populated;
* `incidents` — two `window_blur` rows, the first `counted=yes` with warning
  number 1 and the second `counted=no` with none, which is Pass 5's coalescing
  visible in the file.

As `examiner`, the same attendance export came back with the **name column
empty** and the IDs present; as `org_admin` the names were filled. Three
`schedule.export` audit rows with row counts 2, 1 and 2.

**CSV import** — downloaded the CSV template (BOM present, same 18 columns as
the workbook). Uploaded a three-row CSV: preview read "Sheet
`CSV (comma-separated)` · 3 rows · 3 valid" with types, answers and marks;
confirmed; "3 questions and 3 versions were written", audit event #12848; the
three rows verified in `question_versions` with the right types and marks.
Uploaded a malformed CSV: three per-row errors (`unknown type "not_a_type"`,
`stem is required`, `"Z" is not one of the options (A, B)`), no confirm button,
nothing written.

---

## 6. Files

**Migration** — `supabase/migrations/0020_cohort_status.sql` and its rollback.

**Contracts** — `lib/contracts/cohorts.ts` (new), `audit.ts` (`cohort.update`,
`schedule.export`), `imports.ts` (`text/csv`), `index.ts`.

**Services** — `lib/services/cohorts/index.ts`, `lib/services/exports/{schedule,csv}.ts`,
`lib/services/imports/{csv-reader,tabular,workbook-guard}.ts` (all new);
`lib/services/imports/index.ts` (two formats, narrowed extensions).

**Routes** — `app/api/v1/cohorts/**` (4 files),
`app/api/v1/schedules/[scheduleId]/exports/**` (4 files),
`app/api/v1/imports/template/route.ts` (`?format=csv`).

**Screens** — `app/_screens/{cohorts-screen,cohort-controls}.tsx` (new),
`app/(admin)/admin/cohorts/page.tsx`, `app/(examiner)/examiner/cohorts/page.tsx`,
`app/(examiner)/examiner/schedules/[scheduleId]/results/schedule-exports.tsx`;
wired into `students-screen.tsx`, `schedules-screen.tsx`, `import-screen.tsx`,
`import-wizard.tsx`, the results `page.tsx`, both `exams/new/page.tsx`,
`console-nav.ts`, `app/globals.css`, `app/_screens/csv.ts`.

**Tests** — `tests/integration/{cohorts,schedule-exports,import-csv}.test.ts`,
`tests/unit/import-csv-reader.test.ts`, `tests/fixtures/spreadsheets.ts` (new);
`tests/unit/roles.test.ts` (+2), `tests/integration/security-posture.test.ts`
(+1), `tests/integration/import.test.ts` (one message updated with the accepted
formats).

Every existing `data-testid` is unchanged; the new controls add their own.
