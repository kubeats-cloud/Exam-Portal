# Pass 6 — PDF-assisted question import · verification

Built to `docs/BUILD-SPEC.md` §8 path 2, on top of Pass 5. This completes the
ingestion half of §14's "Pass 5 — integrity + PDF import", which Pass 5 split in
two so each migration carried one concern.

---

## 1. The governing rule

**Nothing auto-publishes.** §8 says it in bold and it is the whole shape of this
pass: a parsed document produces *drafts*, and a draft becomes questions only
when a human has read every one of them and pressed confirm.

That is not a convention in the UI. It is where the code ends:

| Claim | Why it holds |
|---|---|
| The worker cannot publish | `worker/processors/import-parse.ts` contains no call to `import_questions_batch` or to anything that writes `questions`. Its last act is `complete_import_draft(… 'ready')`. |
| The API cannot publish | the only route that writes questions is `POST /imports/drafts/:id/commit`, whose handler validates and delegates |
| The database refuses | `commit_import_draft()` raises unless the draft is `ready`, and the update guard refuses to let anyone *put* it there except the worker |
| A reviewer cannot be rushed past it | the confirm button is disabled until every question has text, two options and an answer, and the server re-validates all of it anyway |

The second rule, and the one that shapes the parser: **flag, never guess.**
Where the document does not state an answer, the draft comes back with an empty
`correct` and `needs_answer_key` — not with "A" because A is a common answer. A
plausible wrong key that nobody questioned is a worse outcome than an obvious
gap, and the gap is what a reviewer in a hurry will actually notice.

---

## 2. One import, two doors

The brief asks that a PDF import write "byte-for-byte on the same path as XLSX".
It does, and not by being careful — by being the same code.

```
XLSX:  bytes → readSheet → ┐
                           ├→ mapCellRows() → mapRow() → Zod → lib/engine
PDF:   bytes → readDocument → structureQuestions → review → draftRowToCells → ┘
                                                                              ↓
                                               toBatchRow() → import_questions_batch()
```

`mapCellRows()` is the function `parseWorkbook()` already called; Pass 6 lifted
it out and gave it a second caller. A reviewed draft question is turned into a
row of the XLSX template (`draftRowToCells`) and pushed through the identical
header mapping, the identical `mapRow()`, the identical Zod shapes, the identical
`lib/engine` semantic checks and the identical duplicate-reference sweep. The
arguments that reach `import_questions_batch()` are then the same bytes whichever
document they came from.

**Proven, not asserted.** `tests/integration/pdf-import.test.ts` §3 imports the
same four questions down both paths into two banks and compares the stored rows
field by field — type, stem, payload, marks, negative marks, tags, difficulty,
status, version **and the answer keys**, read through `get_answer_key()` because
Pass 1's rule is that there is no other way to read one and a test is not an
exception to it:

```ts
expect(fromPdf).toEqual(fromXlsx);
```

If someone later "improves" one path, that assertion is what breaks.

---

## 3. The dependency: `unpdf`

The brief asked for a maintained, audit-clean PDF text library and for the
alternative to be flagged rather than for a vulnerable transitive dependency to
be pulled in. `npm audit --audit-level=high` stays at **0**.

| Candidate | Unpacked | Deps | Verdict |
|---|---|---|---|
| **`unpdf` 3.1.0** (MIT, unjs) | **2.5 MB** | **0** | chosen |
| `pdfjs-dist` 6.5 (Apache-2.0, Mozilla) | 37 MB | 0 | same engine, fifteen times the weight: it ships the full web viewer, WASM decoders, CMap tables and standard-font files to call one function |
| `pdf-parse` 2.4 | 21 MB | `pdfjs-dist`, **`@napi-rs/canvas`** | pulls a *native binary* that text extraction has no use for |

`unpdf` is Mozilla's pdf.js packaged for servers — the same decision as Pass 1's
`@e965/xlsx`: take the maintained distribution of the right engine rather than
the raw thing or an abandoned wrapper. It also happens to provide exactly what
this pass needs and nothing else does: `extractTextItems()` with positions (so
lines can be rebuilt properly), and `inspectPages()` for text length and image
coverage per page, which is how a scan is detected and how figures are flagged
without extracting them.

