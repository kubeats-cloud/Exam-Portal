# Pass 13 — QTI 2.1 import / export · verification

> Built on Pass 12. The authoritative spec is `docs/BUILD-SPEC.md` §8 and §14.
>
> `npm run verify` green: typecheck · lint (+ SQL DML guard) · **2520 tests in 77
> files**, 129 of them in this pass's seven new files · production build.
> `npx playwright test` green: **34 specs**, including the two new Pass 13 specs.
> Migration `0016` proven **both directions**, including its refusal guard.
> Live anon-callability probe: **0** functions in `public` executable by `anon`,
> and **0** by `PUBLIC`.

---

## 0. The one-sentence summary

A QTI 2.1 content package is a **third source** for the import pipeline Pass 6
built — staged, parsed in the worker, reviewed question by question on the same
mandatory screen, committed by the same atomic RPC — and the export is its
inverse, written by the handlers themselves; the XML is read by a parser that has
no DTD subsystem at all, so a package carrying an XXE payload or an
entity-expansion bomb is refused whole rather than partly read.

---

## 1. What was built

| Layer | Thing |
| --- | --- |
| Engine | `lib/engine/qti/xml.ts` — a hand-written, limits-first XML reader: no DTD, no entity resolution, no external references, bounded size/depth/nodes/attributes/text. Plus the writer (escaping, invalid-character stripping, indentation). 29 unit tests. |
| Engine | `lib/engine/qti/import.ts` — `parseAssessmentItem()` (XML → item model), `mapQtiItem()` (model → a draft row with flags and notes), `parseManifest()`, `isXmlSecurityRefusal()`, the portal label. 24 unit tests. |
| Engine | `lib/engine/qti/export.ts` — `renderAssessmentItem()`, `renderAssessmentTest()`, `renderManifest()`, `renderPackageReadme()`, `qtiIdentifier()`, `QTI_UNEXPORTABLE`. 18 unit tests. |
| Engine | `toQtiExport?` on `QuestionTypeHandler`, implemented by nine of the ten types through `lib/engine/question-types/qti-fragments.ts`; `qtiExportFragment()` / `qtiExportableTypes()` on the registry. |
| Services | `lib/services/imports/zip.ts` — a ZIP reader/writer over `node:zlib` with entry, per-entry, total, ratio and inflate-ceiling limits and zip-slip refusal. 13 unit tests. |
| Services | `lib/services/imports/qti-package.ts` — unzip → manifest → items → engine, and the whole-package refusal for a hostile finding. 18 unit tests. |
| Services | `lib/services/qti/export.ts` — `exportBankToQti()`, `exportExamVersionToQti()`; reads keys through `public.get_answer_key()` only. |
| Shared pipeline | `DRAFT_CELL_HEADERS` (option columns A–H, tolerance/mode/unit), the `excluded` row, and the three manually marked types in `mapRow()` — so a QTI item reaches `import_questions_batch()` through exactly the code a spreadsheet does. |
| Schema | `0016_qti_import.sql`: `import_drafts.source_kind` widened to `qti`, and `create_import_draft()` re-emitted to accept it. **No new table, no new function.** |
| Contracts | `lib/contracts/qti.ts`; seven QTI draft flags; `tolerance`/`toleranceMode`/`unit`/`notes`/`excluded` on `DraftQuestionRow`; the `qti` block of `ImportDraftNotes`; `qti.export` in the audit vocabulary. |
| Worker | The `qti` branch of `worker/processors/import-parse.ts` — same job, same sweeper, same "nothing auto-publishes". |
| API | `GET /api/v1/banks/:bankId/qti-export`, `GET /api/v1/exam-versions/:versionId/qti-export`. |
| UI | One upload control for three kinds of file; per-row **notes** and an **exclude** control on the review screen; tolerance/unit fields for a numeric row; export buttons on the bank page and the exam builder. |
| Guards | `tests/unit/qti-zip.test.ts` (13), `tests/unit/qti-package.test.ts` (18), `tests/unit/qti-round-trip.test.ts` (12), `tests/integration/qti.test.ts` (15), `tests/e2e/qti.spec.ts` (2). 129 in all, with the engine's 71. |

