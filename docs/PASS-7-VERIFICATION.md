# Pass 7 — matching / ordering question types + image authoring · verification

Built on top of Pass 6. Two new `QuestionType` handlers in `lib/engine`, and the
opening of the media write path that Pass 1 created the table for and left
schema-only.

`docs/BUILD-SPEC.md` §7 defines the handler interface and §14 says later types
"extend the same engine as new plugins". This pass is the first test of that
claim: nothing in the engine changed to accommodate the two new types except the
registry entry and one widened argument, and nothing in grading, composition or
delivery was special-cased for them at all.

---

## 1. The two types

### 1.1 `matching`

```ts
payload   { prompts: MatchEntry[], targets: MatchEntry[], media? }
answerKey { pairs: Array<{ promptId, targetId }> }     // exactly one per prompt
response  { pairs: Array<{ promptId, targetId }> } | null
```

Targets may outnumber prompts — unused distractors are what stop the last pairing
being free — and one target may answer several prompts, because "which of these
three reactions are exothermic" is a legitimate item. A prompt with no answer, or
two, is refused at authoring time: that is a defect, not a harder question.

**Scoring.** With N prompts, `c` paired correctly and `w` paired incorrectly (a
prompt left alone counts in neither):

| policy | result |
|---|---|
| `none` | nothing paired → 0; `c === N` → +maxMarks; otherwise −negativeMarks |
| `partial` | +maxMarks × c / N |
| `partial_with_penalty` | +maxMarks × c / N − negativeMarks × w / N |

Note what `partial` deliberately does **not** do: a wrong pair does not forfeit
the credit earned elsewhere, where `mcq_multi`'s `partial` does. The difference
is argued in the handler's own header — ticking a wrong box in a multi-select is
an extra *claim*, and the JEE-style scheme punishes over-claiming; a matching
item has a fixed number of answers the candidate must all give, and the
conventional "match the following, 1 mark each" scheme gives credit for the ones
that are right. `partial_with_penalty` exists for the exam that wants to
discourage guessing anyway.

### 1.2 `ordering`

```ts
payload   { items: MatchEntry[], media? }
answerKey { order: string[] }                 // a permutation of the items
response  { order: string[] } | null
```

**The partial-credit metric, and why this one.** The credit fraction is
**pairwise concordance** — of the N(N−1)/2 unordered pairs of items, the share
the candidate put in the correct relative order (Kendall's tau, rescaled to
[0, 1]).

The obvious alternative, "how many items are in their correct absolute
position", is the wrong measure for a sequence and badly so. A candidate who has
the whole sequence right but inserts one extra item at the front has displaced
every item by one and scores **zero** under absolute position, while having
demonstrably understood the ordering. Concordance scores that answer near full
marks, which is what any human marker would give it. It also degrades smoothly:
one adjacent transposition always costs exactly one pair, wherever in the
sequence it falls, so a candidate's mark does not depend on *where* their single
mistake was. `lib/engine/question-types/__tests__/ordering.test.ts` asserts each
of those properties directly, on the metric, not only through the marks it
produces.

Two properties are stated rather than left to be discovered:

* **At N = 2 there is one pair, so `partial` collapses to all-or-nothing.** That
  is arithmetic, not a bug.
* **A random permutation scores about 0.5.** Concordance of a shuffle is
  symmetric around a half, so under `partial` a guess earns roughly half marks.
  On a 1-mark item that rarely matters; on a 10-mark item it very much does, and
  the answer is `partial_with_penalty` (a guess is then worth about
  (maxMarks − negativeMarks) / 2) or `none`.

Items never placed take part in no pair: they earn no credit and attract no
penalty, exactly as an unmatched prompt does in `matching`.

### 1.3 What the two share

`scoreFromCredit(policy, credit, wrong)` in `question-types/shared.ts`, so the
two types cannot drift apart about what "partial" means. Under
`partial_with_penalty` a wholly wrong answer scores exactly −negativeMarks and a
wholly right one exactly +maxMarks — both ends of the scale are the numbers the
paper advertises.

**Unanswered scores 0 under every policy, never a penalty.** The handlers return
0 before any arithmetic runs, and every grading table has that row.

### 1.4 The test tables

| file | cases |
|---|---|
| `lib/engine/question-types/__tests__/matching.test.ts` | 69 |
| `lib/engine/question-types/__tests__/ordering.test.ts` | 70 |

Both enumerate every policy row by row, both assert "the candidate view carries
no answer key" by serialising it and searching, and both include the
proportional-credit edges: recurring fractions rounded to three decimals,
`negativeMarks: 0`, a degenerate key, and input immutability.