If a high-severity advisory ever lands on it, the move is to vendor the
text-extraction path or drop the feature — not to accept the advisory. That is
recorded in `pdf-text.ts` beside the choice itself.

### The file is data

A PDF is a program format. The defences, in the order they matter:

- **Nothing is executed because nothing is asked for.** Document JavaScript
  reaches a caller only through `getJSActions()` / OpenAction / annotation
  actions; none is read. `extractAttachments()` is never called, so an embedded
  file stays embedded. That is the real guarantee.
- `enableXfa: false` — an XFA document is detected and refused, never
  interpreted.
- `useWorkerFetch: false` — no CMap, standard-font or ICC fetch over the network.
- `useWasm`, `isOffscreenCanvasSupported`, `isImageDecoderSupported` all `false` —
  no image decoding, no canvas. Nothing here renders.
- the source is always a `Uint8Array` — never a URL, never a path.
- every loop is bounded (120 pages, 20 000 items a page, 2 M characters) and the
  whole read is bounded at 60 s.

Two things in that list are worth their own note, because both were written the
other way first:

- **`isEvalSupported` is not set.** Older pdf.js compiled font programs with
  `new Function` and took that flag to disable it; the build behind `unpdf` has
  no such path and the option is gone from `DocumentInitParameters` entirely.
  Setting it would be reassuring and inert — exactly the kind of control this
  codebase has twice found and removed (`current_user`, `revoke … from public`).
- **`useSystemFonts` is left at its default.** Turning it off was the first
  instinct, and it was wrong: a local font-metrics read is not a vector worth
  closing, and without it pdf.js has no glyph widths for the non-embedded
  standard fonts nearly every question paper uses. It warned on every parse and
  fell back. Security theatre that degrades the text a reviewer has to trust is
  a bad trade twice over.

---

## 4. Migration 0009

`supabase/migrations/0009_import_drafts.sql`, rollback in
`supabase/migrations/rollback/0009_import_drafts.down.sql`.

**Tables**

- `import_drafts(id, bank_id, org_id, uploader_id, source_filename, source_kind,
  source_bytes, fingerprint, status, rows_jsonb, notes_jsonb, total_rows,
  flagged_rows, error, committed_at, committed_questions, audit_event_id, …)`
- `import_draft_files(draft_id pk, data bytea, created_at)` — the transient
  upload bytes.

**Three structural decisions**

1. **`commit_import_draft()` is SECURITY INVOKER, and it has to be.** It calls
   `import_questions_batch()`, which is itself INVOKER so every insert inside it
   is subject to RLS and the 0002 policies. A DEFINER wrapper would run it as the
   function's owner — who is the table owner and therefore *bypasses RLS* — so
   "the two paths have the same authorisation" would be false while looking true.
   The price is that `authenticated` needs an UPDATE grant on `import_drafts`,
   which is why a **trigger** decides which updates are legal rather than a grant.
   Both writes are still one transaction: a plpgsql body is one transaction, so
   if the batch raises on the last row the draft never flips to committed, and if
   the flip fails the questions roll back with it.

2. **The uploaded bytes live in their own table with no grant to
   `authenticated` at all**, and are deleted the moment parsing finishes. The
   Pass 1 `answer_key_jsonb` experience is the reason it is a table and not a
   column: a protected *column* makes `select('*')` fail at runtime and needs a
   mechanical guard to keep it out of the app, while a protected *table* simply
   is not reachable. Deleting them is not tidiness — an unreleased question paper
   is among the most sensitive objects this system handles, and keeping a copy of
   every one of them indefinitely would be a confidentiality surface with nothing
   on the other side of the ledger.

   Deliberately **not** Supabase Storage. Storage is right for media that
   outlives a request; these bytes live for seconds and are already in the same
   transaction as the draft. If uploads stop being a handful a day, this is the
   thing to move.

3. **The RLS predicate is inlined, not extracted into a helper** — the Pass 2
   lesson. An RLS policy must never re-query its own table through a STABLE
   function. An `app.can_access_import_draft()` was written first and deleted:
   dead code in a security migration is worse than a repeated predicate.

**Who may see a draft:** the uploader, or an org admin, and only with write
access to the bank. Deliberately *narrower* than `app.can_read_bank()`, which
Pass 1 widened to include a reviewer org-wide. A reviewer may read the bank's
published questions and even their answer keys; a draft is somebody else's
half-checked parse, and reading it over their shoulder is a different thing.