---

## 2. The decisions, and why

### 2.1 A third SOURCE, not a third path

Pass 6 established the rule and this pass is its first real test: *both import
paths share one pipeline, by calling the same function*. A QTI item becomes
template **cells**, goes through `mapCellRows()` → `mapRow()` → Zod →
`lib/engine` → `toBatchRow()` → `import_questions_batch()`, and reaches the
database as the same arguments a spreadsheet row produces.

`tests/unit/qti-round-trip.test.ts` compares those arguments field by field, and
`tests/integration/qti.test.ts` exports one bank, re-imports it into a second
and asserts the two banks' stored `question_versions` are equal.

The cost of honouring the rule was two small extensions to the shared pipeline,
and both are improvements in their own right:

* **option columns E–H** in the draft header list. The header mapper has accepted
  A–H since Pass 1; the draft path simply did not use them, so a five-choice QTI
  item would have lost a choice.
* **`tolerance` / `toleranceMode` / `unit`** on a draft row. The columns already
  exist in the template and `draftRowToCells` was writing empty strings into
  them, so a QTI numeric item's declared tolerance would have been silently
  dropped and every imported numeric question would have marked exact-match.

### 2.2 The XML parser has no DTD subsystem, rather than a disabled one

This is the load-bearing security decision of the pass.

XXE (CWE-611), external parameter entities and billion-laughs expansion
(CWE-776) are all features of the DTD subsystem. The usual mitigation is to pass
the right options to a parser — `resolve_entities=False`, `XMLConstants.FEATURE_SECURE_PROCESSING`,
`noent: false` — which is a configuration that can be got wrong, re-enabled by a
dependency bump, or quietly ignored by a build that reads a different flag.

`lib/engine/qti/xml.ts` implements elements, attributes, text, CDATA and
comments. It does not implement DTDs, so there is nothing to disable:

* `<!DOCTYPE`, `<!ENTITY`, `<!ELEMENT`, `<!ATTLIST` and `<!NOTATION` are refused
  at the first two characters, before anything in the subset is read;
* an entity reference that is not one of XML's five predefines is refused **where
  it is used**, which catches an external-subset attack with no DOCTYPE at all;
* `xi:include` is refused, because XInclude is not part of the DTD subsystem and
  "I disabled DOCTYPE" does not cover it;
* and the module lives in `lib/engine`, whose purity guard forbids it a Node
  builtin or a `fetch` — so an external reference is not merely disabled, there
  is no code path that could follow one.

Everything else is a budget, and exceeding one is a **refusal** rather than a
truncation: 2,000,000 characters, 64 levels of nesting, 50,000 elements, 64
attributes per element, 1,000,000 characters of text. Half an
`<assessmentItem>` is a question with some of its options missing — precisely
the silently-wrong import the review screen exists to prevent.

Those caps make the reader linear in a bounded input, so the TIME one document
can cost is bounded by construction. The belt to that pair of braces is a
60-second wall-clock budget in `readQtiPackage()`, checked between items — the
only place a synchronous read can be interrupted — and reported as "only the
first N questions were imported" rather than as a failure. It lives in the
service and not the engine for the obvious reason: a clock is I/O.

### 2.3 The zip reader decides before it inflates

The other half of the attack surface. `lib/services/imports/zip.ts` reads the
**central directory**, applies every limit to the declared sizes, and only then
inflates — with `maxOutputLength` as the real backstop, because the declared
size is attacker-controlled and an archive can claim a kilobyte and deliver
gigabytes. `tests/unit/qti-zip.test.ts` builds exactly that liar and asserts the
refusal.

Zip slip is refused too, even though nothing here writes to a filesystem: that is
a property of today's code, and a path trying to escape its archive tells you
something about the archive. The right answer to "this file is trying something"
is to stop.

