-- =============================================================================
-- 0013_navigation_timing.down.sql — reverses Pass 10
--
-- Removes `attempt_sections`, the section functions, the closed-section write
-- trigger and the per-section expiry path, and restores the bodies of the five
-- functions 0013 re-emitted:
--
--   save_response    the 0011 body (no section gate, no linear gate)
--   start_attempt    the 0012 body (no section bootstrap)
--   resume_attempt   the 0008 body (exam clock only)
--   extend_attempt   the 0008 body (exam clock only)
--   reopen_attempt   the 0011 body (no section unlock)
--
-- ## What rolling back MEANS for an exam in progress
--
-- Navigation and timing go back to being settings nobody enforces: a sectional
-- paper becomes a free one, and a per-section clock stops existing. That is the
-- correct reversal — it is the state Passes 2 to 9 shipped — but it is worth
-- saying plainly, because a candidate mid-paper would find a locked section open
-- again. The pre-flight below therefore REFUSES while any attempt is in progress
-- on a sectional or section-timed exam, rather than silently changing the rules
-- under a sitting. Wait for the window, or finalise those attempts first.
--
-- The section HISTORY goes with the table, which is why the refusal matters: for
-- a finished sitting the record of which sections locked when is in `audit_log`
-- (`attempt.section.enter`, `attempt.section.lock`), which is append-only and
-- survives this file.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight — never change the rules under a live sitting
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_live integer;
begin
  select count(*) into v_live
  from public.attempts a
  where a.status = 'IN_PROGRESS'
    and app.needs_section_state(app.attempt_mode(a.id));

  if v_live > 0 then
    raise exception
      '% attempt(s) are in progress on a sectional or section-timed exam. Rolling back now '
      'would reopen their locked sections and remove their section clocks mid-paper. Wait for '
      'the window to close, or finalise those attempts first.', v_live
      using errcode = '55006';
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. The write trigger and the expiry path
-- -----------------------------------------------------------------------------
drop trigger if exists responses_reject_closed_section       on public.responses;
drop trigger if exists response_events_reject_closed_section on public.response_events;
drop function if exists app.reject_write_to_closed_section();

drop function if exists public.lock_due_sections(uuid, integer);
drop function if exists public.due_sections(uuid, integer);
drop function if exists public.finish_attempt_section(uuid, uuid, text);
drop function if exists public.enter_attempt_section(uuid, uuid, text);
drop function if exists public.get_attempt_sections(uuid);

-- -----------------------------------------------------------------------------
-- 3. The five re-emitted functions, restored
--
--    Each body is the one the named migration applied, verbatim. A rollback that
--    left the Pass 10 bodies in place would leave `save_response()` calling
--    `app.attempt_mode()` after this file has dropped it.
-- -----------------------------------------------------------------------------

-- 0011 §: save_response, without the Pass 10 section and linear gates.
create or replace function public.save_response(
  p_attempt_item_id  uuid,
  p_value            jsonb,
  p_seq              integer,
  p_idempotency_key  text,
  p_client_ts        timestamptz default null,
  p_flagged          boolean default null,
  p_visited          boolean default true,
  p_session_id       text default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_attempt    public.attempts%rowtype;
  v_existing   public.responses%rowtype;
  v_accepted   boolean := false;
begin
  select ai.attempt_id into v_attempt_id
  from public.attempt_items ai
  where ai.id = p_attempt_item_id;

  if v_attempt_id is null then
    raise exception 'question not found in this attempt' using errcode = 'P0002';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_attempt_id;

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)',
      v_attempt.status using errcode = '42501';
  end if;

  if v_attempt.status = 'NEEDS_MANUAL' then
    raise exception
      'this attempt has been submitted and is being marked; no further changes can be saved'
      using errcode = '42501';
  end if;

  if v_attempt.active_session_id is not null
     and (p_session_id is null or p_session_id <> v_attempt.active_session_id) then
    raise exception
      'this exam has been opened in another window or on another device; this session is no longer active'
      using errcode = '42501';
  end if;

  if v_attempt.paused_at is not null then
    raise exception
      'an invigilator has paused this exam; answers cannot be saved until it is resumed'
      using errcode = '42501';
  end if;

  if p_value ? 'artifactIds' then
    raise exception
      'a file answer is recorded by uploading the file, not by sending a list of files'
      using errcode = '42501';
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

