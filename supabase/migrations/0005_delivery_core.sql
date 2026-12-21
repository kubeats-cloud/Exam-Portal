-- =============================================================================
-- 0005_delivery_core.sql — Pass 3 (Delivery core)
--
-- attempts, attempt_items, responses, response_events — the exam-day hot path.
--
-- The governing idea (docs/BUILD-SPEC.md §1): the SERVER owns the exam. A
-- candidate may read their own attempt and write their own responses, and may do
-- nothing else. Time, paper composition and finalisation are decided server-side
-- and recorded here:
--
--   * A student has NO update grant on `attempts`. Transitions happen through
--     start_attempt() / finalize_attempt(), which verify ownership explicitly
--     and are the only writers of status, started_at and deadline_at.
--   * Once an attempt is finalised, writes to responses and response_events are
--     rejected by a TRIGGER as well as by the service — the spec's "enforced in
--     service AND in the DB".
--   * response_events.idempotency_key is unique, so a client retry is safe.
--   * `seq` is monotonic per item: only a higher seq is accepted.
--
-- Timing note: start_attempt() is given an ALLOWANCE in seconds, computed by
-- lib/engine (pure, unit-tested) as duration x multiplier. It derives both
-- started_at and deadline_at from a single now(), then clamps the deadline to the
-- schedule's close time.
--
-- Handing over an allowance rather than an absolute deadline matters: started_at
-- is Postgres's clock, so a deadline computed from Node's clock would be short by
-- the round-trip time, and every candidate would silently lose those seconds —
-- more of them on a loaded server. The clamp is a guard, not a second
-- implementation of the policy.
--
-- Rollback: supabase/migrations/rollback/0005_delivery_core.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------

