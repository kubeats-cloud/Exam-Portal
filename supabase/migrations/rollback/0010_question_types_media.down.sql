-- =============================================================================
-- 0010_question_types_media.down.sql — reverses Pass 7
--
-- Restores the Pass 1 `media_assets` shape, the Pass 5/4 bodies of
-- `get_attempt_questions()` and `get_attempt_review()`, and the Pass 1/3 shape
-- of `import_questions_batch()`.
--
-- ## The one thing this rollback cannot undo
--
-- Narrowing `question_versions.type` back to the four MVP types FAILS if a
-- matching or ordering question has been authored, and that is correct: the
-- constraint is validated against existing rows, and silently deleting a
-- reviewer's questions to make a rollback succeed would be far worse than a
-- rollback that stops and says why. Remove those questions first if the
-- rollback is genuinely wanted. The same applies to the bucket: its objects are
-- left in place, because dropping it would destroy figures that a re-applied
-- migration would otherwise still be able to serve.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. import_questions_batch — back to four parameters
-- -----------------------------------------------------------------------------
drop function if exists public.import_questions_batch(uuid, jsonb, text, text, text);

create or replace function public.import_questions_batch(
  p_bank_id     uuid,
  p_rows        jsonb,
  p_file_name   text default null,
  p_fingerprint text default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_actor       uuid := (select auth.uid());
  v_row         jsonb;
  v_index       integer := 0;
  v_question_id uuid;
  v_version_id  uuid;
  v_questions   integer := 0;
  v_versions    integer := 0;
  v_audit_id    bigint;
  v_tags        text[];
begin
  if v_actor is null then
    raise exception 'import_questions_batch requires an authenticated session'
      using errcode = '42501';
  end if;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be a JSON array' using errcode = '22023';
  end if;

  if jsonb_array_length(p_rows) = 0 then
    raise exception 'p_rows is empty; nothing to import' using errcode = '22023';
  end if;

  if jsonb_array_length(p_rows) > 2000 then
    raise exception 'p_rows has % entries; the limit for one import is 2000',
      jsonb_array_length(p_rows) using errcode = '22023';
  end if;

  if not exists (
    select 1 from public.question_banks b
    where b.id = p_bank_id and b.status = 'active'
  ) then
    raise exception 'question bank not found or not active' using errcode = 'P0002';
  end if;

  for v_row in select value from jsonb_array_elements(p_rows)
  loop
    v_index := v_index + 1;

    if coalesce(v_row ->> 'type', '') = ''
       or coalesce(v_row ->> 'stem_rich', '') = '' then
      raise exception 'row %: type and stem_rich are required', v_index
        using errcode = '22023';
    end if;

    if v_row -> 'answer_key' is null or jsonb_typeof(v_row -> 'answer_key') = 'null' then
      raise exception 'row %: answer_key is required', v_index using errcode = '22023';
    end if;

    v_tags := coalesce(
      (select array_agg(t) from jsonb_array_elements_text(coalesce(v_row -> 'tags', '[]'::jsonb)) as t),
      '{}'::text[]
    );

    insert into public.questions (
      bank_id, tags, difficulty, external_ref, status, created_by
    )
    values (
      p_bank_id,
      v_tags,
      nullif(v_row ->> 'difficulty', '')::integer,
      nullif(v_row ->> 'external_ref', ''),
      'draft',
      v_actor
    )
    returning id into v_question_id;

    v_questions := v_questions + 1;

    insert into public.question_versions (
      question_id, version, type, stem_rich, payload_jsonb, answer_key_jsonb,
      default_marks, negative_marks, created_by
    )
    values (
      v_question_id,
      1,
      v_row ->> 'type',
      v_row ->> 'stem_rich',
      coalesce(v_row -> 'payload', '{}'::jsonb),
      v_row -> 'answer_key',
      (v_row ->> 'default_marks')::numeric,
      coalesce((v_row ->> 'negative_marks')::numeric, 0),
      v_actor
    )
    returning id into v_version_id;

    v_versions := v_versions + 1;

    update public.questions
       set current_version_id = v_version_id,
           status = 'published'
     where id = v_question_id;
  end loop;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor,
    app.current_org_id(),
    'import.commit',
    'import',
    p_bank_id,
    jsonb_build_object(
      'fileName', p_file_name,
      'fingerprint', p_fingerprint,
      'questionsCreated', v_questions,
      'versionsCreated', v_versions
    )
  )
  returning id into v_audit_id;

  return jsonb_build_object(
    'questionsCreated', v_questions,
    'versionsCreated', v_versions,
    'auditEventId', v_audit_id
  );
end;
$fn$;

revoke all on function public.import_questions_batch(uuid, jsonb, text, text) from public, anon;
grant execute on function public.import_questions_batch(uuid, jsonb, text, text)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. get_attempt_review — back to the 0007 column list
-- -----------------------------------------------------------------------------
drop function if exists public.get_attempt_review(uuid);