---

## 2. Seeded presentation — the one engine signature that changed

`toCandidatePayload(version, optionOrder?)` became
`toCandidatePayload(version, presentation?)`:

```ts
interface CandidatePresentation {
  optionOrder?: readonly number[];   // attempt_items.option_order, as before
  seed?: string | number | bigint;   // attempts.seed
  shuffle?: boolean;                 // the exam version's shuffle.options
}
```

**Why not a stored permutation per list.** A choice type has exactly one order to
fix, which Pass 2's composer already computes and stores in
`attempt_items.option_order`. Matching presents *two* lists and ordering *one*
more; storing a permutation per list would mean widening `attempt_items` every
time a type is added. So those handlers are handed the attempt's seed and derive
their own sub-streams from it — `prompts:<qvId>`, `targets:<qvId>`,
`items:<qvId>` — exactly as `composePaper` derives `draw:`, `order:` and
`options:`.

Both routes give the same guarantee, which is the one that matters: **the paper a
candidate saw is reconstructible from the attempt's stored seed alone**, years
later, with no other state. Each list is canonicalised by id before shuffling, so
the order the author or Postgres happened to supply cannot influence the result.

`get_attempt_questions()` and `get_attempt_review()` therefore return two new
columns, `attempt_seed` (as **text** — a 63-bit seed does not survive JSON as a
number) and `shuffle_presentation`. A `RETURNS TABLE` signature cannot be altered
by `create or replace`, so both are dropped and recreated in 0010 with their
Pass 3/4 bodies and every authorisation check unchanged.

> **The trap that created, and the test that watches it.** Dropping a function
> re-applies Supabase's default privileges, so the Pass 3/4 `revoke … from anon`
> statements no longer cover the *new* function. This is the Pass 5 bug in a new
> costume. `tests/integration/question-types-media.test.ts` §5 probes
> `get_attempt_questions`, `get_attempt_review`, `attempt_media_asset` and
> `import_questions_batch` as anon and requires each to be refused.

One thing the handler deliberately cannot do: `toCandidatePayload` is given a
version whose `answerKey` is `null` on the candidate path — by construction — so
an ordering item's shuffle cannot avoid coinciding with the correct sequence.
With N ≥ 4 that is at most a 1-in-24 chance and the item is still answered; at
N = 2 or 3 an exam that cares should not be using ordering items.

---

## 3. One writer, now three sources

Pass 6 established that both import paths share a pipeline by **calling the same
function**, and that a third source is added the same way rather than by growing
a second mapper. Pass 7 adds that third source.

```
XLSX   bytes → readSheet ────┐
                             ├→ mapCellRows → mapRow → Zod → lib/engine ─┐
PDF    draft → draftRowToCells ┘                                          │
                                                                          ├→ import_questions_batch()
AUTHOR form → QuestionDefinitionInput ─────────→ Zod → lib/engine ────────┘
```

The authoring form does **not** go through `mapCellRows`, and the distinction is
the point. That pipeline's job is to turn CELLS into a definition — resolve a
header to a field, read "B,D" as two option ids. An authoring form already holds
a structured definition; pushing it through a spreadsheet round-trip would mean
serialising a matching pairing into a text cell in order to parse it straight
back out, with a new class of bug for every character a prompt might contain. It
joins the other two where they stop differing: Zod shape → `lib/engine` semantics
→ the one writer, in one transaction, under RLS, with its audit row inside it.

**Proven, not asserted.** `tests/integration/question-types-media.test.ts`
authors a matching question by hand and imports the same question from a
spreadsheet into two banks, then compares the stored `question_versions` rows
field by field *and* the answer keys read back through `get_answer_key()`:

```ts
expect(a.version).toEqual(b.version);
expect(a.key).toEqual(b.key);
```

`import_questions_batch()` gained one defaulted parameter, `p_source`, which
decides only whether the audit row says `import.commit` or `question.author` —
`commit_import_draft()`'s existing four-argument call is untouched.

### 3.1 The XLSX spelling of the two types

| type | option columns | `prompts` | `correct` |
|---|---|---|---|
| `matching` | the **targets** (A, B, C…) | the prompts, split on `|` or a line break | one target letter per prompt, in prompt order |
| `ordering` | the **items** | *(must be empty)* | the item letters in the correct sequence |

The option columns are reused because they are already the labelled list. The
prompts cell is split on `|` and line breaks and **never on a comma**: "Which
gas, at STP, is inert?" is one prompt, and splitting on commas would quietly turn
one question into three fragments and then complain that the key is the wrong
length. `tests/unit/import-row-mapper.test.ts` has that case explicitly.

