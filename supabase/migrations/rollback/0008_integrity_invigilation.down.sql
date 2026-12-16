-- =============================================================================
-- 0008_integrity_invigilation.down.sql — rollback for 0008
--
-- Order: restore the functions 0008 REPLACED to their previous bodies first (so
-- nothing depends on a column that is about to disappear), then drop the new
-- functions, then the tables, then the attempt columns.
--
-- Two deliberate asymmetries, both the same principle as 0007's:
--
--   1. The GRANT HARDENING in §15 is not undone. Most of it dies with the
--      functions; what survives is `anon` losing `save_response`,
--      `finalize_attempt` and `due_attempts`, which is a hole, not a feature.
--      A rollback undoes a change; it is not a reason to reinstate a defect.
--
--   2. The audit_log, invigilator_actions and integrity_events rows written
--      while 0008 was applied are NOT deleted by hand — the two new tables go
--      with their schema, and audit_log is append-only and stays whole. A
--      rollback of a feature is not a reason to rewrite the record of what
--      happened while it was live.
--
-- One consequence worth stating plainly: any attempt finalised with
-- `submit_reason = 'integrity_suspended'` would violate the narrowed CHECK
-- constraint, so those rows are rewritten to 'invigilator' — the nearest true
-- statement the Pass 3 vocabulary can make ("a person or process other than the
-- candidate ended this sitting"). The integrity detail that explains it lives in
-- audit_log, which survives.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Restore public.save_response to its seven-argument Pass 3 form.
-- -----------------------------------------------------------------------------
drop function if exists public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text);

create or replace function public.save_response(
  p_attempt_item_id  uuid,
  p_value            jsonb,
  p_seq              integer,
  p_idempotency_key  text,
  p_client_ts        timestamptz default null,
  p_flagged          boolean default null,
  p_visited          boolean default true
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_existing   public.responses%rowtype;
  v_accepted   boolean := false;
begin
  select ai.attempt_id into v_attempt_id
  from public.attempt_items ai
  where ai.id = p_attempt_item_id;

  if v_attempt_id is null then
    raise exception 'question not found in this attempt' using errcode = 'P0002';
  end if;

  if exists (
    select 1 from public.response_events e where e.idempotency_key = p_idempotency_key
  ) then
    select * into v_existing from public.responses r where r.attempt_item_id = p_attempt_item_id;
    return jsonb_build_object(
      'accepted', false,
      'duplicate', true,
      'seq', coalesce(v_existing.seq, 0),
      'serverNow', now()
    );
  end if;

  select * into v_existing from public.responses r where r.attempt_item_id = p_attempt_item_id;

  if v_existing.attempt_item_id is null then
    insert into public.responses (attempt_item_id, attempt_id, value_jsonb, seq, flagged, visited)
    values (
      p_attempt_item_id, v_attempt_id, p_value, p_seq,
      coalesce(p_flagged, false), coalesce(p_visited, true)
    );
    v_accepted := true;
  elsif p_seq > v_existing.seq then
    update public.responses
       set value_jsonb = p_value,
           seq         = p_seq,
           flagged     = coalesce(p_flagged, flagged),
           visited     = coalesce(p_visited, visited)
     where attempt_item_id = p_attempt_item_id;
    v_accepted := true;
  end if;

  if not v_accepted then
    return jsonb_build_object(
      'accepted', false,
      'stale', true,
      'seq', v_existing.seq,
      'serverNow', now()
    );
  end if;

  insert into public.response_events (
    attempt_item_id, attempt_id, seq, value_jsonb, idempotency_key, client_ts
  )
  values (p_attempt_item_id, v_attempt_id, p_seq, p_value, p_idempotency_key, p_client_ts);

  return jsonb_build_object('accepted', true, 'seq', p_seq, 'serverNow', now());
end;
$fn$;

-- Recreated, so it carries fresh default grants: BOTH the SQL-standard PUBLIC
-- grant and Supabase's named anon grant have to go, or `anon` reaches it through
-- PUBLIC. (The same pair the forward migration's §15 explains.)
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean)
  from public, anon;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 2. Restore app.attempt_is_live (drops the paused clause, which is about to
--    lose the column it reads).
-- -----------------------------------------------------------------------------
create or replace function app.attempt_is_live(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.attempts a
    where a.id = p_attempt_id and a.status = 'IN_PROGRESS'
  );
$fn$;

-- -----------------------------------------------------------------------------
-- 3. Restore public.due_attempts (drops the paused clause).
-- -----------------------------------------------------------------------------
create or replace function public.due_attempts(p_limit integer default 500)
returns table (attempt_id uuid, deadline_at timestamptz, grace_sec integer)
language sql
stable
security definer
set search_path = ''
as $fn$
  select a.id, a.deadline_at, a.grace_sec
  from public.attempts a
  where a.status = 'IN_PROGRESS'
    and a.deadline_at is not null
    and now() >= a.deadline_at + make_interval(secs => a.grace_sec)
  order by a.deadline_at
  limit least(greatest(p_limit, 1), 2000);
$fn$;

-- -----------------------------------------------------------------------------
-- 4. Restore public.finalize_attempt.
--
--    This is the one place the rollback is NOT a faithful undo, and it is
--    deliberate. The Pass 3 body authorised the no-session branch with
--    `current_user not in ('service_role', 'postgres', 'supabase_admin')`, which
--    inside a SECURITY DEFINER function reads the function's OWNER and therefore
--    passes for everyone. Restoring it would mean reintroducing a guard that
--    enforces nothing, as a side effect of rolling back an unrelated feature.
--    app.is_system_caller() stays; it belongs to 0007 and survives this rollback
--    anyway.
--
--    Everything else goes back: the Pass 3 reason vocabulary, and no deferral.
-- -----------------------------------------------------------------------------
create or replace function public.finalize_attempt(
  p_attempt_id uuid,
  p_reason     text default 'user'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_attempt  public.attempts%rowtype;
  v_status   text;
  v_now      timestamptz := now();
  v_answered integer;
begin
  if p_reason not in ('user', 'timeout', 'invigilator', 'window_closed') then
    raise exception 'unknown submit reason "%"', p_reason using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;

  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_actor is not null then
    if v_attempt.user_id <> v_actor then
      raise exception 'this attempt belongs to another candidate' using errcode = '42501';
    end if;
    if p_reason <> 'user' then
      raise exception 'only the system may submit for reason "%"', p_reason
        using errcode = '42501';
    end if;
  elsif not app.is_system_caller() then
    raise exception 'finalize_attempt requires a session or the service role'
      using errcode = '42501';
  end if;

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED') then
    select count(*) into v_answered
    from public.responses r
    where r.attempt_id = p_attempt_id and r.value_jsonb is not null;

    return jsonb_build_object(
      'attemptId', p_attempt_id,
      'status', v_attempt.status,
      'submittedAt', v_attempt.submitted_at,
      'submitReason', v_attempt.submit_reason,
      'answered', v_answered,
      'serverNow', v_now,
      'alreadyFinal', true
    );
  end if;

  if v_attempt.status = 'VOIDED' then
    raise exception 'this attempt has been voided' using errcode = '42501';
  end if;

  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception 'this attempt has not been started' using errcode = '42501';
  end if;

  v_status := case when p_reason = 'user' then 'SUBMITTED' else 'AUTO_SUBMITTED' end;

  update public.attempts
     set status        = v_status,
         submitted_at  = v_now,
         submit_reason = p_reason
   where id = p_attempt_id
     and status = 'IN_PROGRESS';

  if not found then
    select a.status, a.submitted_at into v_status, v_now
    from public.attempts a where a.id = p_attempt_id;

    return jsonb_build_object(
      'attemptId', p_attempt_id,
      'status', v_status,
      'submittedAt', v_now,
      'alreadyFinal', true
    );
  end if;

  select count(*) into v_answered
  from public.responses r
  where r.attempt_id = p_attempt_id and r.value_jsonb is not null;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_attempt.org_id,
    case when p_reason = 'user' then 'attempt.submit' else 'attempt.auto_submit' end,
    'attempt', p_attempt_id,
    jsonb_build_object('status', v_status, 'reason', p_reason, 'answered', v_answered)
  );

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'status', v_status,
    'submittedAt', v_now,
    'submitReason', p_reason,
    'answered', v_answered,
    'serverNow', v_now,
    'alreadyFinal', false
  );