create or replace function public.get_attempt_review(p_attempt_id uuid)
returns table (
  attempt_item_id     uuid,
  item_position       integer,
  section_id          uuid,
  section_title       text,
  question_version_id uuid,
  type                text,
  stem_rich           text,
  payload_jsonb       jsonb,
  option_order        integer[],
  max_marks           numeric,
  score               numeric,
  response_value      jsonb,
  answer_key          jsonb,
  rubric_jsonb        jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_attempt  public.attempts%rowtype;
  v_released timestamptz;
  v_allowed  boolean;
begin
  if v_actor is null then
    raise exception 'get_attempt_review requires an authenticated session' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_attempt.user_id <> v_actor and not app.can_watch_attempt(p_attempt_id) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  select r.released_at into v_released
  from public.results r where r.attempt_id = p_attempt_id;

  if v_released is null then
    raise exception 'this result has not been released yet' using errcode = '42501';
  end if;

  select
    coalesce((ev.settings_jsonb -> 'feedback' ->> 'showCorrectAnswers')::boolean, false)
    and (now() >= s.closes_at or app.live_attempts_on_schedule(s.id) = 0)
  into v_allowed
  from public.exam_versions ev
  join public.schedules s on s.id = v_attempt.schedule_id
  where ev.id = v_attempt.exam_version_id;

  if not coalesce(v_allowed, false) and v_attempt.user_id = v_actor then
    raise exception 'answer review is not available for this exam'
      using errcode = '42501';
  end if;

  return query
  select
    ai.id,
    ai.position,
    ai.section_id,
    sec.title,
    ai.question_version_id,
    qv.type,
    qv.stem_rich,
    qv.payload_jsonb,
    ai.option_order,
    ai.max_marks,
    g.score,
    r.value_jsonb,
    qv.answer_key_jsonb,
    g.rubric_jsonb
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.sections sec on sec.id = ai.section_id
  left join public.responses r on r.attempt_item_id = ai.id
  left join public.grades g on g.attempt_item_id = ai.id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

revoke all on function public.get_attempt_review(uuid) from public, anon;
grant execute on function public.get_attempt_review(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. get_attempt_questions — back to the 0005 column list
-- -----------------------------------------------------------------------------
drop function if exists public.get_attempt_questions(uuid);

create or replace function public.get_attempt_questions(p_attempt_id uuid)
returns table (
  attempt_item_id     uuid,
  item_position       integer,
  section_id          uuid,
  question_version_id uuid,
  type                text,
  stem_rich           text,
  payload_jsonb       jsonb,
  option_order        integer[],
  max_marks           numeric,
  negative_marks      numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor  uuid := (select auth.uid());
  v_owner  uuid;
  v_status text;
begin
  if v_actor is null then
    raise exception 'get_attempt_questions requires an authenticated session'
      using errcode = '42501';
  end if;

  select a.user_id, a.status into v_owner, v_status
  from public.attempts a
  where a.id = p_attempt_id;

  if v_owner is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_owner <> v_actor and not app.can_watch_attempt(p_attempt_id) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if v_status = 'PRECREATED' then
    raise exception 'this attempt has not been started yet' using errcode = '42501';
  end if;

  return query
  select
    ai.id,
    ai.position,
    ai.section_id,
    ai.question_version_id,
    qv.type,
    qv.stem_rich,
    qv.payload_jsonb,
    ai.option_order,
    ai.max_marks,
    qv.negative_marks
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

revoke all on function public.get_attempt_questions(uuid) from public, anon;
grant execute on function public.get_attempt_questions(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. attempt_media_asset and the media predicates
-- -----------------------------------------------------------------------------
drop function if exists public.attempt_media_asset(uuid, uuid);

drop policy if exists media_assets_delete on public.media_assets;
create policy media_assets_delete on public.media_assets
  for delete to authenticated
  using (org_id = app.current_org_id() and app.is_org_admin(org_id));

drop policy if exists media_assets_select on public.media_assets;
create policy media_assets_select on public.media_assets
  for select to authenticated
  using (org_id = app.current_org_id());

drop index if exists public.question_versions_media_gin_idx;
drop function if exists app.media_asset_in_use(uuid);
drop function if exists app.payload_media_asset_ids(jsonb);

drop trigger if exists media_assets_guard_update on public.media_assets;
drop function if exists app.guard_media_asset_update();

-- -----------------------------------------------------------------------------
-- 5. media_assets constraints — back to the Pass 1 shape
-- -----------------------------------------------------------------------------
alter table public.media_assets
  drop constraint if exists media_assets_alt_text_present;

alter table public.media_assets
  drop constraint if exists media_assets_mime_check;
alter table public.media_assets
  add constraint media_assets_mime_check check (mime ~ '^[a-z]+/[a-z0-9.+-]+$');

alter table public.media_assets
  drop constraint if exists media_assets_bytes_check;
alter table public.media_assets
  add constraint media_assets_bytes_check check (bytes >= 0);

alter table public.media_assets alter column alt_text set default '';

comment on table public.media_assets is null;

-- The bucket is deliberately NOT dropped; see the header.

-- -----------------------------------------------------------------------------
-- 6. question_versions.type — back to the four MVP types
--
--    Fails if a matching or ordering question exists. That is the point — but it
--    should fail SAYING SO. Postgres' own message for a violated CHECK is
--    "violated by some row", which names neither the rows nor the reason, and a
--    person reading it at the end of a rollback has no idea their colleague's
--    question bank is what stopped it.
--
--    The rollback runs in one transaction, so raising here leaves the database
--    exactly as it was: 0010 still applied, nothing half-undone.
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_count integer;
begin
  select count(*) into v_count
  from public.question_versions qv
  where qv.type in ('matching', 'ordering');

  if v_count > 0 then
    raise exception
      'this rollback would orphan % matching/ordering question version(s). '
      'question_versions is immutable, so they cannot be converted; delete the '
      'questions that carry them first (select q.id, q.bank_id from public.questions q '
      'join public.question_versions v on v.question_id = q.id '
      'where v.type in (''matching'', ''ordering'')), then run the rollback again.',
      v_count
      using errcode = '23514';
  end if;
end;
$pre$;

alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric'));

comment on column public.question_versions.type is null;