---

## 4. Images

### 4.1 Where a reference lives, and what it carries

```ts
MediaRef { assetId: uuid, alt: string }       // alt is REQUIRED, everywhere
payload.media = { stem?: MediaRef, parts?: Record<id, MediaRef> }
```

`parts` is keyed by the id of the thing the picture belongs to — an option id, a
matching prompt or target id, an ordering item id — so one map serves every type
without the payload shape having to know which type it is on.

There is **no URL and no storage key** on the type. A candidate is handed an
asset id and fetches it through an attempt-scoped endpoint, so a reference
discloses nothing about where the picture is used.

The description is **snapshotted into the payload** rather than read from the
asset at delivery time, which is deliberate: `question_versions` is immutable, so
what the version records is what a reviewer approved. Editing an asset's own
`alt_text` afterwards changes future authoring, not a frozen paper.

### 4.2 Alt text is required at four layers

| layer | mechanism |
|---|---|
| the form | the upload button stays disabled until a description is typed, with the requirement stated in plain language rather than as a validation error after the fact |
| Zod | `MediaRef.alt` is `.trim().min(1)`; `UploadMediaInput.altText` likewise |
| `lib/engine` | `validateMediaRef` refuses a blank one and says *why* — "describe what the picture shows" |
| Postgres | `media_assets_alt_text_present` CHECK, with the `default ''` dropped so an insert must supply one |

Four layers for one rule looks excessive until you remember the failure mode: a
blind candidate sitting a paper with a question they cannot read, discovered at
09:00 on exam day. `tests/unit/media-contracts.test.ts` asserts the Zod layer and
the engine layer agree case for case; the integration suite writes a blank one
**with the service client** — the caller that bypasses RLS — and requires the
CHECK to refuse it.

### 4.3 The accepted formats, and the one that is not

PNG, JPEG, WebP, GIF. **SVG is deliberately absent**: it is a document, not a
picture — it can carry `<script>`, external references and CSS, and serving one
from a URL the browser treats as adjacent to an authenticated exam session is a
stored-XSS surface. Nothing in a question paper needs a vector, so the trade is
free. The list is a CHECK constraint on `media_assets.mime` as well as a Zod
enum, because a rule enforced only in TypeScript is a rule enforced until
somebody writes a script.

**The mime type is decided by the BYTES.** `sniffImageMime()` reads the magic
number; `file.type` is whatever the browser chose to send, and Storage serves an
object back with the type we recorded — so recording the client's claim is how a
bucket of images becomes a bucket of arbitrary content. The unit table includes
an SVG announcing itself as `image/png` (refused) and a PNG announcing itself as
`application/x-msdownload` (accepted).

### 4.4 The bucket has no RLS policy, and that is the design

Every byte in `question-media` is an unreleased exam figure. There is exactly one
way in — a server-side upload, after 0010's own predicates have authorised it —
and exactly one way out, a ten-minute signed URL minted by the server. So
`storage.objects` carries **no policy at all** for `anon` or `authenticated`:
with RLS on and nothing permitting a row, a session cannot list, read or write
the bucket even knowing every key.

That is the Pass 6 lesson — "protect bytes with a TABLE, not a column" — applied
to a bucket. `import_draft_files` has no grant; this has no policy.

### 4.5 Reach, and the Pass 1 policy that had to narrow

`media_assets_select` was `org_id = app.current_org_id()`. That was harmless
while nothing could be uploaded and is not now: it would let **any candidate in
the organisation enumerate every figure of every unreleased paper**. 0010
narrows it to the authoring roles plus a read-only reviewer, and the integration
suite asserts a signed-in candidate sees an empty list.

`media_assets_delete` additionally requires `not app.media_asset_in_use(id)`: a
picture a question still shows cannot be deleted out from under it.

### 4.6 Which assets a question uses — derived, not denormalised

The obvious design is a `question_version_media` join table that
`attempt_media_asset()` authorises against. It was rejected. `question_versions`
is immutable, so the payload is already a permanent single source of truth for
which pictures a question carries, and a denormalised copy could only ever drift
from it — every write path would have to remember to populate it, and one that
forgot would either break an image or, worse, leave one reachable after it was
detached.

`app.payload_media_asset_ids(payload)` derives the same answer from the payload.
It is IMMUTABLE and **cast-free**: it is used in an index expression, so it must
never raise, and a payload containing a malformed `assetId` has to yield a
harmless string rather than abort the INSERT carrying it. A GIN index over that
expression makes "which versions use this asset?" a lookup — which is why both
callers use `@> array[…]` rather than `= any(…)`: only the array operator can use
the index.

