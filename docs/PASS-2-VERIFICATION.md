# Pass 2 — verification record

Exam builder + scheduling, plus two Pass 1 carry-over fixes. Executed against
local Supabase (Postgres 17.12, Supabase CLI 3.6.0).

## Migration numbering — read this first

You asked for the exam schema in `0003`. It landed in **`0004_exam_builder.sql`**,
because the two carry-over fixes also needed schema changes and had to apply
*first*:

| Migration | Contents |
| --- | --- |
| `0003_import_atomic_reviewer.sql` | (A) atomic import RPC, (B) reviewer read access |
| `0004_exam_builder.sql` | exams, exam_versions, sections, section_rules, schedules, assignments, accommodations |

Folding the fixes into the exam migration would have meant one rollback for two
unrelated concerns; numbering the exam migration `0003` and the fixes `0004`
would have put them in the wrong order. Granular, independently reversible
migrations seemed worth the renumber — both were rolled back and re-applied
separately to prove it.

## Carry-over fix (A) — the import is atomic

`commitImport` no longer writes row by row from Node. It builds a JSONB array and
makes **one call** to `public.import_questions_batch(bank_id, rows, file_name,
fingerprint)` — SECURITY INVOKER, so RLS and the 0002 policies still apply to
every statement inside. A plpgsql body runs in a single transaction, and the
audit entry is written **inside** it.

Atomicity is proven by driving the RPC directly with rows that pass application
validation but violate a database constraint — the honest way to simulate a
mid-write failure (`tests/integration/import-atomic.test.ts`, 11 tests):

| Scenario | Result |
| --- | --- |
| 3 good rows | 3 questions + 3 versions written, audit id returned |
| 3 good rows, then `type = 'essay'` (CHECK violation on the **last** row) | error; **0 rows written** — the three good ones rolled back |
| duplicate `external_ref` mid-batch | error; 0 rows written |
| `default_marks = 0` (CHECK violation) | error; 0 rows written |
| any failure | **the `import.commit` audit row rolls back too** |

Guards: non-array payload, empty batch, missing `answer_key`, missing
`stem_rich`, and a bank the caller cannot reach (RLS hides it, so the RPC reports
it absent).

The `UPDATE public.questions SET current_version_id … WHERE id = v_question_id`
inside the RPC is filtered on the primary key — the `replace_leads` rule.

## Carry-over fix (B) — the reviewer role works

Before this, `get_answer_key` accepted the reviewer role but a reviewer owning no
bank could never satisfy the bank-access half, so the role was inert. 0003 splits
read reach from write reach:

- `app.can_read_bank()` — owner, org admin, **or a reviewer anywhere in the org**
- `app.can_access_bank()` — owner or org admin only (unchanged; gates every write)
- `app.is_authoring_role()` — now `super_admin, org_admin, examiner`; **reviewer removed**
- `app.is_answer_key_role()` — the authoring roles **plus** reviewer

`tests/integration/reviewer-access.test.ts` (16 tests) asserts both halves against
a bank the reviewer does **not** own:

| Claim | Result |
| --- | --- |
| sees a bank it does not own | ✓ |
| sees its questions and the safe version columns | ✓ |
| **still** cannot select `answer_key_jsonb` directly | permission denied |
| reads a key through `get_answer_key` | ✓ |
| cannot create a bank / insert a question / insert a version | error |
| cannot edit or delete what it can read | 0 rows matched |
| cannot run `import_questions_batch` | error |
| examiner and org_admin reach unchanged | ✓ |
| a student still sees nothing | ✓ |

**Every answer-key read is now audited.** `get_answer_key` became `VOLATILE` and
appends a `question.answer_key_read` row naming the actor, the version and the
bank. A *refused* read writes nothing — asserted.

A `reviewer` demo user (`reviewer@demo.exam-portal.test`) was added to the seed.

### A real bug this surfaced

