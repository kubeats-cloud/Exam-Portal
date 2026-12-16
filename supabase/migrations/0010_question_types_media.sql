-- =============================================================================
-- 0010_question_types_media.sql — Pass 7
--   (matching / ordering question types + image authoring)
--
-- Three things happen here, in this order:
--
--   1. **Two new question types become storable.** `question_versions.type` is a
--      CHECK constraint listing the four MVP types; `matching` and `ordering`
--      join it. Nothing else about the table changes — the handlers in
--      `lib/engine/question-types` are where the two types are *defined*, and
--      Postgres' only job is to refuse a type no handler exists for.
--
--   2. **The media write path opens.** Pass 1 created `media_assets` and left it
--      unused. It is now: alt text becomes REQUIRED by constraint, the accepted
--      formats become a constraint, reach narrows from "anyone in the org" to
--      the authoring roles plus a read-only reviewer, and a private Storage
--      bucket appears with NO policy for `authenticated` at all.
--
--   3. **Two delivery functions learn to shuffle a second list.** matching
--      presents two columns and ordering one, and those orders are derived in
--      `lib/engine` from the attempt's seed — so `get_attempt_questions()` and
--      `get_attempt_review()` must hand the engine that seed and the exam's
--      shuffle setting. Both gain two columns, which means DROP + CREATE: a
--      `RETURNS TABLE` signature cannot be changed by `create or replace`.
--
-- ## Why the bucket has no RLS policy
--
-- Every byte in `question-media` is an unreleased exam figure. There is exactly
-- one way in (a server-side upload, after this file's own predicates have
-- authorised it) and exactly one way out (a short-lived signed URL minted by the
-- server, likewise authorised). `storage.objects` therefore carries no policy
-- for `anon` or `authenticated`: with RLS on and nothing permitting a row, a
-- session cannot list, read or write the bucket even if it knows every key.
--
-- That is the Pass 6 lesson — "protect bytes with a TABLE, not a column" —
-- applied to a bucket. `import_draft_files` has no grant; this has no policy.
--
-- ## Why a candidate's image check reads the payload instead of a link table
--
-- The obvious design is a `question_version_media` join table recording which
-- assets a version uses, which `attempt_media_asset()` then authorises against.
-- It is rejected here: `question_versions` is IMMUTABLE, so the payload is
-- already a permanent, single source of truth for which pictures a question
-- carries, and a denormalised copy could only ever drift from it — every write
-- path would have to remember to populate it, and a path that forgot would
-- either break an image or, worse, leave one reachable after it was detached.
-- `app.payload_media_asset_ids()` derives the same answer from the payload, is
-- IMMUTABLE, and is backed by a GIN index so the derivation is not a scan.
--
-- PASS 3/4/5/6 SECURITY PATTERNS CARRIED FORWARD:
--   * no `current_user` anywhere — system guards use `app.is_system_caller()`;
--   * every new function in `public` has BOTH the SQL-standard PUBLIC grant and
--     Supabase's named anon/authenticated grants revoked, then is granted only
--     to the roles that need it (§8);
--   * no new anonymous-callable surface;
--   * no unqualified DML;
--   * `media_assets` keeps `app.set_updated_at()`-free immutable columns and the
--     audit trail is written by the service layer through record_audit_event().
--
-- Rollback: supabase/migrations/rollback/0010_question_types_media.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The two new question types
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering'));

comment on column public.question_versions.type is
  'Dispatches to a handler in lib/engine/question-types. A type with no handler must not be '
  'storable, which is what this column''s CHECK is for — the handler is the definition.';

-- -----------------------------------------------------------------------------
-- 2. media_assets — alt text required, formats fixed, reach narrowed
-- -----------------------------------------------------------------------------

