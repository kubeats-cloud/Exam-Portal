-- =============================================================================
-- 0017_fill_in_blank.sql — Pass 15 (the fill-in-the-blank question type)
--
-- Smaller even than 0016, and for the same reason: a new question type is not
-- new machinery. `question_versions.payload_jsonb` and `answer_key_jsonb` hold
-- whatever shape the type's handler validates, the registry dispatches on
-- `type`, and delivery, grading, import and export were all written to go
-- through that registry (the Pass 7 rule: a new type touches the registry and
-- nothing else). So Postgres needs exactly ONE thing — permission for the new
-- type name to exist.
--
-- ## Why that one thing is not optional
--
-- `question_versions.type` is a CHECK constraint rather than an enum, widened
-- by each pass that adds a type (0010 added matching and ordering, 0011 the
-- three manual ones, 0015 coding). Forgetting it is a silent failure of the
-- most annoying kind: every engine test passes, the registry knows the type,
-- and the INSERT is refused at authoring time with a constraint name and no
-- explanation. 0015 wrote that warning down; this migration is it being read.
--
-- ## What this migration deliberately does NOT add
--
--   * **No function.** Nothing about a blank needs to be decided in SQL. The
--     normalisation, the matching and the per-blank credit are pure engine code
--     with unit tests — and a function here would be a new surface to secure
--     for no gain (0016's reasoning, unchanged).
--   * **No new column.** The accepted answers go to `answer_key_jsonb`, so the
--     Pass 1 protection applies untouched: `authenticated` has INSERT but no
--     SELECT on that column, `select('*')` on the table is refused by Postgres,
--     and the only read path is `public.get_answer_key()`. A `fill_in_blank`
--     key is protected by exactly the same missing GRANT that protects a
--     coding item's hidden tests.
--   * **No new index.** A fill-in-the-blank item is found the way every other
--     question is: through its bank.
--
-- PASS 3-14 SECURITY PATTERNS CARRIED FORWARD:
--   * no `current_user` anywhere (there is no function here to put one in);
--   * NO new anonymous-callable surface — this migration adds no function, so
--     the Pass 5 grant trap has nothing to catch and the live anon probe is
--     unchanged;
--   * no unqualified DELETE/UPDATE;
--   * `question_versions` stays append-only: this alters a CONSTRAINT, not a
--     row, so the statement triggers from Pass 1 are not involved.
--
-- Rollback: supabase/migrations/rollback/0017_fill_in_blank.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The type
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering',
                  'essay', 'file_upload', 'photo_upload', 'coding', 'fill_in_blank'));

comment on column public.question_versions.type is
  'The question type key, dispatched through lib/engine''s registry. Widened by each pass '
  'that adds a type: 0010 matching/ordering, 0011 essay/file_upload/photo_upload, '
  '0015 coding, 0017 fill_in_blank. The payload and answer-key SHAPES are validated by '
  'the type''s handler, never here — Postgres owns which names are legal, the engine owns '
  'what each one means.';