It is a hand-written reader for the same reason the XML reader is — the limits
are the first thing in the file rather than an option somebody must remember to
pass — and because `node:zlib` is already in the runtime, so `npm audit` stays at
zero added dependencies.

### 2.4 A hostile ITEM refuses the whole package; a broken item does not

`xxeQtiPackage()` holds one ordinary multiple-choice question and one item with
an XXE payload. Nothing from it is imported, and the message says so.

Importing the good question and mentioning the other in a footnote would be the
wrong shape of answer: the archive is not a question paper with a problem in it,
it is a payload with questions around it. A merely **malformed** file is the
opposite case — one unreadable question among fifty good ones — and is recorded
in `notes.skipped` with its reason and reported to the reviewer. The two are
distinguished by `isXmlSecurityRefusal()`, which lives in the engine beside the
code that raises the refusal.

### 2.5 An unrepresentable item needs no blocking flag

A hotspot question, a composite item, an exact-match short answer: QTI has them
and this platform does not.

Each becomes a draft row carrying the stem, a flag, and a sentence saying what
the item actually is — and **no options and no answer key**. The three validation
layers every import row goes through then refuse it exactly as they refuse any
other incomplete question, and go on refusing it until a human either rewrites it
or excludes it. There is no second gate keyed to a flag, because such a gate
would need its own rule for when a reviewer has "resolved" it, which is guesswork
about a human's intent. The row's own content is not guesswork.

### 2.6 Excluding a row is the answer to an all-or-nothing import

§8 makes a commit all-or-nothing, which left no answer for "forty-nine of these
are fine and the fiftieth is a hotspot question". `excluded` is that answer:

* it is an explicit act by a human, never something the importer does quietly;
* the row stays on screen, dimmed, with its reason — the record of what the
  package contained does not change depending on what was taken from it;
* `validateDraftRows()` filters excluded rows out before mapping, and a commit
  with everything excluded is refused with that sentence rather than with "0 of 8
  questions still need attention".

### 2.7 A short free-text answer is NOT quietly turned into an essay

`textEntryInteraction` with a string base type is exact-match auto-marking. This
platform has no exact-text type, and converting one to an essay would move the
marking onto a human's desk and change when the candidate gets a result — a real
pedagogical change, made silently, on an import.

