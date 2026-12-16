-- =============================================================================
-- 0003_import_atomic_reviewer.down.sql — rollback for 0003
--
-- Restores the 0002 behaviour exactly: SELECT policies back on can_access_bank /
-- can_access_question, get_answer_key back to STABLE with no audit write and no
-- reviewer, is_authoring_role back to including 'reviewer', and the batch import
-- RPC removed.
--
-- Order: policies are recreated BEFORE the predicates they stop using are
-- dropped, otherwise Postgres refuses the drop (the 0001 lesson).
--
-- No DML in this file; 0003 added no rows.
-- =============================================================================

-- 1. Put the SELECT policies back on the 0002 predicates.
drop policy if exists question_banks_select on public.question_banks;
create policy question_banks_select on public.question_banks
  for select to authenticated
  using (
    org_id = app.current_org_id()
    and (owner_id = (select auth.uid()) or app.is_org_admin(org_id))
  );

drop policy if exists questions_select on public.questions;
create policy questions_select on public.questions
  for select to authenticated
  using (app.can_access_bank(bank_id));

drop policy if exists question_versions_select on public.question_versions;
create policy question_versions_select on public.question_versions
  for select to authenticated
  using (app.can_access_question(question_id));

-- 2. Restore the 0002 definition of is_authoring_role (reviewer included).
create or replace function app.is_authoring_role()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(array['super_admin', 'org_admin', 'examiner', 'reviewer'], 'org', null);
$fn$;

-- 3. Restore the 0002 get_answer_key: STABLE, no audit write, no reviewer.
create or replace function public.get_answer_key(p_question_version_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_key     jsonb;
  v_bank_id uuid;
begin
  if (select auth.uid()) is null then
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

  if not app.is_authoring_role() then
    raise exception 'answer keys are restricted to authoring roles'
      using errcode = '42501';
  end if;

  if not app.can_access_bank(v_bank_id) then
    raise exception 'no access to this question bank' using errcode = '42501';
  end if;

  return v_key;
end;
$fn$;

revoke all on function public.get_answer_key(uuid) from public;
grant execute on function public.get_answer_key(uuid) to authenticated, service_role;

-- 4. Drop what 0003 introduced, now that nothing references it.
drop function if exists public.import_questions_batch(uuid, jsonb, text, text);
drop function if exists app.is_answer_key_role();
drop function if exists app.can_read_question(uuid);
drop function if exists app.can_read_bank(uuid);