Routing `question_banks_select` through `app.can_read_bank(id)` broke bank
creation: a STABLE function that re-queries its own table sees the
statement-start snapshot, which does not contain the row an `INSERT … RETURNING`
just produced. The policy now evaluates the row's own columns inline. The same
trap is documented and avoided in `exams_select`.

## Exit check 1 — build and publish an exam from the Pass 1 sample bank

`npm run smoke:exam` against `npm run dev` — **45 checks, all passing**. The exam
mixes a fixed section with a pool-draw section, as asked:

```
question bank   bank created · dry-run clean 8/8 · import committed atomically · 8 questions
exam            created + first draft version · student refused (403)
sections        Part A — Core (fixed) · Part B — Drawn (partial_with_penalty, 4 marks each)
questions       2 fixed added · pool filter matches 6 · draw of 99 refused (400) · draw of 3 added
publish         publishable · 5 questions / 20 marks · published · audited
                second publish refused (409) · published sections frozen (409)
composition     same seed → same paper · 6 seeds → 6 distinct papers
                every candidate sits the same total (5 items / 20 marks)
scheduling      window scheduled · stored UTC · rendered Asia/Kolkata
                bad zone refused (400) · backwards window refused (400)
                cohort assigned · duplicate refused (409) · expands to 1 candidate
                accommodation 1.5× set · 10× refused (400)
visibility      student sees the schedule, not the exam, not the paper (404), empty pool
audit           exam.create · exam.publish · schedule.create · import.commit
```

## Exit check 2 — pool-draw selection is deterministic per seed

Selection and shuffling are pure, in `lib/engine/draw/` — 55 tests.

**Reproducible.** The same seed produces the identical draw across 20 repeats; the
same blueprint and seed produce a byte-identical paper across 20 repeats.

**Order-independent, by design.** The pool is *canonicalised* (sorted by its
stable key) before any randomness, so the draw does not depend on the order
Postgres returned the rows in. Asserted with the pool forward, reversed and
scrambled — all three give the same selection. Reproducibility that only holds by
luck of query plan is not reproducibility.

**Sub-seeds per decision.** `draw:<ruleId>`, `order:<sectionId>` and
`options:<questionVersionId>` each derive their own stream, so editing one part
of an exam does not reshuffle the others — asserted by adding a question and
checking an unrelated question's option order is unchanged.

Also covered: `drawCount === poolSize` is a pure shuffle; a draw larger than its
pool is refused; selections spread across the whole pool over 200 seeds; 200
candidates drawing 5 from 20 receive >150 distinct papers; option orders are true
permutations; a numeric item gets an empty option order; `Math.random()` and
`Date.now()` remain banned by the purity guard, which now covers all 11 engine
files.

## Exit check 3 — publishing validates and freezes

`validateExamVersion` (50 tests) is the publish gate, and it is pure — the service
resolves pool sizes and hands them over. It rejects:

- an exam with no sections, or a section with no questions
- **`draw_count > pool size`** (the named check), with the real numbers in the message
- a pool containing the same question twice
- a pool whose questions are worth different marks (the paper total would depend
  on what a candidate happened to draw) — unless a marks override levels it
- duplicate or non-contiguous section order
- the same fixed question twice, or a fixed question that also sits in a draw pool
  (a candidate could meet it twice)
- an incoherent scoring policy (unknown partial-credit mode, negative override
  while negative marking is off, non-positive marks override)
- incoherent settings (linear navigation that allows going back, answers released
  immediately, section timing with a section that has no duration, exam timing
  with no total)

and warns about section durations exceeding the exam clock, and a pool barely
larger than its draw.

Freezing is enforced in the database, not just the service:

| Attempt on a published version | Result |
| --- | --- |
| update the `exam_versions` row | rejected — **including as `service_role`** |
| rename a section | rejected |
| insert a section rule | rejected |
| publish again | rejected (409) |
| schedule a **draft** version | rejected by trigger (409) |

## Exit check 4 — `npm run verify` green