create table public.attempts (
  id              uuid primary key default gen_random_uuid(),
  schedule_id     uuid not null references public.schedules (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  -- Denormalised so the start endpoint is a single-row read: no joins to
  -- exam_versions (which a candidate cannot read anyway), no composition work.
  exam_version_id uuid not null references public.exam_versions (id) on delete restrict,
  org_id          uuid not null references public.orgs (id) on delete cascade,
  status          text not null default 'PRECREATED'
                    check (status in ('PRECREATED', 'IN_PROGRESS', 'SUBMITTED',
                                      'AUTO_SUBMITTED', 'VOIDED')),
  -- Per-attempt seed for the pure draw. Reproduces the paper months later.
  seed            bigint not null,
  -- The candidate paper, answer keys already stripped by lib/engine.
  paper_jsonb     jsonb,
  -- Resolved once, at pre-create: start must stay O(1).
  duration_sec    integer not null check (duration_sec > 0 and duration_sec <= 86400),
  grace_sec       integer not null default 60 check (grace_sec >= 0 and grace_sec <= 3600),
  time_multiplier numeric(4, 2) not null default 1.00
                    check (time_multiplier >= 1.00 and time_multiplier <= 3.00),
  total_items     integer not null default 0 check (total_items >= 0),
  total_marks     numeric(10, 3) not null default 0 check (total_marks >= 0),
  started_at      timestamptz,
  deadline_at     timestamptz,
  submitted_at    timestamptz,
  submit_reason   text check (submit_reason in ('user', 'timeout', 'invigilator', 'window_closed')),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  -- One attempt per student per schedule (docs/BUILD-SPEC.md §4).
  constraint attempts_one_per_student unique (schedule_id, user_id),
  -- A finalised attempt must say when and why.
  constraint attempts_finalised_shape check (
    (status in ('SUBMITTED', 'AUTO_SUBMITTED')
      and submitted_at is not null and submit_reason is not null)
    or (status not in ('SUBMITTED', 'AUTO_SUBMITTED'))
  ),
  -- An in-progress attempt must have both a start and a deadline.
  constraint attempts_started_shape check (
    (status = 'PRECREATED' and started_at is null and deadline_at is null)
    or (status <> 'PRECREATED' and started_at is not null and deadline_at is not null)
  )
);
comment on table public.attempts is
  'One candidate sitting one scheduled exam. Status transitions only via start_attempt()/finalize_attempt().';

create table public.attempt_items (
  id                  uuid primary key default gen_random_uuid(),
  attempt_id          uuid not null references public.attempts (id) on delete cascade,
  position            integer not null check (position >= 1),
  section_id          uuid references public.sections (id) on delete set null,
  question_version_id uuid not null references public.question_versions (id) on delete restrict,
  -- The per-attempt option permutation chosen by lib/engine/draw.
  option_order        integer[] not null default '{}',
  max_marks           numeric(8, 3) not null check (max_marks >= 0),
  -- Which section_rule produced this item, for audit and re-composition.
  rule_id             uuid,
  created_at          timestamptz not null default now(),
  unique (attempt_id, position),
  -- A candidate must never meet the same question twice in one attempt.
  unique (attempt_id, question_version_id)
);

create table public.responses (
  attempt_item_id uuid primary key references public.attempt_items (id) on delete cascade,
  -- Denormalised so RLS and the finalise trigger need one lookup, not two.
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  value_jsonb     jsonb,
  -- Monotonic per item. A late or duplicated write carries a lower seq and loses.
  seq             integer not null default 0 check (seq >= 0),
  flagged         boolean not null default false,
  visited         boolean not null default false,
  updated_at      timestamptz not null default now()
);
comment on column public.responses.seq is
  'Client-assigned, monotonically increasing. Only a strictly higher seq is accepted.';

create table public.response_events (
  id              bigint generated always as identity primary key,
  attempt_item_id uuid not null references public.attempt_items (id) on delete cascade,
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  seq             integer not null check (seq >= 0),
  value_jsonb     jsonb,
  -- Unique, so replaying an outbox after a network drop is safe.
  idempotency_key text not null unique check (length(idempotency_key) between 8 and 128),
  client_ts       timestamptz,
  server_ts       timestamptz not null default now()
);
comment on table public.response_events is
  'Append-only log of every accepted response write. idempotency_key makes client retries safe.';

-- -----------------------------------------------------------------------------
-- 2. Indexes — exam day is read-heavy on these exact paths
-- -----------------------------------------------------------------------------
create index attempts_schedule_status_idx on public.attempts (schedule_id, status);
create index attempts_user_idx            on public.attempts (user_id);
-- The auto-submit sweeper looks for live attempts past their deadline.
create index attempts_deadline_idx        on public.attempts (deadline_at)
  where status = 'IN_PROGRESS';
create index attempt_items_attempt_idx    on public.attempt_items (attempt_id, position);
create index responses_attempt_idx        on public.responses (attempt_id);
create index response_events_item_idx     on public.response_events (attempt_item_id, seq desc);
create index response_events_attempt_idx  on public.response_events (attempt_id, server_ts desc);

-- -----------------------------------------------------------------------------
-- 3. Predicates
-- -----------------------------------------------------------------------------

create or replace function app.owns_attempt(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.attempts a
    where a.id = p_attempt_id and a.user_id = (select auth.uid())
  );
$fn$;

-- Staff reach into delivery, scoped to the org running the schedule.
create or replace function app.can_watch_attempt(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.attempts a
    where a.id = p_attempt_id
      and a.org_id = app.current_org_id()
      and app.is_delivery_staff()
  );
$fn$;

/** True when the attempt can still accept response writes. */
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

revoke all on function app.owns_attempt(uuid) from public;
revoke all on function app.can_watch_attempt(uuid) from public;
revoke all on function app.attempt_is_live(uuid) from public;
grant execute on function app.owns_attempt(uuid)      to authenticated, service_role;
grant execute on function app.can_watch_attempt(uuid) to authenticated, service_role;
grant execute on function app.attempt_is_live(uuid)   to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Triggers — the finalise guard
-- -----------------------------------------------------------------------------

create trigger attempts_set_updated_at
  before update on public.attempts
  for each row execute function app.set_updated_at();

create trigger responses_set_updated_at
  before update on public.responses
  for each row execute function app.set_updated_at();

/**
 * Rejects any write to responses / response_events once the attempt is finalised.
 *
 * Row-level and applied to INSERT, UPDATE and DELETE. This fires for service_role
 * too — a finalised attempt's answers are evidence, and nothing in the system is
 * allowed to edit them afterwards.
 */
create or replace function app.reject_write_after_finalize()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_status     text;
begin
  v_attempt_id := case when tg_op = 'DELETE' then old.attempt_id else new.attempt_id end;

  select a.status into v_status
  from public.attempts a
  where a.id = v_attempt_id;

  if v_status is null then
    raise exception 'attempt % does not exist', v_attempt_id using errcode = 'P0002';
  end if;

  if v_status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)', v_status
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