/**
 * Pre-flight: is there anything already here that the new rules refuse?
 *
 * Pass 1 shipped `media_assets` with `alt_text not null default ''` and a
 * nullable `bytes`, and an INSERT policy — so a deployment where someone wrote a
 * row by hand can hold an undescribed asset. `alter table … add constraint`
 * would then fail with "check constraint is violated by some row", which names
 * neither the row nor the reason.
 *
 * It still FAILS, deliberately — inventing a description to make a migration
 * succeed is exactly the "flag, never guess" rule in reverse, and a made-up alt
 * text is worse than none because nobody will ever revisit it. But it fails
 * saying what to fix.
 */
do $pre$
declare
  v_bad integer;
begin
  select count(*) into v_bad
  from public.media_assets m
  where coalesce(btrim(m.alt_text), '') = ''
     or m.bytes is null
     or m.mime not in ('image/png', 'image/jpeg', 'image/webp', 'image/gif');

  if v_bad > 0 then
    raise exception
      '% existing media_assets row(s) have no description, no size, or a format this '
      'migration does not accept. Describe or delete them first: '
      'select id, mime, bytes, alt_text from public.media_assets '
      'where coalesce(btrim(alt_text), '''') = '''' or bytes is null;', v_bad
      using errcode = '23514';
  end if;
end;
$pre$;

-- Alt text was `not null default ''`, which makes "no description" the easy
-- path. It is now the impossible one. The default is dropped as well: an insert
-- must say what the picture shows.
alter table public.media_assets alter column alt_text drop default;

alter table public.media_assets
  drop constraint if exists media_assets_alt_text_present;
alter table public.media_assets
  add constraint media_assets_alt_text_present
  check (length(btrim(alt_text)) between 1 and 500);

-- The mime CHECK from 0002 accepted any `type/subtype`. Narrow it to the four
-- raster formats the contracts accept. SVG is excluded on purpose: it can carry
-- script, and nothing on a question paper needs a vector.
alter table public.media_assets
  drop constraint if exists media_assets_mime_check;
alter table public.media_assets
  add constraint media_assets_mime_check
  check (mime in ('image/png', 'image/jpeg', 'image/webp', 'image/gif'));

-- Bytes are now mandatory and bounded: an asset row with no size is a row whose
-- object may never have been uploaded.
alter table public.media_assets
  drop constraint if exists media_assets_bytes_check;
alter table public.media_assets
  add constraint media_assets_bytes_check
  check (bytes is not null and bytes > 0 and bytes <= 5242880);

comment on table public.media_assets is
  'Images attached to questions (BUILD-SPEC §4). Content-addressed per org by sha256, so the '
  'same picture is stored once; alt_text is required by constraint. The bytes live in the '
  'private question-media Storage bucket, which no session can reach.';

/**
 * Keeps an asset's identity immutable.
 *
 * `alt_text` is the one field a mistake is worth correcting in place — a typo in
 * a description should not require re-uploading the image — but the bytes an id
 * points at must never change underneath a published question. Re-pointing an
 * asset at different content would silently alter every frozen paper using it.
 */
create or replace function app.guard_media_asset_update()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if new.id <> old.id
     or new.org_id <> old.org_id
     or new.storage_key <> old.storage_key
     or new.sha256 <> old.sha256
     or new.mime <> old.mime
     or new.bytes is distinct from old.bytes
     or new.created_at <> old.created_at then
    raise exception
      'a media asset''s content cannot be changed; upload a new image instead'
      using errcode = '42501';
  end if;
  return new;
end;
$fn$;

create trigger media_assets_guard_update
  before update on public.media_assets
  for each row execute function app.guard_media_asset_update();

/**
 * Every media asset id a question payload references, as text.
 *
 * IMMUTABLE and cast-free on purpose. It is used in an index expression, so it
 * must never raise: a payload containing a malformed `assetId` has to yield a
 * harmless string rather than abort the INSERT that carries it. Callers compare
 * `p_asset_id::text`, which is always a well-formed uuid because it came from a
 * uuid parameter.
 *
 * Mirrors `QuestionMedia` in lib/contracts: `media.stem` plus `media.parts`
 * keyed by option / prompt / target / item id.
 */