| Step | Result |
| --- | --- |
| `typecheck` | clean (`strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`) |
| `lint` | 0 errors, 0 warnings |
| `lint:sql` | every `DELETE`/`UPDATE` in `supabase/` is qualified |
| `test` | **673 passed** across 23 files (Pass 1 ended at 463) |
| `build` | 40 routes compiled |
| `npm audit --audit-level=high` | 0 vulnerabilities |

New since Pass 1: 50 exam-validation, 31 selection, 24 composition, 24 RNG, 40
exam-builder integration, 16 reviewer, 11 atomic-import, and 14 more purity tests.

## Exit check 5 — migrations proven both directions

```
migration up                → 0003 ✓ 0004 ✓
  18 tables · RLS on all 18 · 66 policies · 25 app.* predicates
  answer_key_jsonb SELECT grants: postgres, service_role   ← still not `authenticated`

db:rollback -- 0004         → COMMIT ✓
  Pass 2 tables remaining: 0 · policies back to 36 · migrations 0001,0002,0003

db:rollback -- 0003         → COMMIT ✓
  import_questions_batch gone · app.can_read_bank gone
  get_answer_key back to STABLE · is_authoring_role includes reviewer again
  question_banks_select back to the Pass 1 predicate · 36 policies · migrations 0001,0002

migration up                → both re-applied ✓ → 18 tables, 66 policies
test:integration            → 139 passed ✓
```

`database.types.ts` was regenerated after each step; byte-identical on repeat.

## Design notes worth your attention

1. **The database only fetches the pool.** `resolvePool` runs the tag/difficulty/
   type filter and returns `{key, questionVersionId, questionId, defaultMarks,
   optionCount}`. Which candidates are drawn, in what order, with what option
   order, is decided entirely in `lib/engine/draw` from the seed. No `ORDER BY
   random()` anywhere.
2. **Papers carry no question text and no keys.** `ComposedPaper` has fields for
   ids, positions, marks and option order — nothing else. The composition tests
   serialise a paper and assert `answerKey`, `correctOptionId`,
   `correctOptionIds`, `expected` and `stem` are all absent.
3. **Times are UTC; `schedules.timezone` is for rendering only.** A trigger
   validates the zone against `pg_timezone_names` when it is typed, so a typo
   fails at authoring rather than on exam morning. The schedules page formats
   each window with `Intl.DateTimeFormat` in that zone.
4. **A schedule can only point at a published version** — enforced by trigger.
   Scheduling a draft would let the paper change under an assigned candidate.
5. **Pool questions must be worth equal marks.** Otherwise two candidates sitting
   the same exam face different totals. A rule- or section-level marks override
   is the sanctioned way to mix them.
6. **`section_rules.question_version_id` is `ON DELETE RESTRICT`** — a question an
   exam depends on cannot be deleted out from under it. This means a bank cannot
   be deleted while an exam references it; test cleanup drops exams first.

## Deviations

1. **Exam schema is `0004`, not `0003`** — see the top of this document.
2. **`sections.ord` must run 1…n with no gaps.** Not specified, but a gap or a
   repeat makes the intended running order ambiguous.
3. **`section_rules.ord` added** (not in the spec's model) so fixed questions keep
   a stable authored order within a section.
4. **`schedules.org_id` is denormalised** from the exam so org-scoped RLS does not
   walk schedule → version → exam on every row.
5. **`exam_versions.summary_jsonb` added** — the engine's validation report as it
   stood at publish time, so the frozen version carries its own provenance.
6. **No "create next version" action yet.** A published version is frozen and the
   schema supports `version = n+1`, but the UI has no button for it. Cloning a
   published version into a new draft is a natural Pass 3 addition — flagging it
   rather than half-building it.
7. **The builder's fixed-question picker takes pasted ids.** A proper
   question-browser-with-checkboxes belongs with the authoring UI work; the API
   (`POST /sections/:id/rules` with `questionVersionIds`) is the real interface
   and is fully tested.