end;
$fn$;

revoke all on function public.finalize_attempt(uuid, text) from public, anon;

-- -----------------------------------------------------------------------------
-- 5. Drop the functions 0008 introduced.
-- -----------------------------------------------------------------------------
drop function if exists public.schedule_live_view(uuid);
drop function if exists public.record_login_lock(text, text, integer);
drop function if exists public.login_throttle_reset(text, text);
drop function if exists public.login_throttle_fail(text, text, integer, boolean);
drop function if exists public.login_throttle_state(text, text);
drop function if exists public.unlock_login(uuid, text, text);
drop function if exists public.reopen_attempt(uuid, integer, text);
drop function if exists public.extend_attempt(uuid, integer, text);
drop function if exists public.resume_attempt(uuid, text);
drop function if exists public.pause_attempt(uuid, text);
drop function if exists public.attempt_heartbeat(uuid, text);
drop function if exists public.claim_exam_session(uuid, text);
drop function if exists public.suspend_attempt(uuid, jsonb);
drop function if exists public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text);
drop function if exists public.get_attempt_integrity(uuid, text);
drop function if exists app.can_unlock_account(uuid);
drop function if exists app.can_invigilate_schedule(uuid);
drop function if exists app.can_invigilate_attempt(uuid);

-- -----------------------------------------------------------------------------
-- 6. Drop the tables (their policies, indexes and triggers go with them).
-- -----------------------------------------------------------------------------
drop table if exists public.login_attempts;
drop table if exists public.invigilator_actions;
drop table if exists public.integrity_events;

-- -----------------------------------------------------------------------------
-- 7. Narrow submit_reason again, rewriting the rows that would violate it.
-- -----------------------------------------------------------------------------
alter table public.attempts drop constraint if exists attempts_submit_reason_check;

update public.attempts
   set submit_reason = 'invigilator'
 where submit_reason = 'integrity_suspended';

alter table public.attempts
  add constraint attempts_submit_reason_check
  check (submit_reason in ('user', 'timeout', 'invigilator', 'window_closed'));

-- -----------------------------------------------------------------------------
-- 8. Drop the attempt columns.
-- -----------------------------------------------------------------------------
alter table public.attempts drop constraint if exists attempts_pause_shape;

drop index if exists public.attempts_last_seen_idx;

alter table public.attempts
  drop column if exists reopened_count,
  drop column if exists last_seen_at,
  drop column if exists session_claimed_at,
  drop column if exists active_session_id,
  drop column if exists paused_total_sec,
  drop column if exists paused_at;