create trigger responses_reject_after_finalize
  before insert or update or delete on public.responses
  for each row execute function app.reject_write_after_finalize();

create trigger response_events_reject_after_finalize
  before insert or update or delete on public.response_events
  for each row execute function app.reject_write_after_finalize();

/** response_events is append-only: an accepted write is never rewritten. */
create trigger response_events_no_update
  before update on public.response_events
  for each statement execute function app.reject_mutation();

/**
 * Keeps `seq` monotonic in the database as well as the service. A write that
 * arrives out of order (a replayed outbox item, a duplicated request) must not
 * overwrite a newer answer.
 */
create or replace function app.enforce_monotonic_seq()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if tg_op = 'UPDATE' and new.seq <= old.seq then
    raise exception 'out-of-order write: seq % is not newer than the stored seq %', new.seq, old.seq
      using errcode = '40001';
  end if;
  return new;
end;
$fn$;

create trigger responses_monotonic_seq
  before update on public.responses
  for each row execute function app.enforce_monotonic_seq();

-- -----------------------------------------------------------------------------
-- 5. Grants
-- -----------------------------------------------------------------------------
revoke all on public.attempts        from anon, authenticated;
revoke all on public.attempt_items   from anon, authenticated;
revoke all on public.responses       from anon, authenticated;
revoke all on public.response_events from anon, authenticated;

-- A candidate READS their attempt and items; they never write them directly.
-- start_attempt() and finalize_attempt() are the only writers.
grant select on public.attempts      to authenticated;
grant select on public.attempt_items to authenticated;

-- Responses are the one thing a candidate writes.
grant select, insert, update on public.responses to authenticated;
grant select, insert on public.response_events   to authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. `attempts` is the
-- table the worker touches most — pre-create inserts, the sweeper reads
-- `due_attempts()`, auto-submit finalises — and its absence is the
-- "permission denied for table attempts" the hosted worker reported. See 0021.
grant select, insert, update, delete on public.attempts      to service_role;
grant select, insert, update, delete on public.attempt_items to service_role;
grant select, insert, update          on public.responses      to service_role;
grant select, insert                  on public.response_events to service_role;

-- Nobody deletes delivery records.
revoke delete on public.responses       from authenticated, service_role;
revoke delete, update on public.response_events from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.attempts        enable row level security;
alter table public.attempt_items   enable row level security;
alter table public.responses       enable row level security;
alter table public.response_events enable row level security;

-- attempts: a candidate sees exactly their own.
create policy attempts_select_own on public.attempts
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy attempts_select_staff on public.attempts
  for select to authenticated
  using (org_id = app.current_org_id() and app.is_delivery_staff());

-- attempt_items: reachable through the attempt, and only through it.
create policy attempt_items_select_own on public.attempt_items
  for select to authenticated
  using (app.owns_attempt(attempt_id));

create policy attempt_items_select_staff on public.attempt_items
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

-- responses: a candidate reads and writes only their own, and only while live.
create policy responses_select_own on public.responses
  for select to authenticated
  using (app.owns_attempt(attempt_id));

create policy responses_select_staff on public.responses
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

create policy responses_insert_own on public.responses
  for insert to authenticated
  with check (app.owns_attempt(attempt_id) and app.attempt_is_live(attempt_id));

create policy responses_update_own on public.responses
  for update to authenticated
  using (app.owns_attempt(attempt_id) and app.attempt_is_live(attempt_id))
  with check (app.owns_attempt(attempt_id) and app.attempt_is_live(attempt_id));

-- response_events: append own, read own.
create policy response_events_insert_own on public.response_events
  for insert to authenticated
  with check (app.owns_attempt(attempt_id) and app.attempt_is_live(attempt_id));

create policy response_events_select_own on public.response_events
  for select to authenticated
  using (app.owns_attempt(attempt_id));

create policy response_events_select_staff on public.response_events
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