**Who may start one:** `app.can_access_bank()` **and** `app.is_authoring_role()`,
checked at the UPLOAD rather than at the commit. A reviewer can never author, so
offering them work that cannot be finished would be worse than refusing it. (The
XLSX path still lets a reviewer run a dry-run that they could not commit; that is
pre-existing and out of scope here, noted in §9.)

**Proven both directions** against local Supabase:

```
supabase migration up        → 31 tables (+2), 47 public functions (+8),
                               2 policies, 0 functions callable by anon
node scripts/db-rollback.mjs → 29 tables, 39 functions, 0 callable by anon,
                               import_questions_batch intact
supabase migration up        → re-applies cleanly
npm run db:types             → regenerated
```

The rollback drops only what 0009 added: no existing function is replaced and no
existing table is altered, so it is a clean reverse. The questions a PDF import
already created stay — which is the point of them having gone through
`import_questions_batch()`: they are ordinary versioned questions and owe nothing
to this migration. The `audit_log` rows stay too.

---

## 5. Security patterns carried forward

Every one of the eight new functions in `public`:

- authorises with `app.is_system_caller()` (the four worker-only ones) or with
  the `app.can_*` / `app.is_*_role` predicates. **No `current_user` anywhere.**
- has **both** revokes — `from public` for SQL's implicit PUBLIC grant and
  `from anon` for Supabase's named default-privilege grant — before being granted
  narrowly.

Both Pass 5 guards stay green with the new surface:

- `tests/unit/sql-security-guards.test.ts` — 55 cases, reading the migrations the
  way Postgres applies them and checking every function's final body and grants;
- the live check, asked of the database:
  `has_function_privilege('anon', p.oid, 'execute')` over every function in
  `public` → **0**, and `tests/integration/pdf-import.test.ts` §1 additionally
  calls each new RPC as `anon` and as a signed-in examiner and requires a refusal.

`import_draft_files` is unreadable from any session: not by policy, by grant.

---

## 6. The parser

`lib/services/imports/pdf-structure.ts` — pure, no I/O, no PDF library, 36 unit
tests. `lib/services/imports/pdf-text.ts` is the only module that touches
`unpdf`, and the only one that must run in the worker.

**Lines are rebuilt from positioned runs**, not taken from the extractor's merged
text. A real PDF splits one printed line into many runs — per font change, per
kerning pair, sometimes per word — and whether it marks a line end depends on the
producer. Grouping by vertical position is what the eye does and the only
grouping that survives InDesign, LaTeX and Word alike; a space is inserted where
the horizontal gap is wide enough to be one, without which "What is the SI unit"
arrives as "WhatistheSIunit".

**What it recognises:** `1.` · `1)` · `Q1.` · `Q 1)` · `Question 7:` for a
question; `(A)` · `A.` · `A)` · `[a]` for an option; `Ans: B` · `Answer - C` ·
`Correct answer: (D)` · `Key: B` inline; an `ANSWER KEY` section at the end
parsed as `1. B 2. C`; `[4 marks]` lifted out of the stem; page furniture
("Page 2 of 7", "[Turn over]") dropped rather than glued to a stem.

**What it refuses to do:** infer. A bare `2026` in a header is not question 2026
(the number must be followed by a separator *and* text). A stray header before
the first question is dropped rather than appended to something plausible. The
type is always `mcq_single`: a marking scheme is the examiner's decision, not
something to read off a layout.

**The flags**, and the two that block a commit:

| Flag | Blocking |
|---|---|
| `needs_answer_key` — the document never said, or said something not in the options | **yes** |
| `needs_options` — fewer than two found | **yes** |
| `ambiguous_answer_key` — the inline answer and the key table disagree | no |
| `option_gap`, `short_stem`, `many_options`, `multiple_answers`, `possible_merged_lines`, `answer_not_in_options` | no |
| `image_on_page` — §8/Pass 6: figures are flagged for manual attachment, never extracted | no |

`ambiguous_answer_key` is the case the whole rule is about: when a paper
contradicts itself, picking the nearer marker or the later one would silently
resolve a contradiction a human is far better placed to resolve, usually by
looking at the original. Neither is used and `correct` comes back empty.

