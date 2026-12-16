# Pass 1 — verification record

Question bank + import, built on Pass 0. Everything below was executed on this
machine against local Supabase (Postgres 17.12, Supabase CLI 3.6.0).

## Exit check 1 — engine unit tests cover every grading case

`npm run test` → **16 files, 463 tests passed** (Pass 0 ended at 77).

| Suite | Tests | What it pins down |
| --- | --- | --- |
| `question-types/__tests__/mcq-single` | 41 | definition validation, option-order application, response shapes, grading table |
| `question-types/__tests__/mcq-multi` | 58 | all three scoring policies enumerated row by row, proportional-credit edges |
| `question-types/__tests__/numeric` | 80 | absolute + relative tolerance boundaries, response coercion, definition rules |
| `question-types/__tests__/true-false` | 16 | two-option constraint, shared code path with mcq_single |
| `question-types/__tests__/registry` | 37 | dispatch, frozen registry, candidate-view leak checks per type |
| `lib/engine/__tests__/purity` | 19 | the engine stays I/O-free (now covers all 6 new handler files) |
| `tests/unit/import-header-map` | 31 | header matching, aliases, reordering, duplicates |
| `tests/unit/import-row-mapper` | 61 | row → definition, plus 24 distinct malformed-row cases |
| `tests/unit/answer-key-containment` | 6 | answer-key confidentiality, enforced mechanically |
| `tests/integration/question-bank-rls` | 25 | RLS + the answer-key guarantee against real Postgres |
| `tests/integration/import` | 19 | dry-run and commit end to end |

### The grading schemes, as specified by the tests

`mcq_multi` with correct set `{b, d}`, `maxMarks 4`, `negativeMarks 2`:

| Response | `none` | `partial` | `partial_with_penalty` |
| --- | --- | --- | --- |
| unanswered | 0 | 0 | 0 |
| `{b, d}` exact | **+4** | **+4** | **+4** |
| `{b}` (half the key) | −2 | **+2** | **+2** |
| `{b, a}` (one wrong) | −2 | **0** | **−2** |
| `{b, d, a}` (superset) | −2 | **0** | **−2** |
| `{a, c}` (all wrong) | −2 | 0 | −2 |

Both partial modes forfeit proportional credit the moment a wrong option is
picked (the JEE-style scheme) and differ only in whether a penalty applies.
Proportional credit is `maxMarks × hits / |correct|`, rounded to 3 decimals to
match `numeric(8,3)` storage — `4 × 1/3 = 1.333`, `4 × 2/3 = 2.667`.

`numeric` tolerance boundaries are **inclusive** and tested on both sides:
9.9 and 9.7 both score full marks against 9.8 ±0.1, while 9.90001 does not.
Relative mode uses `|expected| × tolerance`, so the band around 0 is empty —
`validateDefinition` rejects `relative` with `expected = 0` rather than letting
it silently degrade to exact-match. A float-error epsilon makes `0.1 + 0.2`
count as `0.3` at a zero tolerance.

An unanswered item scores **0 under every policy and every type** — never a
penalty. That is asserted once per type and once per multi-select policy.

### A real bug the tests caught

`penalty()` returned `-0` when `negativeMarks` was 0, because `-Math.abs(0)` is
negative zero. It would have reached the score column and compared unequal to 0
under `Object.is`. `roundMarks` now collapses it.

## Exit check 2 — import a sample bank end to end

`npm run smoke:import` against `npm run dev`, as the seeded examiner — 38 checks,
all passing:

```
template      downloads · 19,543 bytes · served as xlsx · carries every documented column
bank          examiner creates a bank (201) · student is refused (403)
sample bank   dry-run clean (4/4 rows, all four question types)
              commit refuses a mismatched fingerprint (409)
              commit writes the bank (201) → 4 questions, 4 versions
reading back  examiner lists 4 questions · response carries no answer key
              every question points at a published version
              student sees none of them (0)
answer keys   examiner reads {"correctOptionId":"A"} (200) · student refused (403)
audit         bank.create · import.dry_run · import.commit, exactly one commit
```

## Exit check 3 — a malformed sheet is rejected with per-row errors, nothing written

Same smoke run, and `tests/integration/import.test.ts`. The malformed fixture
breaks each row differently and every row's error is anchored to the column that
caused it:

| Sheet row | Defect | Reported against |
| --- | --- | --- |
| 2 | type `essay` | `type` |
| 3 | empty stem | `stem` |
| 4 | answer key not among options | `correct` |
| 5 | only one option | `optionA` |
| 6 | marks `"four"` | `marks` |
| 7 | negative marks `-2` | `negative` |
| 8 | two answers for a single-choice item | `correct` |
| 9 | numeric answer `"quite fast"` | `correct` |
| 10 | relative tolerance around 0 | `tolerance` |
| 11 | difficulty `9` | `difficulty` |
| 12 | every option marked correct | `correct` |
| 13 | duplicate `externalRef` | `externalRef` |
| 14 | *(valid)* | — |

Whole-file problems are reported before any row is read: a missing required
column, a duplicated header, a sheet name that does not exist (the message names
the sheets that do), headers with no data rows, a non-`.xlsx` upload, an empty
upload.

After both the dry run **and** the refused commit, `questions` in the target bank
is still **0**. Row 14 being valid is the point: one good row among bad ones
imports nothing.