### 4.7 The candidate's path to a figure

```
<img src="/api/v1/attempts/:attemptId/media/:assetId">
  → public.attempt_media_asset(attemptId, assetId)
      · the attempt is yours (or yours to watch)
      · it has STARTED
      · the asset is referenced by a question version on THIS attempt's items
  → 302 to a 10-minute signed URL at <bucket>/<orgId>/<sha256>
```

Every request is authorised afresh, so an attempt that is paused, suspended or
finalised stops being a valid context at the next fetch. The RPC returns the
storage key, the mime and the alt text and **nothing** about the bank, the
question or the exam: a candidate holding an asset id learns no more than that
the picture exists. An asset not on the paper returns *no row*, which the service
reports as "not found" rather than "not allowed" — a candidate probing asset ids
learns nothing about which ones exist.

**The exit check, asserted.** The signed URL's path is `<orgId>/<sha256>`. The
integration suite checks it contains none of the fixture's bank ids, exam id,
exam-version id or attempt id, and the E2E spec checks the browser's `src`
likewise.

Watching staff can fetch the same figure, and that is correct:
`app.can_watch_attempt()` is the same predicate that lets an invigilator read the
questions on a candidate's screen, and one who can read the question but not the
diagram it is about cannot do their job. The Pass 5 distinction holds — watching
is not acting.

### 4.8 Content addressing, and what follows from it

The storage key is `<orgId>/<sha256>`, so the same picture uploaded twice is one
object and one row (`unique (org_id, sha256)`, from Pass 1). A consequence worth
stating rather than discovering: **alt text is per-image, not per-use.** Uploading
bytes the org already holds returns the existing asset with its existing
description, and the authoring form says so in as many words — "this image is
already in your organisation, described as …". Same picture, same description, is
what content addressing means. Correcting a description is a PATCH; the bytes an
id points at can never change, enforced by `app.guard_media_asset_update()`,
because re-pointing an asset would silently alter every frozen paper using it.

---

## 5. The runner

`QuestionView` — the one renderer, shared by the exam runner, the PDF review
screen and now the authoring preview — gained a stem figure, per-option images,
and the two new answer controls.

**Neither new control is drag-and-drop**, and that is a decision rather than an
omission. §10 requires full keyboard operation and radio/checkbox semantics; an
accessible drag-and-drop is not a styling problem but a second, parallel keyboard
interface that has to be built, taught to the candidate and tested. So:

* **matching** — one labelled `<select>` per prompt, with the targets *also*
  listed below. A select shows one option at a time, and without that list a
  candidate cannot read the right-hand column as a whole before deciding, which
  is how a matching question is actually answered. It is also the only place a
  target's own image can be shown at a usable size — a picture inside a native
  `<option>` does not render at all.
* **ordering** — Move up / Move down buttons, each labelled with the item it
  moves, so a screen-reader user hears "Move Metaphase up" rather than twelve
  identical buttons called "Move up". Both clear 44 px.

A cleared matching row is **saved** as an empty `targetId` rather than dropped,
so clearing an answer is an act the server records rather than an absence it has
to infer; the engine normalises it away before grading.

The figure is rendered as a `<figure>` whose `<img>` carries the alt text, which
is **also shown as a visible caption**, and the figure is keyboard-reachable. If
the image fails to load — a flaky lab network at 09:00 — the candidate still has
the words, and nobody has to notice the picture is missing to benefit.

### 5.1 The CSP defect the E2E spec found

`tests/e2e/question-types.spec.ts` asserts `naturalWidth > 0`, not merely that an
`<img>` is present. That distinction found a real bug: the Pass 0 CSP allowed
`img-src 'self' data: blob:`, which silently blocked the 302 to the Storage
origin. The element still rendered, so the page looked right and the picture was
simply absent — the exact failure mode a weaker assertion would have shipped.

`next.config.ts` now derives the Supabase origin from
`NEXT_PUBLIC_SUPABASE_URL` and adds it to `img-src`, with the reasoning beside
it: the bucket is private, so the only objects that origin will serve are ones
this application has just signed a URL for. The alternative — proxying every
figure through this server so `img-src` could stay `'self'` — was rejected for
putting image bytes on the exam-day request path for every candidate, every
question and every reload.

---

## 6. Security patterns carried forward