So it is flagged, the expected answer is preserved in the note ("matched exactly
against “Paris”"), and the reviewer is offered the three things they could
reasonably do. A numeric text entry (`baseType="float"`) maps cleanly and is not
flagged at all.

### 2.8 Two facts QTI cannot express live in `label`, and nowhere else

QTI cannot say "this is a true/false item rather than a two-option multiple
choice", or "this upload wants a photograph rather than a document": both pairs
are the same interaction. Nor does it have a field for the **unit** a numeric
answer is given in.

`assessmentItem/@label` — a standard attribute, unconstrained in content —
carries `portal:type=true_false;unit=m/s2`. Our own export therefore re-imports
exactly, and every other system ignores it. Crucially the import does **not
depend** on it: inference handles a foreign file (two choices reading True and
False; an upload whose `type` is `image/*`), which is the case that has to work
anyway. Nothing security-bearing and nothing that changes marks is read from the
label.

### 2.9 The export is the handlers', and a type that cannot be expressed is reported

`toQtiExport` is OPTIONAL on `QuestionTypeHandler`, and the optionality is the
design. `coding` does not implement it, so `qtiExportFragment()` refuses with the
handler's own reason — *"QTI 2.1 has no interaction for it, and writing the
hidden tests into a portable file would publish the answer key"* — and the
package's README lists the question as not exported.

That is Pass 12's rule about a faulted execution applied to a serialiser: an item
that cannot be expressed must be reported as missing, never written as a
different question.

The nine that do implement it go through `qti-fragments.ts` rather than writing
their own XML, for the Pass 7 reason: `mcq_single` and `true_false` are the same
QTI item in every respect except the label, and writing that twice is how the two
come to disagree about identifiers or shuffling.

### 2.10 What an export does not carry, said in the package

Three facts are properties of the FORMAT, not of any one question, and all three
are written into `README.txt`, returned in the API's summary header, and rendered
beside the export button:

* **negative marking is not QTI.** It travels as a `PORTAL_NEGATIVE_MARKS`
  outcome our own import reads and everything else ignores — so a re-import keeps
  the marks and a third-party export loses the penalty rather than silently
  changing the scoring;
* **partial-credit policy lives on the SECTION,** so an exported item cannot
  carry it; `match_correct` is written, which is the portal's own default;
* **images are references, not bytes.** A figure is a `media_assets` row behind a
  signed URL, and writing it into the zip would publish an unreleased paper's
  artwork into a file that travels by email.

And the rubric is never exported, from any type. It lives in a column no
candidate-facing query can read and it describes most of a good answer.

### 2.11 A draw rule IS a QTI selection

The portal draws N questions from a pool; QTI selects N of a section's item
references. So a draw section exports every question in its **resolved pool** as
an item reference and asks for N — the same exam in the standard's own
vocabulary rather than an approximation.

The pool is a tag filter and goes on changing after the file is written, which
the README says in as many words rather than leaving a reader to assume the file
is a standing definition of the paper.

### 2.12 The export needs no schema, and audits itself twice

`0016` adds no table and no function. The export reads questions the caller may
already read (RLS decides) and reads their answer keys through
`public.get_answer_key()` — the Pass 1 SECURITY DEFINER function that checks an
authoring-or-review role AND bank access, and is the only path to that column.

That function writes an audit row per key. An export of 60 questions therefore
leaves **60 `question.answer_key_read` rows and one `qti.export` row**, which is
the correct trail for an operation that puts 60 mark schemes into a file somebody
can email. It is not a side effect to be optimised away: one row says what left,
the N beside it say which keys were read to produce it.

One call per key is also why `MAX_EXPORT_ITEMS` is 300. A bank larger than that
is exported in parts, and the refusal says so.

### 2.13 A spreadsheet is a zip too

An `.xlsx` opened by the QTI reader would have produced forty lines about
assessment items at somebody who picked the wrong upload box. `sniffQti()`
refuses the extension outright, and `readQtiPackage()` recognises `xl/workbook`
inside an archive and answers *"this is an Excel workbook — use the XLSX template
import instead"*.

---

## 3. Defects found and closed in this pass

### 3.1 `sourceKind` was a two-way cast that silently lied

`toSummary()` read `row.source_kind === 'text' ? 'text' : 'pdf'`, so a QTI draft
reported itself as a PDF to every screen and every caller. Found by the
integration suite asserting the kind it had just uploaded.

Now parsed by the Zod enum with `'pdf'` as the fallback — Pass 10's *read a
frozen setting, never cast it*, applied to a column rather than to a settings
blob. A value the application does not recognise (an older row, or a row written
after a rollback narrowed the constraint) reads as the default instead of taking
the screen down.

### 3.2 `qti.export` was not in the audit vocabulary, so the export was unaudited

`recordAuditEvent()` validates its input against a closed `AuditAction` enum and
returns an error rather than throwing — and the caller logs that error and
carries on, which is right for an audit write that must not fail an operation.
The consequence is that an action missing from the enum is **silently not
audited**.

Found by the integration test asserting the row exists. This is the Pass 9 lesson
in a new costume (*a missing key in a `z.object()` is a silently discarded
feature*): when a new audited action is added, it goes in the vocabulary in the
same commit.

### 3.3 A table flattened into `TimeVelocity`

The first body-flattener emitted no separator between `<td>` cells, so a table
of readings became one run-on word — technically "the text was preserved", and
useless to the reviewer checking whether it survived. Table cells now contribute
a space; inline emphasis deliberately does not, because `of <em>India</em>?`
would otherwise read "of India ?".

### 3.4 A package that reported itself as "8 pages"

The worker filled `notes.pageCount` with the number of ITEM FILES, and the review
screen renders that as "· N pages" — so a zip described itself in pages. Small,
and exactly the sort of lie that makes a reader distrust the numbers beside it.
A package now reports no page count at all and the review screen says what it
actually is: "QTI 2.1 package with a manifest · 8 questions read".

### 3.5 Three question types the shared mapper could not carry

`essay`, `file_upload` and `photo_upload` have existed since Pass 8 and were
unreachable from any import: `TYPE_ALIASES` had no entry for them, so
`extendedTextInteraction` would have resolved to "unknown type".

Adding them meant one mapper branch for all three — no options, no answer key, no
negative marking, each refused with a sentence rather than defaulted — and it
lands in the spreadsheet path too, which is the right outcome and not a side
effect: a cell can carry an essay question faithfully (a stem, a mark, and no
key), which is exactly why `coding` is refused there and these are not.

---

## 4. Exit checks

| Check | Result |
| --- | --- |
| A real QTI 2.1 package imports; items map to portal types | ✅ 8 items → mcq_single, mcq_multi, true_false, numeric, ordering, matching, essay, + one flagged hotspot (`tests/integration/qti.test.ts` §1, `tests/e2e/qti.spec.ts`) |
| …through the mandatory review screen and the atomic commit | ✅ the draft is `ready` with 0 questions in the bank until confirm; the commit is `commit_import_draft()` → `import_questions_batch()`, audited as `import.commit` |
| Unsupported constructs are FLAGGED, never silently dropped | ✅ hotspot, composite, short-text, flattened markup, dropped figures, over-long choice lists, a key naming an absent option — each with a flag AND a sentence |
| Export a bank/exam to QTI 2.1 | ✅ `GET /api/v1/banks/:id/qti-export`, `GET /api/v1/exam-versions/:id/qti-export`; manifest + one item per question + README |
| …that round-trips for supported types | ✅ nine types at the fragment level (engine), eight through the whole pipeline (`qti-round-trip.test.ts`), and bank→package→bank equality in the integration suite |
| Lossy/unsupported parts documented, not hidden | ✅ per-question `lossy` notes, the package README, the `x-qti-export-summary` header, and the copy beside both export buttons |
| A package with an XXE payload is REFUSED | ✅ asserted at four levels: the parser, the package reader, the database draft (`unparseable`, no rows) and the browser |
| A package with an entity-expansion bomb is REFUSED | ✅ same four levels; the refusal is immediate (< 1 s) because nothing is expanded |
| `npm run verify` green | ✅ typecheck · lint + SQL guard · 2520 tests / 77 files · build |
| Migration proven both directions | ✅ §5 below, including the refusal guard |
| Anon-callability guard green | ✅ 0 functions in `public` executable by `anon` — and 0 executable by `PUBLIC` — before and after the rollback; `create_import_draft` has exactly **one** definition (no accidental overload) |
| `database.types.ts` still current | ✅ regenerated and byte-identical: `0016` changes a CHECK constraint and a function BODY, neither of which the generator reads. Checked rather than assumed, because the convention is to regenerate after any schema change |

### The security patterns, carried forward

* **No `current_user`.** `0016` adds no guard; the one function it re-emits uses
  `app.can_access_bank()` + `app.is_authoring_role()`, unchanged.
* **Both revokes on every function.** `create_import_draft` is re-emitted with
  its EXACT argument list, so it is the same function with its existing grants —
  the Pass 8 trap avoided — and the revoke/grant pair is restated anyway.
* **No new anonymous-callable surface.** The migration creates no function;
  the probe is 0 in both directions.
* **Zod on every input.** The two export routes validate their path parameter and
  their query; the import path is unchanged Pass 6 schemas plus the five new
  draft-row fields.
* **Mapping logic in `lib/engine`.** The QTI ↔ portal transform is pure and
  unit-tested; the services unzip and read.
* **No business logic in components.** The review screen renders notes and a
  checkbox; every validation it shows was computed by the pipeline the commit
  runs.
* **Service role only where RLS must be bypassed.** The export uses the caller's
  client throughout. The worker still uses `service_role`, because the staged
  bytes have no grant for `authenticated` at all.
* **No unqualified DML.** `npm run lint:sql` green; the rollback's `UPDATE` is
  `where source_kind = 'qti'`.
* **Append-only audit.** `import.draft_create` on upload, `import.commit` on the
  commit (inside the same transaction as the questions), `qti.export` on an
  export, and `question.answer_key_read` per key read to produce one.

---

## 5. Migration 0016, both directions

```
npm run db:migrate            0016 applied
  source_kind check           CHECK (source_kind = ANY ('{pdf,text,qti}'))
  create_import_draft         accepts 'qti'  → true
  definitions of it           1
  anon-callable in public     0

npm run db:rollback           0016_qti_import.down.sql
  NOTICE: 15 QTI import draft(s) exist, 0 still open
  finished drafts             source_kind → 'text' (15 rows, qualified)
  source_kind check           CHECK (source_kind = ANY ('{pdf,text}'))
  create_import_draft         accepts 'qti'  → false (the 0009 body restored)
  definitions of it           1
  anon-callable in public     0

npm run db:migrate            forward again: check widened, body restored,
                              one definition, still 0 anon-callable
```

The down migration's **pre-flight refusal** was exercised deliberately, by
leaving a draft in `ready` and running it again:

```
NOTICE:  rollback 0016: 1 QTI import draft(s) exist, 1 still open
ERROR:   rollback 0016 refused: 1 QTI import draft(s) are still awaiting review.
         Commit or discard them on the review screen first — rolling back now
         would leave rows the narrowed CHECK constraint forbids.
```

That is the guard working: a half-reviewed import is somebody's work in progress,
and the message names the two ordinary actions that clear it. A **finished** QTI
draft is converted to `text` rather than destroyed — its questions, its
fingerprint and its audit row are all unaffected, and the source kind is the
least important thing about a committed import.

---

## 6. Reach, in one line per actor

| Actor | QTI import | QTI export |
| --- | --- | --- |
| `anon` | nothing — `create_import_draft` is not callable | nothing — both routes require a session |
| `student` | nothing — no bank is visible, and `is_authoring_role()` is false | 403 at the route, and RLS would hide the bank anyway |
| `grader` | nothing — no bank access | 403 |
| `invigilator` | nothing | 403 |
| `reviewer` | may not start one (`can_access_bank()` is write reach) | **may export** — they may already read the bank's keys (Pass 1, `is_answer_key_role()`) |
| `examiner` | own banks, through review + confirm | own banks and exams |
| `org_admin` | the org's banks | the org's banks and exams |
| `service_role` | the worker: claim, read bytes, write rows, delete bytes | n/a |

---

## 7. What the importer deliberately does not do

* **QTI 1.2 and QTI 3.0 are not read.** The refusal names both versions, because
  "no assessment items were found" is a dead end for somebody holding a 1.2
  package. Adding either is a new reader against the same engine model.
* **Media is not imported.** A figure's alt text is kept in the stem as
  `[image: …]` and the row is flagged; the reviewer uploads the figure and
  references it. Lifting bytes out of a package and into private storage is a
  write path with its own content-type, size and scanning rules — Pass 7's, which
  the authoring form already owns.
* **An assessmentTest in an imported package is not built into an exam.** The
  questions are imported and the reviewer is told the package also described an
  exam. Timing, navigation, integrity and release policy are this platform's
  rules (Passes 2, 5, 9, 10, 11), and a foreign file must not set them.
* **Nothing auto-publishes.** As with every other source, and for the same
  reason.

---

## 8. Still out of scope

Third-party proctoring providers (§14's remaining phase), and the UI/UX design
pass, the security-hardening pass and deployment that follow. With this pass the
feature work in `docs/BUILD-SPEC.md` §14 is complete.