-- 0012 §11: start_attempt with the identity gate and no section bootstrap.
create or replace function public.start_attempt(
  p_attempt_id    uuid,
  p_allowance_sec integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor     uuid := (select auth.uid());
  v_attempt   public.attempts%rowtype;
  v_closes_at timestamptz;
  v_opens_at  timestamptz;
  v_late      integer;
  v_deadline  timestamptz;
  v_now       timestamptz := now();
begin
  if v_actor is null then
    raise exception 'start_attempt requires an authenticated session' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;

  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_attempt.user_id <> v_actor then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if v_attempt.status = 'IN_PROGRESS' then
    return jsonb_build_object(
      'attemptId', v_attempt.id,
      'status', v_attempt.status,
      'startedAt', v_attempt.started_at,
      'deadlineAt', v_attempt.deadline_at,
      'serverNow', v_now,
      'resumed', true
    );
  end if;

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception 'this attempt was already submitted' using errcode = '42501';
  end if;

  if v_attempt.status = 'VOIDED' then
    raise exception 'this attempt has been voided' using errcode = '42501';
  end if;

  select s.opens_at, s.closes_at, s.late_start_limit_sec
    into v_opens_at, v_closes_at, v_late
  from public.schedules s
  where s.id = v_attempt.schedule_id;

  if v_now < v_opens_at then
    raise exception 'this exam has not opened yet' using errcode = '42501';
  end if;

  if v_now >= v_closes_at then
    raise exception 'this exam has closed' using errcode = '42501';
  end if;

  if v_late > 0 and v_now > v_opens_at + make_interval(secs => v_late) then
    raise exception 'the late-start window for this exam has passed' using errcode = '42501';
  end if;

  if not app.identity_gate_satisfied(p_attempt_id) then
    raise exception
      'this exam requires an identity check before the timer starts'
      using errcode = '42501';
  end if;

  if p_allowance_sec is null or p_allowance_sec <= 0 or p_allowance_sec > 86400 then
    raise exception 'allowance must be between 1 and 86400 seconds, got %', p_allowance_sec
      using errcode = '22023';
  end if;

  v_deadline := least(v_now + make_interval(secs => p_allowance_sec), v_closes_at);

  if v_deadline <= v_now then
    raise exception 'the exam window closes before any time could be allowed'
      using errcode = '22023';
  end if;

  update public.attempts
     set status      = 'IN_PROGRESS',
         started_at  = v_now,
         deadline_at = v_deadline
   where id = p_attempt_id
     and status = 'PRECREATED';

  if not found then
    raise exception 'attempt could not be started (it changed concurrently)'
      using errcode = '40001';
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_attempt.org_id, 'attempt.start', 'attempt', p_attempt_id,
    jsonb_build_object('startedAt', v_now, 'deadlineAt', v_deadline)
  );

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'status', 'IN_PROGRESS',
    'startedAt', v_now,
    'deadlineAt', v_deadline,
    'serverNow', v_now,
    'resumed', false
  );
end;
$fn$;