| rule | how Pass 7 honours it |
|---|---|
| no `current_user` in a DEFINER | none of the new functions uses it; `tests/unit/sql-security-guards.test.ts` reads the applied schema and would fail |
| BOTH revokes on every new public function | 0010 §8 does `revoke all … from public, anon` for all four, then grants narrowly. The static guard requires both spellings; the live probe calls each as anon |
| no new anon-callable surface | `select count(*) … has_function_privilege('anon', …)` is **0** against the freshly-migrated database |
| Zod on every input | `UploadMediaInput`, `UpdateMediaInput`, `AuthorQuestionInput`, the widened `ResponseValue`, the widened `QuestionDefinitionInput` |
| scoring/shuffle only in `lib/engine` | both handlers are pure; the purity guard covers them; services call `toCandidatePayload` and `gradeResponse` and compute nothing |
| no business logic in components | `QuestionView` renders what it is handed; the composer assembles a definition and POSTs it, and every error it shows came from the server |
| service-role only where RLS must be bypassed | exactly one place — moving bytes to and from a bucket no session can reach. The `media_assets` row is written and read with the CALLER's client, so RLS decides who may add an image |
| no unqualified DML in `authenticated` SQL | `npm run lint:sql` green |
| append-only `audit_log` | `question.author` and `media.upload` / `media.update`; the first is written inside `import_questions_batch()`'s own transaction, as `import.commit` always has been |

The audit vocabulary also gained `import.draft_create` and the `import_draft`
entity, which Pass 6 wrote from SQL without adding to the enum — so they were
unfilterable from `GET /api/v1/audit` until now.

---

## 7. Migration 0010, both directions

Applied and rolled back against the local stack, and then applied again from a
full `supabase db reset` so the whole chain is proven in order:

```
Applying migration 0001_init.sql … 0010_question_types_media.sql
✓ Rolled back 0010. Re-apply with: npm run db:migrate
Applying migration 0010_question_types_media.sql
```

After the reset: `anon_callable = 0`, `question-media` present and `public = f`,
`question_versions_media_gin_idx` present.

**One thing the rollback deliberately cannot do.** Narrowing
`question_versions.type` back to the four MVP types *fails* if a matching or
ordering question has been authored, because the constraint is validated against
existing rows. That is correct: silently deleting a reviewer's questions to make
a rollback succeed would be far worse than a rollback that stops and says why.
The bucket's objects are likewise left in place, so a re-applied migration can
still serve the figures.

---

## 8. Exit checks

| check | result |
|---|---|
| author matching and ordering questions | `POST /api/v1/banks/:id/questions` + the composer UI; integration §1 |
| import matching and ordering via XLSX | two template rows, 31 new cases in `tests/unit/import-row-mapper.test.ts` (92 total), and the delivery fixture, which now sits an imported ordering question |
| authored and imported produce identical rows | integration §1, compared field by field including the answer key |
| the engine grades every case, partial-credit edges included | 139 unit cases across the two tables (69 + 70), plus the metric's edges asserted directly on the metric |
| an image-bearing question is authored with required alt text | four enforcement layers, §4.2; integration refuses a blank one at the app, the engine and the database |
| it renders in the runner | `tests/e2e/question-types.spec.ts` — `naturalWidth > 0`, the alt text, the visible caption |
| its image is served by a signed URL exposing neither the bank nor the key | §4.7; asserted in both the integration suite and the E2E spec |
| the anon-callability guard is green for all new functions | static guard + live probe + `has_function_privilege` count of 0 |
| `npm run verify` green | typecheck · lint · 1563 tests (47 files) · build. Pass 7 adds 205 of them: 139 engine, 34 media contracts, 32 integration. |
| migration proven both directions | §7 |

Playwright: **18 passed**, including the three mandatory Pass 3/5 scenarios and
the Pass 6 import flows, so nothing regressed.

---

## 9. What this pass does not do

* **Option and prompt images are not importable from a spreadsheet.** The
  template carries `stemImage` — the figure a question paper actually has —
  because eight more image columns would double the template's width for a case
  the authoring form already covers well. A PDF draft can carry one too: the
  parser never fills it in (lifting a figure out of a PDF is exactly the
  guesswork §8 forbids), but a reviewer who sees the `image_on_page` flag can
  upload the figure and reference it.
* **No image editing.** No cropping, no resizing, no alt-text generation. A 5 MB
  cap and a plain upload; a figure that needs more than that needs cropping
  before it arrives.
* **The rich-text stem renderer is still outstanding.** Stems are rendered as
  text, not HTML — the safe side of that gap, as Pass 5 noted, not a substitute
  for the DOMPurify-sanitised renderer §13 calls for.
* **`matching` and `ordering` do not appear in the exam builder's pool filters
  by type**, because no pool filter is by type; they draw like any other question
  and their marks must match a pool's others, exactly as Pass 2 requires.