**Confidence is advisory and nothing else.** It sorts the reviewer's attention;
it does not gate the commit, does not pre-tick anything, and a row at 100 still
has to be read. A score that *decided* something would be this pass quietly
auto-publishing after all — there is a test that says so.

**A figure never lowers confidence**: it says nothing about how well the text
came out, and pushing an otherwise clean question down the list because the page
has a diagram would be noise.

---

## 7. The review screen

`/examiner/import/drafts/[draftId]`.

Each draft question is rendered with **`QuestionView` — the exam runner's own
component**, lifted into `app/_components/question-view.tsx` and re-exported to
the runner. §8 requires the reviewer to see "every draft question rendered as the
student would see it", and the only way that stays true as the runner changes is
for there to be nothing to keep in step.

- Every question is shown; the reviewer may filter to the flagged ones but
  cannot skip them.
- Editing a question updates the student's view as they type.
- **Progress is saved.** Reviewing fifty questions takes time, and losing an hour
  of it to a closed tab is how people end up pasting into a spreadsheet instead.
  Saving is not importing, and the screen says so.
- The confirm is a real confirmation with a plain sentence about what it does.
- The server's findings for a row are **cleared when the reviewer edits it** —
  they were a verdict on the row as it arrived. Leaving them would block a
  question for a problem already fixed, with no way out but a reload. (Found by
  the E2E: supplying a missing answer left the import blocked.)

**The "couldn't parse" state** is a full, calm explanation rather than an error
banner: what is missing, that nothing was written, and the two routes that do
work — the XLSX template, or typing them in. A scan additionally gets the
sentence that actually helps: *a scan is a picture of a page; if you have the
original Word or LaTeX document, exporting that to PDF will import cleanly.*

`unparseable` and `failed` are deliberately different statuses. The first is a
statement about the **document** and is an instruction; the second is a statement
about **us** and is a bug report. Collapsing them would tell someone to retype
fifty questions because of our defect.

---

## 8. Where the work happens

```
POST /imports/drafts     → create_import_draft()  (stores bytes, audits, returns 202)
                         → enqueueImportParse()   (fail-soft)
worker: import.parse     → claim → read bytes → readDocument → structureQuestions
                         → complete_import_draft('ready' | 'unparseable' | 'failed')
                         → the bytes are deleted
GET  /imports/drafts/:id → every row validated by the pipeline the commit will run
PUT  /imports/drafts/:id → save the reviewer's progress
POST /imports/drafts/:id/commit → re-validate → commit_import_draft() → ONE transaction
```

**Parsing never happens in a request.** The upload handler returns as soon as the
staging row exists; the constants in `pdf-text.ts` are why — a hundred-page paper
is a minute of CPU, and a request thread holding a PDF parser is how an exam-day
API falls over for everybody else. The parse worker runs at **concurrency 1**,
because it is the only CPU-bound job in that process and eight of them would
starve the jobs an exam in progress depends on.

Fail-soft, as everywhere: `pending_import_drafts()` picks up anything the queue
lost, **including a draft left in `parsing` by a worker that died** (five minutes
stale). An upload is never stranded because Redis was down for a minute.

---

## 9. What was proven

```
npm run verify      → typecheck · lint (+lint:sql) · 1312 tests in 43 files · build   GREEN
npx playwright test → 17 passed
npm audit --audit-level=high → 0 vulnerabilities
```

**`tests/unit/pdf-structure.test.ts`** (36 cases) — the parser against the
layouts a paper arrives in: line rebuilding including the word-per-run case, all
five question-number forms, all five option forms, wrapped stems and options,
marks hints, page furniture, preambles. And the refusals: an empty `correct`
when nothing was stated, a cleared answer when the paper contradicts itself, a
cleared answer when it names an option that is not there, prose structuring to
nothing, and the 500-question cap.

**`tests/unit/pdf-read.test.ts`** (14 cases) — the real library over real PDFs
built by `tests/fixtures/pdfs.ts`, which writes PDF 1.4 by hand so test data does
not drag in a PDF writer the product has no use for (the same decision
`workbooks.ts` makes for XLSX). Covers the magic-number sniff, a renamed text
file, size limits, a two-page paper with a key section, the inline-key layout, a
plain `.txt` Q&A document, a scan, a truncated file and prose.