### A real bug the tests caught

Duplicate-`externalRef` detection originally only looked at rows that had passed
every other check, so a duplicate could hide behind an unrelated error on the
same row. `MappedRow` now carries `externalRef` regardless of validity and the
check spans every row.

## Exit check 4 — `npm run verify` green

| Step | Result |
| --- | --- |
| `typecheck` | clean (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| `lint` | 0 errors, 0 warnings |
| `lint:sql` | every `DELETE`/`UPDATE` in `supabase/` is qualified |
| `test` | 463 passed, stable across 3 consecutive runs |
| `build` | 22 routes compiled |
| `npm audit --audit-level=high` | 0 vulnerabilities |

## Exit check 5 — migration proven both directions

```
supabase migration up            → Applying 0002_question_bank.sql ✓
  11 tables · RLS enabled on all 11 · 36 policies · 10 app.* predicates
  answer_key_jsonb SELECT grants: postgres, service_role   ← not `authenticated`

npm run db:rollback              → COMMIT ✓
  Pass 1 tables remaining: 0 · policies back to 22 · Pass 0's 7 app.* fns intact
  demo users untouched (user cleanup belongs to 0001, not 0002)

npm run db:migrate               → re-applied ✓ → 36 policies
npm run test:integration         → 72 passed ✓
```

The chained sequence CI runs was also verified end to end:
`db:rollback 0002` → `db:rollback 0001` → (schema empty, no migration rows, no
demo users) → `migration up` (both) → `db:seed` → **463 tests pass**.

`database.types.ts` was regenerated after the migration and again after the
round trip; it is byte-identical both times.

## How answer keys are kept from students

Four independent layers, each asserted:

1. **No GRANT.** `authenticated` holds `INSERT` on
   `question_versions.answer_key_jsonb` but no `SELECT`. Postgres refuses the
   column before RLS is consulted — and because PostgREST expands `select=*` to
   every column, `select('*')` on that table is refused outright. Verified for a
   student, an **examiner** and an **org admin**.
2. **One audited read path.** `public.get_answer_key()` is SECURITY DEFINER and
   checks role first (`app.is_authoring_role()`), then bank access
   (`app.can_access_bank()`). A student gets `42501` from Postgres, not from a
   check in a route handler. Role is checked before existence, so a student
   learns nothing about which versions exist.
3. **No field to leak into.** `CandidateView` in `lib/engine/types.ts` has no
   answer-key field, and every handler builds it field by field. Each type's
   candidate view is serialised and asserted not to contain `answerKey`,
   `correctOptionId`, `correctOptionIds` or `expected`.
4. **A build-time grep.** `tests/unit/answer-key-containment.test.ts` strips
   comments, then fails if `answer_key_jsonb` appears in code outside the
   generated types, the import writer, and the suites that prove it is
   unreadable. Proven to fail: a probe component selecting the column was
   reported as an offender.

## Deviations and judgement calls

1. **Handlers live in `lib/engine/question-types/`**, per your instruction,
   rather than the sibling `lib/question-types/` of BUILD-SPEC §3. This is the
   better location — it brings them inside the purity guard, which now covers all
   six files. The Pass 0 stub at `lib/question-types/` was removed.
2. **`grade()` takes a fourth, optional `payload` argument.** The spec writes
   `grade(value, answerKey, policy)`, but a numeric item's tolerance lives in the
   payload (candidates are told how precise to be), not in the key. The
   alternative — special-casing numeric outside the interface — was worse. Choice
   types ignore it; `gradeResponse()` supplies it so callers never think about it.
3. **An `orgs`-style addition: `questions.external_ref`.** Not in the spec's
   model. It makes an import traceable to its source row and lets a re-import be
   idempotent per bank (`unique (bank_id, external_ref)`).
4. **Import columns `tolerance`, `toleranceMode`, `unit`, `externalRef`** extend
   the spec's §8 column list. Numeric items cannot be authored without a
   tolerance, so the template must carry it.
5. **No `imports` table.** The spec's MVP model has none, so dry-run is
   stateless: commit re-parses and re-validates the same bytes, and the sha256
   fingerprint ties the confirm to the previewed file. This is strictly safer
   than trusting a stored preview, at the cost of re-uploading on confirm.
6. **Commit is not a single transaction.** supabase-js has no multi-statement
   transaction, so rows are written one question at a time. Validation runs to
   completion first, so a partial write means an infrastructure failure rather
   than a bad row; the error message says how many were written and tells the
   user to re-run the preview. **Worth revisiting in Pass 2** — the clean fix is a
   single SECURITY INVOKER RPC that takes the whole batch as JSONB.
7. **Reviewers cannot currently reach a bank.** Per your instruction a bank is
   visible to "its owner (examiner) and org_admins", while answer keys go to
   "examiner/reviewer/org_admin". `get_answer_key` accepts the reviewer role, but
   a reviewer who owns no bank can never satisfy the bank-access half, so the
   role is inert for now. Making it useful needs either bank-level sharing or an
   org-wide reviewer read — **a decision for you**, deferred rather than guessed.
8. **`media_assets` is schema-only.** Created with RLS and policies as
   instructed, but nothing writes to it until rich-text/image authoring lands.
