-- =============================================================================
-- 0017_fill_in_blank.down.sql — reverses Pass 15
--
-- Narrows `question_versions_type_check` back to the ten types 0015 left it
-- with. There is nothing else to undo: 0017 created no table, no column, no
-- index and no function.
--
-- ## What rolling back MEANS
--
-- The `fill_in_blank` HANDLER ships with the application code, not with this
-- migration. A database rolled back under an application that still knows the
-- type would accept an authoring request the engine validates happily and then
-- refuse the INSERT on a constraint — which is the confusing failure 0015's
-- header warns about, arriving from the other direction.
--
-- Worse, an EXISTING fill-in-the-blank question would make the narrowed
-- constraint un-addable at all: `ALTER TABLE … ADD CONSTRAINT` validates every
-- existing row, so the statement below would simply fail partway, leaving the
-- table with NO type constraint — strictly worse than either state.
--
-- The pre-flight therefore REFUSES while any such question exists, and says
-- how to proceed.
--
-- ## Getting rid of the rows is HARDER than it looks, and the hint says so
--
-- `question_versions` is append-only (Pass 1: no UPDATE or DELETE grant, plus
-- STATEMENT-level triggers that reject even `service_role`). Two consequences
-- were verified against a live database rather than assumed:
--
--   1. Deleting the parent `questions` row does NOT cascade the versions away.
--      `question_versions_no_delete` aborts the cascade, exactly as Pass 4 §18
--      found for `responses` — so the whole tree is undeletable while it is on.
--   2. The trigger is `FOR EACH STATEMENT`, so it fires even when the cascade
--      would remove ZERO rows. Deleting the question therefore fails too, even
--      after the versions are gone.
--
-- So the only way back is to disable that trigger for the duration, which is a
-- deliberate act by someone with the table's ownership — and it destroys an
-- append-only record, which is the point of the refusal. The hint spells out
-- the exact statements rather than saying "delete the questions", which does
-- not work.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight — never leave the table with no type constraint
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_versions integer;
  v_published integer;
begin
  select count(*) into v_versions
  from public.question_versions
  where type = 'fill_in_blank';

  select count(*) into v_published
  from public.question_versions qv
  where qv.type = 'fill_in_blank'
    and exists (
      select 1
      from public.section_rules sr
      join public.sections s on s.id = sr.section_id
      join public.exam_versions ev on ev.id = s.exam_version_id
      where ev.published_at is not null
        and sr.question_version_id = qv.id
    );

  if v_versions > 0 then
    raise exception using
      errcode = 'raise_exception',
      message = format(
        'Refusing to roll back 0017: %s fill_in_blank question version(s) exist, %s of them in a '
        'published exam. Narrowing the type constraint would fail against those rows and leave '
        'question_versions with no type constraint at all.',
        v_versions, v_published),
      hint =
        'question_versions is append-only and its DELETE trigger is statement-level, so neither '
        'the versions nor the questions that own them can be removed while it is enabled -- the '
        'cascade is aborted, and it is aborted even when it would touch no rows. To proceed, and '
        'only once you are certain no paper containing these questions has been sat: '
        'ALTER TABLE public.question_versions DISABLE TRIGGER question_versions_no_delete; '
        'DELETE FROM public.questions q USING public.question_versions qv '
        'WHERE qv.question_id = q.id AND qv.type = ''fill_in_blank''; '
        'ALTER TABLE public.question_versions ENABLE TRIGGER question_versions_no_delete; '
        'then run this rollback again. This destroys an append-only record -- the audit_log rows '
        'for those questions survive, the questions themselves do not.';
  end if;
end
$pre$;

-- -----------------------------------------------------------------------------
-- 2. Back to the 0015 constraint
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering',
                  'essay', 'file_upload', 'photo_upload', 'coding'));

comment on column public.question_versions.type is
  'The question type key, dispatched through lib/engine''s registry. Widened by each pass '
  'that adds a type: 0010 matching/ordering, 0011 essay/file_upload/photo_upload, '
  '0015 coding. The payload and answer-key SHAPES are validated by the type''s handler, '
  'never here.';
