# Pass 15 — fill-in-the-blank question type: verification

**Scope.** One new question type: `fill_in_blank`. The engine has **eleven**
registered types where it had ten. The design shown it since Pass 14's reference
sheets, and never built, is now built.

No new RPC, no new SQL function, no new anonymous surface, no change to
`proxy.ts` or the CSP. One migration, which widens one CHECK constraint.

---

## 1. The type

### 1.1 Where each half lives

| | Where | Why |
|---|---|---|
| The gaps, their labels, weights and **normalisation** | `payload_jsonb` | "Capitalisation does not matter here" is guidance a candidate is entitled to **before** they answer, not a secret. |
| The **accepted answers** and the regex alternative | `answer_key_jsonb` | Pass 1's protection is a missing GRANT: `authenticated` has INSERT but no SELECT, so `select('*')` on the table is refused by Postgres and the only read path is `get_answer_key()`. The same protection a coding item's hidden tests rely on, reused unchanged. |

Because the accepted answers are in the key, `toCandidatePayload` cannot leak
them — it never sees them. It **also** rebuilds each blank field by field rather
than spreading it, so an `accepted` or `pattern` key that reached a hand-edited
payload is stripped on the way out. Both halves are tested (§3.2).

### 1.2 The stem

`[[1]]`, `[[2]]` … markers, split by the engine's `splitStemByBlanks()`. One
function, used by the runner, the authoring preview, the draft review screen and
validation — so "where are the gaps in this sentence" has exactly one answer.

Every index from 1 to N must appear exactly once. A repeated marker is two
inputs writing to one blank; a missing one is an accepted answer no candidate
can earn. Both are refused.

### 1.3 Normalisation

`trim`, `caseSensitive`, `collapseSpaces` — all three **required booleans**, not
optional flags, because the kindest default (trim, ignore case, collapse) is not
what an absent field would give, and a blank that silently became case-sensitive
is a whole cohort losing a mark.

Applied in a fixed order — collapse, then trim, then case-fold — and to **both**
sides of the comparison, so it is symmetric. Text is NFC-normalised first, so a
composed `é` and a decomposed `e`+`◌́` are the same answer.

### 1.4 Scoring

Weight-based credit through `scoreFromCredit()` — the function matching and
ordering already share (Pass 7: two types with one scoring shape must share the
function). With the default weight of 1 everywhere this is exactly "the fraction
of blanks correct".

```
none                   every gap right → +maxMarks ; else −negativeMarks
partial                +maxMarks × c/W
partial_with_penalty   +maxMarks × c/W − negativeMarks × w/W
```

A gap left empty counts towards **neither** credit nor penalty. An item with
nothing in any gap scores **0 and is never penalised** — the rule every
auto-marked type in this engine follows.

### 1.5 The regular-expression alternative

Optional, per blank, accepted **as well as** the list.

It is run by the **worker**, while it marks a whole cohort, so a catastrophically
backtracking expression is an availability problem rather than a disclosure one.
The engine is pure and has no timeout of its own, so the defence is at authoring
time plus a bound on the input:

- `screenBlankPattern()` refuses a pattern over 200 characters, a quantified
  group that already contains an unbounded quantifier (`(a+)+`, `(\d*)*`,
  `(x+|y)+`), a backreference, look-behind, and anything that does not compile.
  It compiles the pattern **anchored exactly as grading will**, so a pattern
  that screens clean cannot throw later.
- Matching is anchored (`^(?:…)$`) — an unanchored `cat` would accept
  "concatenate".
- `MAX_BLANK_RESPONSE` caps the matched input at 200 characters, in Zod **and**
  in the matcher.

**This is a conservative screen, not a proof**, and the module says so. Paired
with the input cap it makes the worst case small rather than impossible.

---

## 2. What changed