create or replace function app.payload_media_asset_ids(p_payload jsonb)
returns text[]
language sql
immutable
parallel safe
set search_path = ''
as $fn$
  select coalesce(
    array(
      select distinct id
      from (
        select p_payload -> 'media' -> 'stem' ->> 'assetId' as id
        union all
        select value ->> 'assetId'
        from jsonb_each(
          case
            when jsonb_typeof(p_payload -> 'media' -> 'parts') = 'object'
              then p_payload -> 'media' -> 'parts'
            else '{}'::jsonb
          end
        )
      ) as refs
      where id is not null
    ),
    '{}'::text[]
  );
$fn$;

-- Makes "which versions use this asset?" an index lookup rather than a scan over
-- every payload in the bank — asked on every candidate image request.
create index question_versions_media_gin_idx
  on public.question_versions using gin (app.payload_media_asset_ids(payload_jsonb));

/** True when some question version still shows this picture. */
create or replace function app.media_asset_in_use(p_asset_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.question_versions qv
    -- Containment, not `= any(...)`: only the array operator can use the GIN
    -- index below, and a scan over every payload in the org is not what a
    -- candidate's image request should cost.
    where app.payload_media_asset_ids(qv.payload_jsonb) @> array[p_asset_id::text]
  );
$fn$;

-- Reach. 0002 let ANY member of the org select every media asset, which was
-- harmless while nothing could be uploaded and is not now: a candidate must
-- never be able to enumerate the org's figures, only to fetch the ones on their
-- own paper (§5 below). Authoring roles manage; a reviewer reads.
drop policy if exists media_assets_select on public.media_assets;
create policy media_assets_select on public.media_assets
  for select to authenticated
  using (
    org_id = app.current_org_id()
    and (
      app.is_authoring_role()
      or app.has_role(array['reviewer'], 'org', org_id)
    )
  );

-- A picture a question still shows cannot be deleted out from under it.
drop policy if exists media_assets_delete on public.media_assets;
create policy media_assets_delete on public.media_assets
  for delete to authenticated
  using (
    org_id = app.current_org_id()
    and app.is_org_admin(org_id)
    and not app.media_asset_in_use(id)
  );

-- -----------------------------------------------------------------------------
-- 3. The Storage bucket
--
--    Private, size- and type-capped at the bucket as well as in the contracts.
--    Idempotent so a re-run (or a project where it was created by hand) is a
--    no-op rather than an error.
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'question-media',
  'question-media',
  false,
  5242880,
  array['image/png', 'image/jpeg', 'image/webp', 'image/gif']
)
on conflict (id) do update
  set public             = false,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- NO policy is created on storage.objects for this bucket, and that is the
-- security design rather than an omission. See the header.