**`tests/integration/pdf-import.test.ts`** (37 cases) — against local Supabase:

- no new function is callable by `anon`; the four worker-only RPCs are refused to
  a signed-in examiner; the uploaded bytes are invisible to a session;
- an upload writes a staging row **and nothing else**, and is audited as its own
  act (`import.draft_create`);
- the worker parses it, and releases the bytes;
- a reviewer cannot see another examiner's draft; an org admin can; a reviewer
  cannot start an import at all; a candidate can do none of it;
- **still nothing in the bank** — asserted at every step before the confirm;
- the commit writes four versioned questions, on the same `import.commit` audit
  action an XLSX import writes, and flips the draft in the same transaction;
- a second commit is refused and does not double the bank;
- **the parity check**: identical content imported as a PDF and as an XLSX
  produces identical `question_versions`, answer keys included;
- a question with no printed answer **blocks** the commit and writes nothing;
  supplying the answer unblocks it, and the reviewer's answer is what is stored;
- a tampered commit — flags stripped, a nonsense answer — is caught by the
  server's own re-validation and writes nothing;
- a commit quoting the wrong fingerprint is refused;
- a scan and a prose document both end `unparseable` with the manual-entry
  message, and can never be committed;
- a draft's identity cannot be moved (bank, fingerprint) and nobody but the
  worker can hand-wave one into `ready`.

**`tests/e2e/pdf-import.spec.ts`** — the Pass 6 exit check, through the browser:

1. an examiner uploads a sample PDF question bank through the real form;
2. the **real worker** parses it off the **real queue**;
3. the review screen shows all four questions in the runner's own renderer, with
   the key the document stated and a 100% confidence;
4. nothing is in the bank, and the uploaded document has already been released;
5. the examiner edits a stem — the student's view follows — and saves; still
   nothing in the bank;
6. confirm → four versioned `published` questions with `version = 1`, the
   reviewer's edit among them, the right option payload, and one `import.commit`
   audit row naming the file;
7. a reload cannot import it twice.

Plus: a flagged question blocks the import until the answer is supplied; and a
scan shows the manual-entry state with no confirm button at all, while a renamed
text file is refused before it ever reaches the worker.

### Two defects this pass found in its own work

- **`needs_answer_key` was about the marker, not the outcome.** An answer naming
  an option the paper does not list ("Ans: D" above options A–C, usually a
  mis-wrapped line) cleared `correct` but did not set the blocking flag, so the
  row would have reached the commit and failed three layers down with "correct is
  required". It is now derived from whether a *usable* answer survived.
- **A dead-end message.** A PDF with pages and no text only got the useful
  sentence when images were detectable; a vector export or outlined fonts got
  "no text could be extracted" and no way forward. The advice is the same either
  way, so the message now says it either way.

---

## 10. Deliberately not in this pass

- **OCR.** A scan is detected and refused with an explanation. Recognising text
  in images is a different system with different failure modes, and a question
  bank built from unreviewed OCR is exactly the outcome §8's mandatory review
  exists to prevent.
- **Importing figures.** Pages carrying a figure are flagged for manual
  attachment, as the brief asks. Extracting an image, storing it and attaching it
  to the right question belongs with the `media_assets` work.
- **Tables, matching and multi-part questions.** The parser recognises the
  numbered-question-with-lettered-options convention. Anything else comes back as
  a flagged row for the reviewer rather than a confident misreading.
- **A dry-run preview for documents.** The XLSX path previews because the file is
  the source of truth and the preview is throwaway; the PDF path *stages*,
  because the parse is expensive and the reviewer's edits have to survive. The
  draft is the preview.
- **Tightening the XLSX path's reviewer dry-run.** A reviewer can run an XLSX
  dry-run they could never commit — harmless, pre-existing, and changing it is a
  behaviour change this pass was not asked to make. The document path refuses at
  the upload, which is the better arrangement; worth aligning next time 0003 is
  touched.

---

*Pass 6 complete. The BUILD-SPEC's Pass 0–5 scope is now built. Later phases —
essay and manual grading, SEB lockdown, coding questions via Judge0, SSO, QTI,
proctoring — extend the same engine as new plugins and are out of scope for this
spec (§14).*