| Area | Change |
|---|---|
| `lib/engine/types.ts` | `fill_in_blank` in `QuestionTypeKey` + `QUESTION_TYPE_KEYS`; `BlankNormalization`, `BlankSpec`, `FillInBlankPayload`, `BlankAnswer`, `FillInBlankKey`, `FillInBlankValue` |
| `lib/engine/question-types/fill-in-blank.ts` | **new** — the whole handler |
| `lib/engine/question-types/index.ts` | one registry line, one export line |
| `lib/engine/question-types/qti-fragments.ts` | `fillInBlankQtiExport()` |
| `lib/engine/qti/import.ts` | `applyTextEntry()` non-numeric branch now produces a `fill_in_blank` row |
| `lib/contracts/questions.ts` | enum, label, `BlankNormalization`/`BlankSpec`/`FillInBlankPayload`/`BlankAnswer`/`FillInBlankKey`, union member |
| `lib/contracts/attempts.ts` | `{ blanks }` on `ResponseValue`, bounded both ways |
| `lib/contracts/imports.ts` | six template columns |
| `lib/services/imports/row-mapper.ts` | aliases, the `fill_in_blank` branch, two helpers, engine-path→column mapping |
| `app/_components/answer-controls.tsx` | `FillInBlankAnswer` — the runner control |
| `app/_components/question-view.tsx` | dispatch; copy guards hoisted so both stem renderers share them |
| `app/(examiner)/…/question-composer.tsx` | `FillInBlankFields` — the authoring UI |
| `app/(student)/…/answer-review.tsx` | `FillInBlankReview` |
| `app/(examiner)/…/draft-review.tsx` | preview branch, so a QTI-imported row renders its gaps |
| `app/globals.css` | `.fib-stem`, `.blank-input`, `.fib-review-gap` |
| `app/login/page.tsx` | "Ten question types" → "Eleven" |
| `supabase/migrations/0017_fill_in_blank.sql` (+ rollback) | the CHECK constraint |

### 2.1 The migration, and why it is the only SQL