-- -----------------------------------------------------------------------------
-- 4. attempt_media_asset — the candidate's one way to an image
--
--    Answers exactly one question: "is this asset on this attempt's paper, and
--    is this attempt yours?" It returns the storage key, the mime and the alt
--    text, and NOTHING about the bank, the question or the exam. A candidate
--    holding an asset id learns no more than that the picture exists.
-- -----------------------------------------------------------------------------
create or replace function public.attempt_media_asset(
  p_attempt_id uuid,
  p_asset_id   uuid
)
returns table (
  storage_key text,
  mime        text,
  alt_text    text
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
    raise exception 'attempt_media_asset requires an authenticated session'
      using errcode = '42501';
  end if;

  select a.user_id, a.status into v_owner, v_status
  from public.attempts a
  where a.id = p_attempt_id;

  if v_owner is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  -- Staff may watch a sitting; a candidate may only read their own.
  if v_owner <> v_actor and not app.can_watch_attempt(p_attempt_id) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  -- Same gate as the questions themselves: no figure before the clock starts.
  if v_status = 'PRECREATED' then
    raise exception 'this attempt has not been started yet' using errcode = '42501';
  end if;

  return query
  select m.storage_key, m.mime, m.alt_text
  from public.media_assets m
  where m.id = p_asset_id
    and exists (
      select 1
      from public.attempt_items ai
      join public.question_versions qv on qv.id = ai.question_version_id
      where ai.attempt_id = p_attempt_id
        and app.payload_media_asset_ids(qv.payload_jsonb) @> array[p_asset_id::text]
    );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 5. get_attempt_questions / get_attempt_review — hand the engine the seed
--
--    A `RETURNS TABLE` column list cannot be altered by `create or replace`, so
--    both are dropped and recreated. The bodies are otherwise the 0005/0007
--    bodies unchanged, including every authorisation check, which is why those
--    checks are repeated here verbatim rather than refactored: this migration is
--    not the place to change who may read a paper.
-- -----------------------------------------------------------------------------
drop function if exists public.get_attempt_questions(uuid);

create or replace function public.get_attempt_questions(p_attempt_id uuid)
returns table (
  attempt_item_id     uuid,
  -- Named item_position, not position: `position` is a reserved word in a
  -- RETURNS TABLE column list.
  item_position       integer,
  section_id          uuid,
  question_version_id uuid,
  type                text,
  stem_rich           text,
  payload_jsonb       jsonb,
  option_order        integer[],
  max_marks           numeric,
  negative_marks      numeric,
  -- Pass 7. Text, not bigint: the seed is a 63-bit value and JSON cannot carry
  -- one without losing precision. lib/engine folds it to a uint32 anyway.
  attempt_seed        text,
  shuffle_presentation boolean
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

  -- Staff may watch an attempt; a candidate may only read their own.
  if v_owner <> v_actor and not app.can_watch_attempt(p_attempt_id) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  -- No peeking before the clock starts.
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
    qv.negative_marks,
    a.seed::text,
    coalesce((ev.settings_jsonb -> 'shuffle' ->> 'options')::boolean, false)
  from public.attempt_items ai
  join public.attempts a on a.id = ai.attempt_id
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.exam_versions ev on ev.id = a.exam_version_id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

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
  rubric_jsonb        jsonb,
  -- Pass 7: so the review renders the paper the candidate actually sat, with
  -- their own matching columns and their own presented sequence.
  attempt_seed        text,
  shuffle_presentation boolean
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
  v_shuffle  boolean;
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

  select coalesce((ev.settings_jsonb -> 'shuffle' ->> 'options')::boolean, false)
  into v_shuffle
  from public.exam_versions ev
  where ev.id = v_attempt.exam_version_id;

  -- Staff with delivery reach see the review regardless of the candidate toggle;
  -- that toggle is about what the CANDIDATE may see, not about hiding a paper
  -- from the people running the exam.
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
    g.rubric_jsonb,
    v_attempt.seed::text,
    coalesce(v_shuffle, false)
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.sections sec on sec.id = ai.section_id
  left join public.responses r on r.attempt_item_id = ai.id
  left join public.grades g on g.attempt_item_id = ai.id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 6. import_questions_batch — one more source, one more honest audit action
--
--    Pass 7 adds a third way a question is created: an examiner typing one into
--    the authoring form. It goes through THIS function, like the XLSX sheet and
--    the PDF draft before it, because a second writer is how two paths acquire
--    two different sets of rules (the Pass 6 lesson).
--
--    What it needs is for the audit row to say what happened. `p_source` is
--    that, and nothing else changes: the parameter is defaulted, so
--    `commit_import_draft()`'s existing four-argument call keeps working
--    untouched. Adding a defaulted parameter creates a NEW overload rather than
--    replacing the function, so the old signature is dropped first.
-- -----------------------------------------------------------------------------
drop function if exists public.import_questions_batch(uuid, jsonb, text, text);

create or replace function public.import_questions_batch(
  p_bank_id     uuid,
  p_rows        jsonb,
  p_file_name   text default null,
  p_fingerprint text default null,
  p_source      text default 'import'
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
  v_action      text;
begin
  if v_actor is null then
    raise exception 'import_questions_batch requires an authenticated session'
      using errcode = '42501';
  end if;

  if p_source not in ('import', 'author') then
    raise exception 'unknown question source "%"', p_source using errcode = '22023';
  end if;

  v_action := case when p_source = 'author' then 'question.author' else 'import.commit' end;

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

  -- RLS hides a bank the caller cannot reach, so this doubles as an access check.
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

    /**
     * Pass 7: every image a question references must be an asset of an org this
     * caller can reach.
     *
     * RLS on `media_assets` is what decides reach, and this function is SECURITY
     * INVOKER, so the `exists` below is evaluated under the caller's own
     * policies — an asset id from another org simply is not visible and the row
     * is refused. Without this check a payload could name any uuid, and the
     * candidate-side fetch would then fail at exam time rather than here.
     */
    if array_length(app.payload_media_asset_ids(coalesce(v_row -> 'payload', '{}'::jsonb)), 1) > 0 then
      if exists (
        select 1
        from unnest(app.payload_media_asset_ids(coalesce(v_row -> 'payload', '{}'::jsonb))) as ref(id)
        where not exists (
          select 1 from public.media_assets m where m.id::text = ref.id
        )
      ) then
        raise exception
          'row %: the question references an image that does not exist in this organisation',
          v_index using errcode = '22023';
      end if;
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

    -- Qualified UPDATE: filtered on the primary key, never an unfiltered write.
    update public.questions
       set current_version_id = v_version_id,
           status = 'published'
     where id = v_question_id;
  end loop;

  -- Audited inside the transaction: the trail cannot survive a rolled-back import,
  -- and an import cannot land without a trail.
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor,
    app.current_org_id(),
    v_action,
    'import',
    p_bank_id,
    jsonb_build_object(
      'fileName', p_file_name,
      'fingerprint', p_fingerprint,
      'source', p_source,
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

-- -----------------------------------------------------------------------------
-- 7. The audit action vocabulary
-- -----------------------------------------------------------------------------
comment on function public.import_questions_batch(uuid, jsonb, text, text, text) is
  'The one writer of questions. Called by the XLSX commit, by commit_import_draft() and by '
  'the authoring form; p_source only decides which audit action the row carries.';

-- =============================================================================
-- 8. GRANTS
--
-- Two revokes per function, both load-bearing (the Pass 5 lesson):
--   * `from public`              — SQL's implicit EXECUTE grant to PUBLIC;
--   * `from anon, authenticated` — Supabase's named default-privilege grants.
-- Either alone leaves `anon` a path in, through PUBLIC or by name.
--
-- NO NEW ANONYMOUS-CALLABLE SURFACE.
-- =============================================================================

-- app.* predicates are infrastructure for policies, not an API.
revoke all on function app.payload_media_asset_ids(jsonb) from public, anon;
revoke all on function app.media_asset_in_use(uuid)       from public, anon;
revoke all on function app.guard_media_asset_update()     from public, anon, authenticated;
grant execute on function app.payload_media_asset_ids(jsonb) to authenticated, service_role;
grant execute on function app.media_asset_in_use(uuid)       to authenticated, service_role;

-- Session required, all three.
revoke all on function public.attempt_media_asset(uuid, uuid)                from public, anon;
revoke all on function public.get_attempt_questions(uuid)                    from public, anon;
revoke all on function public.get_attempt_review(uuid)                       from public, anon;
revoke all on function public.import_questions_batch(uuid, jsonb, text, text, text)
  from public, anon;

grant execute on function public.attempt_media_asset(uuid, uuid) to authenticated, service_role;
grant execute on function public.get_attempt_questions(uuid)     to authenticated, service_role;
grant execute on function public.get_attempt_review(uuid)        to authenticated, service_role;
grant execute on function public.import_questions_batch(uuid, jsonb, text, text, text)
  to authenticated, service_role;