-- -----------------------------------------------------------------------------
-- 7. start_attempt — PRECREATED → IN_PROGRESS, idempotent
--
--    SECURITY DEFINER with an explicit ownership check, because a candidate has
--    no update grant on attempts at all. `p_allowance_sec` comes from lib/engine
--    (duration x multiplier); both timestamps are derived from one now() here.
-- -----------------------------------------------------------------------------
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

  -- Idempotent: a reload, a retry or a double-tap returns the live state.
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

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED') then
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

  if p_allowance_sec is null or p_allowance_sec <= 0 or p_allowance_sec > 86400 then
    raise exception 'allowance must be between 1 and 86400 seconds, got %', p_allowance_sec
      using errcode = '22023';
  end if;

  -- Both instants from ONE clock reading, then clamped to the window. The clamp
  -- is the guard; the allowance is lib/engine's policy.
  v_deadline := least(v_now + make_interval(secs => p_allowance_sec), v_closes_at);

  if v_deadline <= v_now then
    raise exception 'the exam window closes before any time could be allowed'
      using errcode = '22023';
  end if;

  -- Qualified, and guarded on the expected status so two concurrent starts
  -- cannot both set started_at.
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

revoke all on function public.start_attempt(uuid, integer) from public;
grant execute on function public.start_attempt(uuid, integer) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 8. finalize_attempt — submit or auto-submit, in one transaction, idempotent
--
--    Called by the candidate (reason 'user') or by the worker as service_role
--    (reason 'timeout'). Returns the attempt's final state either way, so a
--    retried auto-submit after a real submit is a harmless no-op.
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

  -- A candidate may only finalise their own attempt, and only as 'user'. The
  -- system reasons are reserved for the worker, which runs as service_role.
  if v_actor is not null then
    if v_attempt.user_id <> v_actor then
      raise exception 'this attempt belongs to another candidate' using errcode = '42501';
    end if;
    if p_reason <> 'user' then
      raise exception 'only the system may submit for reason "%"', p_reason
        using errcode = '42501';
    end if;
  elsif current_user not in ('service_role', 'postgres', 'supabase_admin') then
    raise exception 'finalize_attempt requires a session or the service role'
      using errcode = '42501';
  end if;

  -- Idempotent: already finalised is a successful no-op, which is what makes the
  -- delayed auto-submit job safe to run after a real submit.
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

  -- Qualified and status-guarded: concurrent submit + auto-submit cannot both win.
  update public.attempts
     set status        = v_status,
         submitted_at  = v_now,
         submit_reason = p_reason
   where id = p_attempt_id
     and status = 'IN_PROGRESS';

  if not found then
    -- Someone else finalised it between the read and the write. Report theirs.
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

revoke all on function public.finalize_attempt(uuid, text) from public;
grant execute on function public.finalize_attempt(uuid, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 9. save_response — one accepted write, atomically
--
--    SECURITY INVOKER: the candidate's own RLS policies apply to both statements.
--    Returns whether the write was accepted, so a stale replay is reported rather
--    than silently dropped.
-- -----------------------------------------------------------------------------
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

  -- A replay of an already-accepted write: report success without touching
  -- anything, so an outbox flushing twice is harmless.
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
    -- Qualified UPDATE on the primary key.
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

revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean) from public;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 10. due_attempts — what the auto-submit sweeper picks up
--     A safety net beside the delayed BullMQ job: if Redis lost the job, the
--     sweeper still finalises the attempt.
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

revoke all on function public.due_attempts(integer) from public;
grant execute on function public.due_attempts(integer) to service_role;

-- -----------------------------------------------------------------------------
-- 11. get_attempt_questions — the candidate's own paper, with content
--
--     A candidate cannot read question_versions (migration 0002/0003 restrict it
--     to authoring and review roles), which is exactly right: they must see the
--     questions on THEIR paper and nothing else. This function is that narrow
--     window.
--
--     SECURITY DEFINER with an explicit ownership check, and it selects only the
--     safe columns — answer_key_jsonb is not among them, so the Pass 1 guarantee
--     is untouched. It also refuses to return anything until the attempt has
--     actually started, so the paper cannot be read before the timer runs.
-- -----------------------------------------------------------------------------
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
    qv.negative_marks
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

revoke all on function public.get_attempt_questions(uuid) from public;
grant execute on function public.get_attempt_questions(uuid) to authenticated, service_role;
