-- =============================================================================
-- 0003_import_atomic_reviewer.sql — Pass 1 carry-over fixes
--
-- (A) Atomic question import: one server-side transaction via a batch RPC that
--     takes JSONB. Previously the import service wrote row by row from Node, so
--     an infrastructure failure part-way through could leave a partial bank.
--     Nothing is written now unless everything is.
--
-- (B) The reviewer role becomes useful: org-wide READ-ONLY access to
--     question_banks, questions and question_versions, and get_answer_key()
--     accepts a reviewer org-wide. Examiner and org_admin reach is unchanged.
--     Every answer-key read is now recorded in audit_log.
--
-- Rules honoured (docs/BUILD-SPEC.md §1, §5, §13):
--   * Qualified DML only — every UPDATE/DELETE below carries a predicate, the
--     `replace_leads` lesson that `safeupdate` enforces at runtime.
--   * SECURITY INVOKER for the import RPC, so RLS applies to every statement.
--   * The audit entry is written INSIDE the transaction, so data and audit
--     commit or roll back together.
--
-- Rollback: supabase/migrations/rollback/0003_import_atomic_reviewer.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. (B) Split "may read a bank" from "may change a bank"
--
--    can_read_bank   — owner, org admin, OR a reviewer anywhere in the org
--    can_access_bank — owner or org admin only (unchanged; gates every write)
-- -----------------------------------------------------------------------------

create or replace function app.can_read_bank(p_bank_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.question_banks b
    where b.id = p_bank_id
      and b.org_id = app.current_org_id()
      and (
        b.owner_id = (select auth.uid())
        or app.is_org_admin(b.org_id)
        -- Read-only, org-wide: a reviewer must be able to see what they review.
        or app.has_role(array['reviewer'], 'org', b.org_id)
      )
  );
$fn$;

create or replace function app.can_read_question(p_question_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.questions q
    where q.id = p_question_id
      and app.can_read_bank(q.bank_id)
  );
$fn$;

-- May create or edit question content. 'reviewer' is deliberately NOT here: a
-- reviewer reads, comments and approves, but never authors.
create or replace function app.is_authoring_role()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', null);
$fn$;

-- May read an answer key: the authoring roles plus reviewer.
create or replace function app.is_answer_key_role()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(array['super_admin', 'org_admin', 'examiner', 'reviewer'], 'org', null);
$fn$;

revoke all on function app.can_read_bank(uuid) from public;
revoke all on function app.can_read_question(uuid) from public;
revoke all on function app.is_answer_key_role() from public;
grant execute on function app.can_read_bank(uuid) to authenticated, service_role;
grant execute on function app.can_read_question(uuid) to authenticated, service_role;
grant execute on function app.is_answer_key_role() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. (B) Widen the SELECT policies to the read predicate.
--    The INSERT/UPDATE/DELETE policies keep can_access_bank and are untouched,
--    so a reviewer gains no write path anywhere.
-- -----------------------------------------------------------------------------

-- NOTE: this policy evaluates the row's OWN columns rather than calling
-- app.can_read_bank(id). A STABLE function that re-queries question_banks sees
-- the statement-start snapshot, which does not contain the row an
-- `INSERT ... RETURNING` just produced — so routing this policy through
-- can_read_bank would break bank creation. The predicate below is the same rule,
-- inlined. can_read_bank() remains correct for OTHER tables (questions,
-- question_versions, get_answer_key), where the lookup is not self-referential.
drop policy if exists question_banks_select on public.question_banks;
create policy question_banks_select on public.question_banks
  for select to authenticated
  using (
    org_id = app.current_org_id()
    and (
      owner_id = (select auth.uid())
      or app.is_org_admin(org_id)
      or app.has_role(array['reviewer'], 'org', org_id)
    )
  );

drop policy if exists questions_select on public.questions;
create policy questions_select on public.questions
  for select to authenticated
  using (app.can_read_bank(bank_id));

drop policy if exists question_versions_select on public.question_versions;
create policy question_versions_select on public.question_versions
  for select to authenticated
  using (app.can_read_question(question_id));

-- -----------------------------------------------------------------------------
-- 3. (B) get_answer_key: accept a reviewer, and audit every read.
--
--    Now VOLATILE because it appends to audit_log. Answer keys are the most
--    sensitive thing in the system; who looked at which key is worth keeping.
-- -----------------------------------------------------------------------------
create or replace function public.get_answer_key(p_question_version_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_key     jsonb;
  v_bank_id uuid;
  v_actor   uuid := (select auth.uid());
begin
  if v_actor is null then
    raise exception 'get_answer_key requires an authenticated session'
      using errcode = '42501';
  end if;

  select qv.answer_key_jsonb, q.bank_id
    into v_key, v_bank_id
  from public.question_versions qv
  join public.questions q on q.id = qv.question_id
  where qv.id = p_question_version_id;

  if v_bank_id is null then
    raise exception 'question version not found' using errcode = 'P0002';
  end if;

  -- Role first, so a caller without the role learns nothing about the bank.
  if not app.is_answer_key_role() then
    raise exception 'answer keys are restricted to authoring and review roles'
      using errcode = '42501';
  end if;

  -- Read reach, not write reach: a reviewer passes this org-wide.
  if not app.can_read_bank(v_bank_id) then
    raise exception 'no access to this question bank' using errcode = '42501';
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor,
    app.current_org_id(),
    'question.answer_key_read',
    'question_version',
    p_question_version_id,
    jsonb_build_object('bank_id', v_bank_id)
  );

  return v_key;
end;
$fn$;

revoke all on function public.get_answer_key(uuid) from public;
grant execute on function public.get_answer_key(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. (A) import_questions_batch — the whole import in ONE transaction.
--
--    SECURITY INVOKER: every INSERT and UPDATE below is subject to RLS and to
--    the 0002 policies, exactly as the row-by-row version was. A plpgsql
--    function body runs inside a single transaction, so any exception — a
--    constraint violation on the last row included — rolls back every row that
--    preceded it.
--
--    p_rows is an array of:
--      {
--        external_ref, tags[], difficulty,
--        type, stem_rich, payload, answer_key,
--        default_marks, negative_marks
--      }
--    Shape and semantics are already validated by the dry run (Zod + lib/engine);
--    the checks here are the second layer, not the first.
-- -----------------------------------------------------------------------------
create or replace function public.import_questions_batch(
  p_bank_id   uuid,
  p_rows      jsonb,
  p_file_name text default null,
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

revoke all on function public.import_questions_batch(uuid, jsonb, text, text) from public;
grant execute on function public.import_questions_batch(uuid, jsonb, text, text)
  to authenticated, service_role;