-- 0008 §12: resume_attempt, exam clock only.
create or replace function public.resume_attempt(
  p_attempt_id uuid,
  p_reason     text default ''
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
  v_now      timestamptz := now();
  v_paused   integer;
  v_deadline timestamptz;
begin
  if not (app.can_invigilate_attempt(p_attempt_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit invigilating this exam' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  if v_attempt.paused_at is null then
    raise exception 'this exam is not paused' using errcode = '42501';
  end if;

  v_paused := greatest(0, ceil(extract(epoch from (v_now - v_attempt.paused_at)))::integer);
  v_deadline := v_attempt.deadline_at + make_interval(secs => v_paused);

  update public.attempts
     set paused_at        = null,
         paused_total_sec = paused_total_sec + v_paused,
         deadline_at      = v_deadline
   where id = p_attempt_id;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'resume', coalesce(p_reason, ''),
     jsonb_build_object('pausedSec', v_paused, 'deadlineAt', v_deadline));

  insert into public.integrity_events
    (attempt_id, user_id, schedule_id, org_id, type, counted, detail_jsonb)
  values
    (p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
     'attempt_resumed', false,
     jsonb_build_object('actorId', v_actor, 'pausedSec', v_paused, 'deadlineAt', v_deadline));

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (v_actor, v_attempt.org_id, 'attempt.resume', 'attempt', p_attempt_id,
          jsonb_build_object('deadlineAt', v_attempt.deadline_at, 'pausedAt', v_attempt.paused_at),
          jsonb_build_object('deadlineAt', v_deadline, 'pausedSec', v_paused,
                             'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'paused', false, 'pausedSec', v_paused,
    'deadlineAt', v_deadline, 'serverNow', v_now
  );
end;
$fn$;

-- 0008 §12: extend_attempt, exam clock only.
create or replace function public.extend_attempt(
  p_attempt_id uuid,
  p_extra_sec  integer,
  p_reason     text default ''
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
  v_now      timestamptz := now();
  v_deadline timestamptz;
begin
  if not (app.can_invigilate_attempt(p_attempt_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit invigilating this exam' using errcode = '42501';
  end if;

  if p_extra_sec is null or p_extra_sec <= 0 or p_extra_sec > 14400 then
    raise exception 'an extension must be between 1 and 14400 seconds, got %', p_extra_sec
      using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception
      'only an exam in progress can be extended (this one is %) — reopen it instead', v_attempt.status
      using errcode = '42501';
  end if;
  if v_attempt.deadline_at is null then
    raise exception 'this attempt has no deadline to extend' using errcode = '42501';
  end if;

  v_deadline := v_attempt.deadline_at + make_interval(secs => p_extra_sec);

  update public.attempts set deadline_at = v_deadline where id = p_attempt_id;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'extend', coalesce(p_reason, ''),
     jsonb_build_object('extraSec', p_extra_sec, 'deadlineAt', v_deadline));

  insert into public.integrity_events
    (attempt_id, user_id, schedule_id, org_id, type, counted, detail_jsonb)
  values
    (p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
     'attempt_extended', false,
     jsonb_build_object('actorId', v_actor, 'extraSec', p_extra_sec, 'deadlineAt', v_deadline));

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (v_actor, v_attempt.org_id, 'attempt.extend', 'attempt', p_attempt_id,
          jsonb_build_object('deadlineAt', v_attempt.deadline_at),
          jsonb_build_object('deadlineAt', v_deadline, 'extraSec', p_extra_sec,
                             'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'deadlineAt', v_deadline,
    'extraSec', p_extra_sec, 'serverNow', v_now
  );
end;
$fn$;

-- 0011 §: reopen_attempt, without the section unlock.
create or replace function public.reopen_attempt(
  p_attempt_id    uuid,
  p_allowance_sec integer default 900,
  p_reason        text default ''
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
  v_now      timestamptz := now();
  v_deadline timestamptz;
  v_released timestamptz;
begin
  if not (app.can_invigilate_attempt(p_attempt_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit invigilating this exam' using errcode = '42501';
  end if;

  if p_allowance_sec is null or p_allowance_sec <= 0 or p_allowance_sec > 86400 then
    raise exception 'a reopened exam needs an allowance between 1 and 86400 seconds, got %',
      p_allowance_sec using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  if v_attempt.status not in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception 'only a submitted or suspended exam can be reopened (this one is %)',
      v_attempt.status using errcode = '42501';
  end if;

  select r.released_at into v_released from public.results r where r.attempt_id = p_attempt_id;
  if v_released is not null then
    raise exception
      'this result has already been released to the candidate; a released mark cannot be reopened'
      using errcode = '42501';
  end if;

  v_deadline := v_now + make_interval(secs => p_allowance_sec);

  update public.attempts
     set status            = 'IN_PROGRESS',
         submitted_at      = null,
         submit_reason     = null,
         paused_at         = null,
         deadline_at       = v_deadline,
         active_session_id = null,
         reopened_count    = reopened_count + 1
   where id = p_attempt_id
     and status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL');

  if not found then
    raise exception 'attempt could not be reopened (it changed concurrently)'
      using errcode = '40001';
  end if;

  delete from public.results r where r.attempt_id = p_attempt_id;
  delete from public.grader_marks m
   where m.attempt_item_id in (
     select ai.id from public.attempt_items ai where ai.attempt_id = p_attempt_id
   );
  delete from public.grading_tasks t where t.attempt_id = p_attempt_id;
  delete from public.grades g where g.attempt_id = p_attempt_id;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'reopen', coalesce(p_reason, ''),
     jsonb_build_object('previousStatus', v_attempt.status,
                        'previousSubmitReason', v_attempt.submit_reason,
                        'allowanceSec', p_allowance_sec, 'deadlineAt', v_deadline));

  insert into public.integrity_events
    (attempt_id, user_id, schedule_id, org_id, type, counted, detail_jsonb)
  values
    (p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
     'attempt_reopened', false,
     jsonb_build_object('actorId', v_actor, 'previousStatus', v_attempt.status,
                        'previousSubmitReason', v_attempt.submit_reason,
                        'deadlineAt', v_deadline));

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (v_actor, v_attempt.org_id, 'attempt.reopen', 'attempt', p_attempt_id,
          jsonb_build_object('status', v_attempt.status,
                             'submitReason', v_attempt.submit_reason,
                             'submittedAt', v_attempt.submitted_at),
          jsonb_build_object('status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
                             'allowanceSec', p_allowance_sec,
                             'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
    'graceSec', v_attempt.grace_sec, 'allowanceSec', p_allowance_sec, 'serverNow', v_now
  );
end;
$fn$;

-- The restored bodies are new function definitions as far as Supabase's default
-- privileges are concerned, so the revokes are re-asserted (Pass 5: a DROP or a
-- replace re-applies them, and either revoke alone leaves anon a path in).
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  from public, anon;
revoke all on function public.start_attempt(uuid, integer)        from public, anon;
revoke all on function public.resume_attempt(uuid, text)          from public, anon;
revoke all on function public.extend_attempt(uuid, integer, text) from public, anon;
revoke all on function public.reopen_attempt(uuid, integer, text) from public, anon;

grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  to authenticated, service_role;
grant execute on function public.start_attempt(uuid, integer)        to authenticated, service_role;
grant execute on function public.resume_attempt(uuid, text)          to authenticated, service_role;
grant execute on function public.extend_attempt(uuid, integer, text) to authenticated, service_role;
grant execute on function public.reopen_attempt(uuid, integer, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. The table and the app helpers
--
--    The table goes LAST: `app.attempt_mode()` is used by the pre-flight at the
--    top of this file, and the restored function bodies must already be in place
--    before the helpers they no longer call are dropped.
-- -----------------------------------------------------------------------------
drop table if exists public.attempt_sections;

drop function if exists app.close_expired_sections(uuid);
drop function if exists app.lock_attempt_section(uuid, uuid, text, timestamptz);
drop function if exists app.open_attempt_section(uuid, uuid, timestamptz);
drop function if exists app.ensure_attempt_sections(uuid);
drop function if exists app.attempt_section_writable(uuid, uuid);
drop function if exists app.response_is_answered(jsonb);
drop function if exists app.section_allowance_sec(integer, numeric);
drop function if exists app.needs_section_state(jsonb);
drop function if exists app.attempt_mode(uuid);