A new question type is not new machinery: `payload_jsonb` and `answer_key_jsonb`
hold whatever the handler validates, and delivery, grading, import and export
all dispatch through the registry (Pass 7's rule). So Postgres needs exactly one
thing — permission for the name to exist.

`question_versions.type` is a CHECK constraint widened by every pass that adds a
type (0010, 0011, 0015). 0015's header warns that forgetting it is a silent
failure: every engine test passes, the registry knows the type, and the INSERT is
refused with a constraint name and no explanation. This migration is that warning
being read.

**No function was added**, so the Pass 5 grant trap has nothing to catch and the
live anon probe is unchanged.

### 2.2 `database.types.ts` was NOT regenerated, deliberately

`question_versions.type` is a `text` column with a CHECK, not an enum. Checked
against the generated file: no type name appears in it, so the constraint change
produces no diff. Regenerating would have been a no-op commit.

---

## 3. Verification

### 3.1 Commands — all green

| Check | Result |
|---|---|
| `npm run verify` | **pass** — typecheck, lint + `lint:sql`, **2665 tests in 80 files**, build |
| `npx playwright test` | **pass** — **34 tests in 13 files**, nothing skipped |
| Migration forward | applied; constraint verified live to contain `fill_in_blank` |
| Migration backward | applied; constraint verified live to be back to the ten |
| Pass 5 anon-callability guard | green (unit guard **and** the live anon probe in the integration suite) |

The local Supabase stack was available for this pass, so **the integration and
E2E suites that Pass 14 could not run were run here** — 2665 + 34 tests, all
passing. That retroactively clears Pass 14's one open exit criterion as well;
`docs/PASS-14-VERIFICATION.md` §2.2 has been annotated.

### 3.2 The exit checks, one by one

**Author a multi-blank question with case/whitespace normalisation and an
alternative answer; a student answers it; it auto-grades with correct per-blank
partial credit.** — `tests/integration/fill-in-blank.test.ts`, against the real
database through the real services. Three gaps:

| Gap | Weight | Rule | Typed | Verdict |
|---|---|---|---|---|
| B1 | 1 | case-insensitive, spaces collapsed | `"  WaTeR  "` | right |
| B2 | 1 | **case-sensitive** (`Co`, a chemical symbol) | `"co"` | wrong |
| B3 | 2 | regex `[0-9]{4}`, no literal answers | `"1947"` | right |

credit = (1+2)/4 = 0.75 × 8 marks = **6**, asserted exactly. The test
discriminates: if case-sensitivity were not honoured the score would be 8.

**Engine unit tests cover the normalisation edges.** —
`lib/engine/question-types/__tests__/fill-in-blank.test.ts`, 95 tests: case on
and off, trim on and off, collapse on and off, tabs and newlines, a real
**non-breaking space** (with an assertion that guards the invisible literal from
being normalised away by an editor), composed vs decomposed Unicode,
whitespace-only input, multiple accepted answers, substring and superstring near
misses, a regex alternative, a pattern-only blank, empty and partial responses,
and every scoring policy at both ends of its scale.

**The type imports via XLSX.** — `tests/unit/import-fill-in-blank.test.ts`, 33
tests. Format: `|` between gaps, `;` between alternatives (never a comma — an
accepted answer routinely contains one). Six optional per-gap columns, each
accepting a single value that applies to every gap.

**The type imports via QTI textEntry.** — `lib/engine/qti/__tests__/import.test.ts`.
A `textEntryInteraction` whose `baseType` is **not** numeric now becomes a
`fill_in_blank` row, and a second test round-trips that row through
`draftRowToCells` → `mapRow` to a validated definition — proving the QTI path
still goes through the shared pipeline rather than beside it.

**The answer key is proven absent from the candidate payload.** — three places:
the registry's generic leak sweep, a dedicated suite that gives the key values
which could come from nowhere else (`SECRET-CITY`, `SECRET-PATTERN`), a suite
proving a payload-smuggled `accepted` is stripped, and the integration test
asserting `get_attempt_questions()` carries none of `H2O`, `"Co"`, `[0-9]{4}`,
`accepted` or `pattern` — plus that an **examiner's own** session is refused
`answer_key_jsonb` by Postgres.

**Migration proven both directions.** — §3.3.

### 3.3 The rollback, and what running it taught

Forward and backward were both applied to the live database and the constraint
read back each time.

The rollback refuses while any `fill_in_blank` question exists, because
`ALTER TABLE … ADD CONSTRAINT` validates existing rows: narrowing it would fail
partway and leave `question_versions` with **no type constraint at all** —
strictly worse than either state. Verified by inserting a real row and watching
the pre-flight refuse with the constraint left intact.

**Two things the first draft got wrong, found by running it rather than reading
it:**

1. The pre-flight joined `section_rules.question_id`, which does not exist — the
   column is `question_version_id`. Copied from 0015's rollback by eye; 0015 has
   it right. It errored on the first run.
2. The hint said "delete the QUESTIONS that own them, which cascades". **It does
   not.** `question_versions_no_delete` aborts the cascade (the Pass 4 §18
   lesson), and because it is a `FOR EACH STATEMENT` trigger it fires even when
   the cascade would touch **zero rows** — so deleting the question fails even
   after the versions are gone.

The hint now carries the procedure that was actually executed and verified:
disable the trigger, delete the questions, re-enable. It also says plainly that
this destroys an append-only record, which is the point of the refusal.

---

## 4. Security patterns carried forward

- **No `current_user`.** No function was added, so there is nowhere to put one.
- **No new anon surface.** The migration adds no function; the Pass 5 guard and
  the live anon probe are untouched and green.
- **No unqualified DML** — `lint:sql` green.
- **Zod on every input.** The response shape is bounded in both dimensions: at
  most 20 gaps, at most 200 characters each. This is the one response shape whose
  **size a candidate chooses**, and the length cap is also half of what makes an
  author's pattern safe to run.
- **Zero scoring logic outside `lib/engine`.** The runner control, the authoring
  form and the review screen all call engine functions (`splitStemByBlanks`,
  `blankMarkersIn`, `normaliseBlankText`, `screenBlankPattern`,
  `blankIsCorrect`) rather than reimplementing them. The purity guard passes.
- **No business logic in components.** The authoring form's inline validation is
  advisory and does **not** block Save: the three real layers (Zod, engine,
  database) run regardless, and a form that refuses on its own reading of a rule
  is a fourth place for that rule to be subtly different.
- **Append-only `audit_log`** — unchanged; authoring goes through the existing
  `authorQuestion` path, which already audits.

---

## 5. Scope not met

**QTI EXPORT carries a single-gap item only.** QTI 2.1 writes a multi-gap
sentence as several inline `textEntryInteraction` elements, each with its own
`responseDeclaration`; this platform's serialiser writes one interaction and one
response per item (`QtiExportItem`), which is all the ten previous types needed.

A multi-blank item is therefore **refused with the format's reason**, never
exported as its first gap — Pass 13's rule that an export a type cannot support
is a refusal and not an approximation. Teaching the serialiser about inline
multi-response items is a real piece of work and belongs in its own pass.

A single-gap item exports exactly, as `map_response` with one `mapEntry` per
accepted answer (QTI's own way of saying "any of these"), with `baseType`
`string` so a re-import reads it as text rather than numeric. What the format
cannot carry — the normalisation, the pattern alternative, a non-default weight
— is listed in `lossy` and ends up in the package README.

**QTI IMPORT reads one gap per item**, for the same reason: `parseAssessmentItem`
reads `supported[0]`. A QTI item with several text entries already triggers the
existing `qti_multiple_interactions` flag and a note telling the reviewer only
the first was mapped, so nothing is silently lost.

**The gap's position is appended, not recovered.** QTI puts the interaction
inline in the body, but the body is flattened to prose for the review screen and
the interaction element is skipped — so `[[1]]` goes at the end and the row's
note says, in as many words, to move it. A ten-second job for a reviewer looking
at the sentence; not something they would catch if a gap silently landed in the
wrong clause.

**The QTI draft path carries no per-gap normalisation.** `DRAFT_CELL_HEADERS` has
no blank columns, so an imported gap takes the defaults (trimmed,
case-insensitive, spaces collapsed) and the note says to change it in the
question bank afterwards. Adding six fields to `DraftQuestionRow` and the review
screen for a setting that is right by default in the overwhelming majority of
cases was not a trade worth making here.

---

## 6. Exit checks

| Criterion | Status |
|---|---|
| `fill_in_blank` handler implementing the whole interface | **met** |
| Normalisation: trim · case · collapse spaces · regex alternative | **met** |
| Per-blank marks; all-or-nothing **or** partial; optional negative marking | **met** |
| Unanswered scores 0, never a penalty | **met** — asserted under all three policies |
| Exhaustive unit tests on the normalisation edges | **met** — 95 tests |
| Migration, both directions proven | **met** — §3.3 |
| `database.types.ts` regenerated | **n/a** — no generated-type diff (§2.2) |
| Authoring UI: stem markers, per-blank answers, settings, marks, inline validation | **met** |
| Runner UI: inline inputs, accessible, labelled, keyboard-navigable | **met** |
| XLSX import | **met** — 33 tests |
| QTI `textEntryInteraction` (text, not numeric) → `fill_in_blank` | **met**, single-gap (§5) |
| Answer key never sent to the candidate | **met** — four independent assertions |
| Counts updated to 11 real types | **met** — login panel, labels, design brief |
| No new SECURITY DEFINER / `current_user` traps | **met** — no function added |
| Anon-callability guard green | **met** — unit guard and live probe |
| Zero scoring logic outside `lib/engine` | **met** |
| `npm run verify` green | **met** — 2665 tests, 80 files |
| Every existing behavioural and E2E test still green | **met** — 34 E2E in 13 files |
