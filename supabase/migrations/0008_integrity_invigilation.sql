-- =============================================================================
-- 0008_integrity_invigilation.sql — Pass 5 (Integrity + invigilation)
--
-- integrity_events, invigilator_actions, login_attempts; the attempt columns
-- that make a sitting controllable (pause, session, presence); and the RPCs
-- behind the invigilator's five actions.
--
-- The governing idea (docs/BUILD-SPEC.md §6, §13): the SERVER owns the warning
-- count and the suspend decision. A candidate's browser REPORTS what it saw and
-- is told what happened; it never decides, never counts, and can never reset a
-- count by reloading, clearing storage or editing a request. The count is
-- `count(*)` over rows in this schema, taken inside the same transaction as the
-- insert that changed it.
--
-- The division of labour is Pass 3's, unchanged:
--
--   lib/engine  decides   — which events count, how long the coalescing window
--                           is, how many warnings are left, whether to suspend,
--                           how long a login lock lasts
--   this file   enforces  — ownership, atomicity, append-onlyness, and the
--                           grants that decide who may call what
--
-- Where a policy NUMBER appears as a parameter below (`p_coalesce_sec`,
-- `p_lock_sec`, `p_allowance_sec`), that is deliberate and is the same shape as
-- `start_attempt(p_allowance_sec)`: the engine owns the number, Postgres owns
-- the clock and the row.
--
-- PASS 3 SECURITY LESSONS CARRIED FORWARD, EXPLICITLY (see §0 below and §12):
--   * every new SECURITY DEFINER function authorises with app.is_system_caller()
--     or an explicit role predicate — NEVER with `current_user`, which inside a
--     definer function is the function's owner and enforces nothing;
--   * every new function in `public` has its default anon/authenticated grants
--     REVOKED BY NAME and is then granted only to the roles that need it.
--     Supabase's default privileges grant EXECUTE on every new public function
--     to anon and authenticated the moment it exists, so a `revoke … from
--     public` would be decorative. No new anonymous-callable surface is added.
--   * `public.finalize_attempt()` is rewritten here to replace its inert
--     `current_user` check — the last one left in the schema — with
--     app.is_system_caller().
--
-- Rollback: supabase/migrations/rollback/0008_integrity_invigilation.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. attempts — the columns a controllable sitting needs
--
--    No new STATUS. A paused attempt is still IN_PROGRESS with its clock
--    stopped, and a suspended one is AUTO_SUBMITTED with a reason: adding
--    statuses would mean revisiting every predicate, policy and sweeper in
--    Passes 3 and 4, and "paused" is a property of a running exam, not a
--    different kind of exam.
-- -----------------------------------------------------------------------------
alter table public.attempts
  add column paused_at          timestamptz,
  add column paused_total_sec   integer not null default 0 check (paused_total_sec >= 0),
  -- The ONE live exam session. A new window, tab or device claims it and the
  -- previous claimant stops being able to write.
  add column active_session_id  text
    check (active_session_id is null or length(active_session_id) between 8 and 128),
  add column session_claimed_at timestamptz,
  -- Presence for the invigilator's live board: set by every heartbeat.
  add column last_seen_at       timestamptz,
  add column reopened_count     integer not null default 0 check (reopened_count >= 0);

comment on column public.attempts.paused_at is
  'Non-null while an invigilator has stopped the clock. Response writes are refused '
  '(app.attempt_is_live), the auto-submit path defers, and resume adds the paused '
  'seconds back onto deadline_at.';
comment on column public.attempts.active_session_id is
  'The exam session currently allowed to write. Claimed by claim_exam_session(); a '
  'newer claim supersedes the older one and raises a session_superseded integrity event.';
comment on column public.attempts.last_seen_at is
  'Last heartbeat. Presence on the live board is derived from this by lib/engine, not stored.';

-- Pausing is a property of a RUNNING exam. A paused PRECREATED or submitted
-- attempt is not a state this system has an answer for.
alter table public.attempts
  add constraint attempts_pause_shape
  check (paused_at is null or status = 'IN_PROGRESS');

-- Widen submit_reason for Pass 5. A suspended paper is a submitted paper — it is
-- graded, delivered and appealed like any other — and the REASON is what a
-- transcript or an invigilator needs to read.
alter table public.attempts drop constraint if exists attempts_submit_reason_check;
alter table public.attempts
  add constraint attempts_submit_reason_check
  check (submit_reason in ('user', 'timeout', 'invigilator', 'window_closed', 'integrity_suspended'));

-- -----------------------------------------------------------------------------
-- 2. Tables
-- -----------------------------------------------------------------------------

/**
 * Every integrity signal, as it was reported or as the server wrote it.
 *
 * APPEND-ONLY, like audit_log — but NOT by a DELETE-rejecting trigger. Pass 4
 * §18 is the reason: `responses` had exactly such a trigger and it aborted the
 * CASCADE from deleting an attempt, which made any attempt with a saved answer
 * undeletable and took the schedule, exam and org with it. UPDATE and TRUNCATE
 * are rejected by trigger; DELETE is prevented by withholding the grant, so the
 * only deletion that can happen is the cascade from the attempt's own removal.
 */
create table public.integrity_events (
  id            bigint generated always as identity primary key,
  attempt_id    uuid not null references public.attempts (id) on delete cascade,
  -- Denormalised so RLS and the live board need one lookup, not three joins.
  user_id       uuid not null references public.profiles (id) on delete cascade,
  schedule_id   uuid not null references public.schedules (id) on delete cascade,
  org_id        uuid not null references public.orgs (id) on delete cascade,
  type          text not null check (type in (
                  -- countable: the candidate left the paper
                  'visibility_hidden', 'window_blur', 'fullscreen_exit',
                  -- observed: worth a timeline entry, never a warning
                  'fullscreen_entered', 'copy_blocked', 'paste_blocked', 'context_menu_blocked',
                  -- written by the server about its own actions
                  'session_claimed', 'session_superseded', 'auto_suspended',
                  'attempt_paused', 'attempt_resumed', 'attempt_extended', 'attempt_reopened',
                  'login_locked', 'login_unlocked'
                )),
  -- Whether this row counts toward the exam's warning allowance. Decided here,
  -- atomically, against the coalescing window the engine supplies.
  counted       boolean not null default false,
  -- The server's count AFTER this row, when it counted. Frozen, so the timeline
  -- reads correctly even if rows are ever removed with their attempt.
  warning_number integer check (warning_number is null or warning_number >= 0),
  session_id    text check (session_id is null or length(session_id) between 8 and 128),
  detail_jsonb  jsonb not null default '{}'::jsonb,
  -- The device's clock when it noticed. Recorded, never trusted.
  client_ts     timestamptz,
  ip            inet,
  user_agent    text,
  server_ts     timestamptz not null default now()
);
comment on table public.integrity_events is
  'Append-only integrity timeline for one attempt. The AUTHORITATIVE warning count '
  'is count(*) over the counted rows here — never anything the browser holds.';

/**
 * What an invigilator did, and why.
 *
 * `actor_id` and `subject_user_id` are bare uuids with NO foreign key, for the
 * reason migration 0006 established: this table is append-only, so an
 * `on delete set null` would be an UPDATE the trigger rejects, and closing an
 * invigilator's account must not rewrite what they did during an exam.
 */
create table public.invigilator_actions (
  id              bigint generated always as identity primary key,
  -- Null for an account-level action (an unlock before the candidate has an
  -- attempt, or at all).
  attempt_id      uuid references public.attempts (id) on delete cascade,
  schedule_id     uuid references public.schedules (id) on delete cascade,
  org_id          uuid not null references public.orgs (id) on delete cascade,
  actor_id        uuid,
  subject_user_id uuid,
  action          text not null
                    check (action in ('pause', 'resume', 'extend', 'reopen', 'unlock')),
  reason          text not null default '' check (length(reason) <= 1000),
  detail_jsonb    jsonb not null default '{}'::jsonb,
  ts              timestamptz not null default now()
);
comment on table public.invigilator_actions is
  'Append-only record of every pause/resume/extend/reopen/unlock. Written in the same '
  'transaction as the change itself, alongside the audit_log row.';

/**
 * Login rate limiting, bucketed by (ACCOUNT, IP).
 *
 * docs/BUILD-SPEC.md §13: "never IP-only — labs share NAT". A computer lab sits
 * behind one address, so an IP-only limiter locks out sixty candidates because
 * one of them fumbled a password. The primary key IS the policy.
 *
 * Not append-only: it is a counter, and `login_throttle_reset()` clears it on a
 * successful sign-in. Nothing but the service role and the definer functions
 * below can see it — a table that names which accounts are being guessed at is
 * not something a signed-in user has any business reading.
 */
create table public.login_attempts (
  account_key      text not null check (length(account_key) between 1 and 254),
  ip_key           text not null check (length(ip_key) between 1 and 64),
  failures         integer not null default 0 check (failures >= 0),
  first_failure_at timestamptz not null default now(),
  last_failure_at  timestamptz not null default now(),
  locked_until     timestamptz,
  -- Set by an invigilator unlock, so "who let them back in" is answerable.
  unlocked_at      timestamptz,
  unlocked_by      uuid,
  updated_at       timestamptz not null default now(),
  primary key (account_key, ip_key)
);
comment on table public.login_attempts is
  'Login throttle counter, keyed by (account, ip). Never IP-only: one lab shares one '
  'NAT address and a room must not be locked out by one candidate''s typing.';

-- -----------------------------------------------------------------------------
-- 3. Indexes
-- -----------------------------------------------------------------------------
-- The warning count: one attempt, counted rows only. The partial index is the
-- whole hot path of this pass.
create index integrity_events_counted_idx on public.integrity_events (attempt_id, server_ts desc)
  where counted;
create index integrity_events_attempt_idx on public.integrity_events (attempt_id, id desc);
-- The live board reads a whole schedule's flags at once.
create index integrity_events_schedule_idx on public.integrity_events (schedule_id, server_ts desc);
create index invigilator_actions_attempt_idx  on public.invigilator_actions (attempt_id, ts desc);
create index invigilator_actions_schedule_idx on public.invigilator_actions (schedule_id, ts desc);
create index invigilator_actions_org_idx      on public.invigilator_actions (org_id, ts desc);
create index login_attempts_locked_idx on public.login_attempts (locked_until)
  where locked_until is not null;
-- Presence on the live board.
create index attempts_last_seen_idx on public.attempts (schedule_id, last_seen_at desc);

-- -----------------------------------------------------------------------------
-- 4. Predicates
-- -----------------------------------------------------------------------------

/**
 * Who may ACT on a sitting.
 *
 * Deliberately NOT `app.is_delivery_staff()`, which Pass 2 defined as the set
 * who may WATCH one — it includes `reviewer`. A reviewer reads papers; ending,
 * extending or reopening a candidate's exam is a different authority, and
 * conflating "can see it" with "can change it" is how an auditor acquires the
 * power to alter what they are auditing. Same reasoning as Pass 4's split
 * between `is_results_staff()` and `can_release_results()`.
 */
create or replace function app.can_invigilate_attempt(p_attempt_id uuid)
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
      and app.has_role(array['super_admin', 'org_admin', 'examiner', 'invigilator'], 'org', null)
  );
$fn$;

create or replace function app.can_invigilate_schedule(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.schedules s
    where s.id = p_schedule_id
      and s.org_id = app.current_org_id()
      and app.has_role(array['super_admin', 'org_admin', 'examiner', 'invigilator'], 'org', null)
  );
$fn$;

/** Org-scoped, role-gated unlock authority. An unlock has no attempt to hang off. */
create or replace function app.can_unlock_account(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.profiles p
    where p.id = p_user_id
      and p.org_id = app.current_org_id()
      and app.has_role(array['super_admin', 'org_admin', 'examiner', 'invigilator'], 'org', null)
  );
$fn$;

/**
 * REDEFINED from migration 0005: a PAUSED attempt is not live.
 *
 * This is the single place that decides whether a response write is allowed, and
 * both `responses` policies and both `response_events` policies already consult
 * it — so pausing a candidate stops their answers at the RLS layer, not in a
 * component and not in a service that might be bypassed.
 */
create or replace function app.attempt_is_live(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.attempts a
    where a.id = p_attempt_id
      and a.status = 'IN_PROGRESS'
      and a.paused_at is null
  );
$fn$;

revoke all on function app.can_invigilate_attempt(uuid)  from public;
revoke all on function app.can_invigilate_schedule(uuid) from public;
revoke all on function app.can_unlock_account(uuid)      from public;
grant execute on function app.can_invigilate_attempt(uuid)  to authenticated, service_role;
grant execute on function app.can_invigilate_schedule(uuid) to authenticated, service_role;
grant execute on function app.can_unlock_account(uuid)      to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. Triggers
-- -----------------------------------------------------------------------------
create trigger login_attempts_set_updated_at
  before update on public.login_attempts
  for each row execute function app.set_updated_at();

-- Append-only: UPDATE and TRUNCATE are rejected for everyone, service_role
-- included. DELETE is NOT trigger-guarded — see the comment on the table.
create trigger integrity_events_no_update
  before update on public.integrity_events
  for each statement execute function app.reject_mutation();
create trigger integrity_events_no_truncate
  before truncate on public.integrity_events
  for each statement execute function app.reject_mutation();

create trigger invigilator_actions_no_update
  before update on public.invigilator_actions
  for each statement execute function app.reject_mutation();
create trigger invigilator_actions_no_truncate
  before truncate on public.invigilator_actions
  for each statement execute function app.reject_mutation();

-- -----------------------------------------------------------------------------
-- 6. Grants
-- -----------------------------------------------------------------------------
revoke all on public.integrity_events    from anon, authenticated;
revoke all on public.invigilator_actions from anon, authenticated;
revoke all on public.login_attempts      from anon, authenticated;

-- Reads only, and RLS decides which rows. Every write goes through a definer
-- function below, so there is no path by which a candidate inserts their own
-- integrity history or an invigilator back-dates an action.
grant select on public.integrity_events    to authenticated;
grant select on public.invigilator_actions to authenticated;

revoke update, delete, truncate on public.integrity_events    from authenticated, service_role;
revoke update, delete, truncate on public.invigilator_actions from authenticated, service_role;
revoke insert on public.integrity_events    from authenticated;
revoke insert on public.invigilator_actions from authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. Append-only for the
-- worker too: the revokes above name `service_role` and the grant here is what
-- they narrow. See migration 0021.
grant select, insert on public.integrity_events    to service_role;
grant select, insert on public.invigilator_actions to service_role;

-- login_attempts is never read by a session, not even its own row: it would
-- confirm which accounts exist and which are under attack.
--
-- No DELETE: the counter is cleared by `login_throttle_reset()`, a SECURITY
-- DEFINER function running as the table owner, so `service_role` never performs
-- that delete itself. The revoke is explicit because Supabase's default
-- privileges hand it out where nothing can use it (0021 section 4).
grant  select, insert, update on public.login_attempts to service_role;
revoke delete                 on public.login_attempts from service_role;

-- -----------------------------------------------------------------------------
-- 7. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.integrity_events    enable row level security;
alter table public.invigilator_actions enable row level security;
alter table public.login_attempts      enable row level security;

/**
 * A candidate may read their OWN integrity timeline.
 *
 * Deliberate: the warning overlay already tells them the count, and a candidate
 * who is suspended is entitled to see what the server says they did. Hiding the
 * evidence from the person it is used against would be the wrong default for an
 * examination record.
 */
create policy integrity_events_select_own on public.integrity_events
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy integrity_events_select_staff on public.integrity_events
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

-- An invigilator's actions are staff business. A candidate learns about a pause
-- or an extension from the runner, not by reading the log.
create policy invigilator_actions_select_staff on public.invigilator_actions
  for select to authenticated
  using (org_id = app.current_org_id() and app.is_delivery_staff());

-- login_attempts carries NO policy at all: with RLS on and nothing permitting a
-- row, `authenticated` sees nothing even if a grant were ever added by mistake.

-- -----------------------------------------------------------------------------
-- 8. finalize_attempt — rewritten
--
--    Three changes, all of them Pass 5's:
--
--    (a) 'integrity_suspended' joins the system reasons.
--    (b) The inert `current_user not in (…)` guard — the LAST one left in this
--        schema after 0007 — becomes app.is_system_caller(). Inside a SECURITY
--        DEFINER function `current_user` is the function's owner (`postgres`)
--        for every caller, so that branch was enforcing nothing. It mattered
--        less than the others because 0007 §17 revoked anon's grant, leaving
--        only service_role and superusers able to reach the branch at all — but
--        a guard that enforces nothing should not be left in the schema as a
--        pattern for the next person to copy.
--    (c) A 'timeout' finalisation DEFERS rather than fires when the attempt is
--        paused or not actually due. The delayed BullMQ job is armed for a
--        deadline that pause and extend can both move; without this, pausing a
--        lab five minutes before the end would auto-submit the room.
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
  if p_reason not in ('user', 'timeout', 'invigilator', 'window_closed', 'integrity_suspended') then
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
  elsif not app.is_system_caller() then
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

  /**
   * A timeout that is not due yet is DEFERRED, not refused.
   *
   * The delayed job is armed once, at start, for a deadline that pause, resume
   * and extend can all move afterwards. Raising here would make the job retry
   * ten times and then fail loudly about something that is not wrong; returning
   * a no-op lets it complete, and the re-armed job (or the sweeper, which skips
   * paused and undue attempts for the same reason) finalises at the real time.
   */
  if p_reason = 'timeout' then
    if v_attempt.paused_at is not null then
      return jsonb_build_object(
        'attemptId', p_attempt_id, 'status', v_attempt.status, 'deferred', true,
        'deferredBecause', 'paused', 'serverNow', v_now, 'alreadyFinal', false
      );
    end if;
    if v_attempt.deadline_at is not null
       and v_now < v_attempt.deadline_at + make_interval(secs => v_attempt.grace_sec) then
      return jsonb_build_object(
        'attemptId', p_attempt_id, 'status', v_attempt.status, 'deferred', true,
        'deferredBecause', 'not_due', 'deadlineAt', v_attempt.deadline_at,
        'serverNow', v_now, 'alreadyFinal', false
      );
    end if;
  end if;

  v_status := case when p_reason = 'user' then 'SUBMITTED' else 'AUTO_SUBMITTED' end;

  -- Qualified and status-guarded: concurrent submit + auto-submit cannot both win.
  update public.attempts
     set status        = v_status,
         submitted_at  = v_now,
         submit_reason = p_reason,
         -- A finalised attempt is never paused; the constraint says so too.
         paused_at     = null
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
    case
      when p_reason = 'user' then 'attempt.submit'
      when p_reason = 'integrity_suspended' then 'attempt.integrity_suspend'
      else 'attempt.auto_submit'
    end,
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

-- -----------------------------------------------------------------------------
-- 9. due_attempts — the sweeper skips paused attempts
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
    -- An invigilator stopped this candidate's clock. The safety net must not
    -- undo the thing it is a safety net for.
    and a.paused_at is null
    and now() >= a.deadline_at + make_interval(secs => a.grace_sec)
  order by a.deadline_at
  limit least(greatest(p_limit, 1), 2000);
$fn$;

-- -----------------------------------------------------------------------------
-- 10. save_response — the session gate
--
--     DROPPED and recreated rather than overloaded: adding a defaulted parameter
--     would create a SECOND function, leaving the old seven-argument one in
--     place with no session check at all and PostgREST free to pick either.
-- -----------------------------------------------------------------------------
drop function if exists public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean);

create or replace function public.save_response(
  p_attempt_item_id  uuid,
  p_value            jsonb,
  p_seq              integer,
  p_idempotency_key  text,
  p_client_ts        timestamptz default null,
  p_flagged          boolean default null,
  p_visited          boolean default true,
  /**
   * The exam session this write belongs to.
   *
   * When the attempt has a claimed session, a write must carry it and it must
   * match. Null is only accepted while no session has ever been claimed — the
   * Pass 3 integration path and the load harness, neither of which runs a
   * browser. A superseded tab answering alongside the window that replaced it is
   * exactly the collusion this closes, so it is refused in the DATABASE and not
   * only in the service.
   */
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

  /**
   * FINALISED first, in the same order lib/engine uses.
   *
   * The finalise trigger would reject this write anyway, with this message —
   * but only after the session and pause checks below had already had their
   * say. A late write arriving after a timeout would then be told "this exam is
   * open in another window", which is true and useless. Once an attempt is
   * over, nothing else about it is the reason the write failed.
   */
  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)',
      v_attempt.status using errcode = '42501';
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

-- -----------------------------------------------------------------------------
-- 11. The Pass 5 RPCs
-- -----------------------------------------------------------------------------

/**
 * Everything the runner and the report path need to know about an attempt's
 * integrity standing — including the authoritative COUNT.
 *
 * The count is produced here, from rows, and is the only count anything in the
 * system trusts. Clearing localStorage, clearing IndexedDB, reloading, opening a
 * private window or forging a request body changes none of it.
 */
create or replace function public.get_attempt_integrity(
  p_attempt_id uuid,
  p_session_id text default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_attempt  public.attempts%rowtype;
  v_settings jsonb;
  v_counted  integer;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (
    (v_actor is not null and v_attempt.user_id = v_actor)
    or app.can_watch_attempt(p_attempt_id)
    or app.is_system_caller()
  ) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  select ev.settings_jsonb into v_settings
  from public.exam_versions ev
  where ev.id = v_attempt.exam_version_id;

  select count(*)::integer into v_counted
  from public.integrity_events e
  where e.attempt_id = p_attempt_id and e.counted;

  return jsonb_build_object(
    'attemptId',     p_attempt_id,
    'status',        v_attempt.status,
    'paused',        v_attempt.paused_at is not null,
    'pausedAt',      v_attempt.paused_at,
    'deadlineAt',    v_attempt.deadline_at,
    'submitReason',  v_attempt.submit_reason,
    'serverNow',     now(),
    'countedEvents', v_counted,
    'integrityTier', coalesce(v_settings ->> 'integrityTier', 'T0'),
    -- Verbatim, defaults and all: lib/engine normalises it. A version published
    -- before Pass 5 simply has no such key, and that is not an error.
    'integrity',     coalesce(v_settings -> 'integrity', 'null'::jsonb),
    'activeSessionId', v_attempt.active_session_id,
    /**
     * "Is the session you NAMED still the live one?"
     *
     * A caller that names none gets `true`, not `false`. The server-rendered
     * first paint cannot know the tab's session id — it lives in
     * `sessionStorage`, which exists only in the browser — so answering `false`
     * there would show every candidate a "this exam is open somewhere else"
     * screen on their own, only, reload.
     *
     * Strictness belongs where the write happens: `save_response()` REQUIRES a
     * matching id once one has been claimed, and refuses an unnamed session
     * outright. Reporting and enforcing are different questions.
     */
    'sessionValid',  (
      v_attempt.active_session_id is null
      or p_session_id is null
      or p_session_id = v_attempt.active_session_id
    )
  );
end;
$fn$;

/**
 * Record one integrity signal and return the new authoritative count.
 *
 * `p_countable` says the TYPE is one that can count (lib/engine decides which,
 * and the check below refuses to let a browser claim a server-written type at
 * all). `p_coalesce_sec` is the engine's coalescing window: one act of leaving
 * the paper fires `visibilitychange` AND `blur`, and burning two of three
 * warnings on a single alt-tab is not what "Warning 1 of 3" means. Applying the
 * window HERE, against the last counted row and inside the inserting
 * transaction, is what makes two simultaneous reports impossible to double-count
 * — a check in Node could not do that.
 */
create or replace function public.record_integrity_event(
  p_attempt_id   uuid,
  p_type         text,
  p_countable    boolean default false,
  p_coalesce_sec integer default 0,
  p_session_id   text default null,
  p_detail       jsonb default '{}'::jsonb,
  p_client_ts    timestamptz default null,
  p_ip           inet default null,
  p_user_agent   text default null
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
  v_system    boolean := app.is_system_caller();
  v_counted   boolean := false;
  v_total     integer;
  v_event_id  bigint;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (v_system or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  /**
   * A browser may report only what a browser can observe.
   *
   * Defence in depth: lib/contracts already refuses these types at the edge, but
   * a client able to post `auto_suspended`, `attempt_reopened` or
   * `session_superseded` could forge the very timeline an appeal would be
   * decided on. The list is repeated here on purpose — this is a security
   * boundary, and a boundary that exists in only one layer is not one.
   */
  if not v_system and p_type in (
    'session_claimed', 'session_superseded', 'auto_suspended',
    'attempt_paused', 'attempt_resumed', 'attempt_extended', 'attempt_reopened',
    'login_locked', 'login_unlocked'
  ) then
    raise exception 'integrity event type "%" is written by the server only', p_type
      using errcode = '42501';
  end if;

  if p_countable then
    -- Coalesce against the last counted row, atomically.
    v_counted := not exists (
      select 1 from public.integrity_events e
      where e.attempt_id = p_attempt_id
        and e.counted
        and e.server_ts > now() - make_interval(secs => greatest(coalesce(p_coalesce_sec, 0), 0))
    );
  end if;

  select count(*)::integer into v_total
  from public.integrity_events e
  where e.attempt_id = p_attempt_id and e.counted;

  if v_counted then
    v_total := v_total + 1;
  end if;

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, counted, warning_number,
    session_id, detail_jsonb, client_ts, ip, user_agent
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    p_type, v_counted, case when v_counted then v_total else null end,
    p_session_id, coalesce(p_detail, '{}'::jsonb), p_client_ts, p_ip, p_user_agent
  )
  returning id into v_event_id;

  return jsonb_build_object(
    'eventId',       v_event_id,
    'type',          p_type,
    'counted',       v_counted,
    'countedEvents', v_total,
    'status',        v_attempt.status,
    'paused',        v_attempt.paused_at is not null,
    'serverNow',     now(),
    -- As in get_attempt_integrity(): an unnamed session is unknown, not invalid.
    'sessionValid',  (
      v_attempt.active_session_id is null
      or p_session_id is null
      or p_session_id = v_attempt.active_session_id
    )
  );
end;
$fn$;

/**
 * Suspend and submit, in one transaction.
 *
 * SERVICE ROLE ONLY. The decision to end somebody's exam belongs to the server,
 * and routing it through a function the candidate's own session could call would
 * make "the server decided" indistinguishable from "the browser asked". The API
 * route reaches this with the service-role client precisely so that distinction
 * survives.
 *
 * It reuses `finalize_attempt()` rather than writing the transition itself: one
 * finalise path means one idempotency guarantee, one audit row and one set of
 * rules about late writes.
 */
create or replace function public.suspend_attempt(
  p_attempt_id uuid,
  p_detail     jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt public.attempts%rowtype;
  v_final   jsonb;
begin
  if not app.is_system_caller() then
    raise exception 'only the system may suspend an attempt' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  -- A paused attempt can still be suspended: the candidate is no longer
  -- answering, and leaving a breach unactioned because the clock is stopped
  -- would be an odd rule. finalize_attempt clears paused_at.
  v_final := public.finalize_attempt(p_attempt_id, 'integrity_suspended');

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, counted, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    'auto_suspended', false,
    coalesce(p_detail, '{}'::jsonb) || jsonb_build_object(
      'alreadyFinal', coalesce(v_final ->> 'alreadyFinal', 'false')::boolean
    )
  );

  return v_final || jsonb_build_object('suspended', true);
end;
$fn$;

/**
 * Claim THE exam session for this attempt (docs/BUILD-SPEC.md §13: "single
 * active exam session per student").
 *
 * A second sign-in, a second tab or a second device claims it; the previous
 * claimant's writes are refused from that moment by `save_response`, and its
 * next heartbeat tells it so. The supersession is recorded, because two people
 * sharing one account is exactly what this exists to catch and an invigilator
 * needs to see it rather than infer it.
 */
create or replace function public.claim_exam_session(
  p_attempt_id uuid,
  p_session_id text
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
  v_previous text;
begin
  if v_actor is null and not app.is_system_caller() then
    raise exception 'claim_exam_session requires an authenticated session' using errcode = '42501';
  end if;

  if p_session_id is null or length(p_session_id) not between 8 and 128 then
    raise exception 'a session id must be 8-128 characters' using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_actor is not null and v_attempt.user_id <> v_actor then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  v_previous := v_attempt.active_session_id;

  if v_previous is not distinct from p_session_id then
    return jsonb_build_object(
      'attemptId', p_attempt_id, 'sessionId', p_session_id,
      'claimed', false, 'superseded', false, 'serverNow', now()
    );
  end if;

  update public.attempts
     set active_session_id  = p_session_id,
         session_claimed_at = now()
   where id = p_attempt_id;

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, counted, session_id, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    case when v_previous is null then 'session_claimed' else 'session_superseded' end,
    false, p_session_id,
    jsonb_build_object('previousSessionId', v_previous)
  );

  if v_previous is not null then
    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    values (
      v_actor, v_attempt.org_id, 'attempt.session_superseded', 'attempt', p_attempt_id,
      jsonb_build_object('previousSessionId', v_previous, 'sessionId', p_session_id)
    );
  end if;

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'sessionId', p_session_id,
    'claimed', true, 'superseded', v_previous is not null,
    'previousSessionId', v_previous, 'serverNow', now()
  );
end;
$fn$;

/**
 * The heartbeat (§6 step 3), now the place that "pulls invigilator changes".
 *
 * It returns the attempt's deadline — which pause, resume and extend all move —
 * its session validity and its integrity standing, and it records presence for
 * the live board. The presence write is the only reason this is no longer a pure
 * read: one indexed single-row UPDATE per candidate per 30s is ~20 writes a
 * second for a 600-seat exam, which is the price of an invigilator being able to
 * see who has dropped off the network.
 */
create or replace function public.attempt_heartbeat(
  p_attempt_id uuid,
  p_session_id text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
  v_owner uuid;
begin
  select a.user_id into v_owner from public.attempts a where a.id = p_attempt_id;
  if v_owner is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_actor is not null and v_owner = v_actor then
    -- Qualified, single row.
    update public.attempts set last_seen_at = now() where id = p_attempt_id;
  elsif not (app.can_watch_attempt(p_attempt_id) or app.is_system_caller()) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  return public.get_attempt_integrity(p_attempt_id, p_session_id);
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 12. The invigilator's actions
--
--     Each one: authorise → check the transition → apply → write
--     invigilator_actions AND audit_log AND (where it matters) an
--     integrity_events row, all in the same transaction. An action that is not
--     recorded did not happen.
-- -----------------------------------------------------------------------------

create or replace function public.pause_attempt(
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
  v_actor   uuid := (select auth.uid());
  v_attempt public.attempts%rowtype;
  v_now     timestamptz := now();
begin
  if not (app.can_invigilate_attempt(p_attempt_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit invigilating this exam' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception 'only an exam in progress can be paused (this one is %)', v_attempt.status
      using errcode = '42501';
  end if;
  if v_attempt.paused_at is not null then
    raise exception 'this exam is already paused' using errcode = '42501';
  end if;

  update public.attempts set paused_at = v_now where id = p_attempt_id;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'pause', coalesce(p_reason, ''), jsonb_build_object('pausedAt', v_now));

  insert into public.integrity_events
    (attempt_id, user_id, schedule_id, org_id, type, counted, detail_jsonb)
  values
    (p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
     'attempt_paused', false, jsonb_build_object('actorId', v_actor, 'reason', coalesce(p_reason, '')));

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (v_actor, v_attempt.org_id, 'attempt.pause', 'attempt', p_attempt_id,
          jsonb_build_object('pausedAt', v_now, 'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'paused', true, 'pausedAt', v_now,
    'deadlineAt', v_attempt.deadline_at, 'serverNow', v_now
  );
end;
$fn$;

/**
 * RESUME — and give the paused seconds back.
 *
 * The new deadline is `deadline_at + (now - paused_at)`, computed in Postgres
 * from Postgres's clock, and deliberately NOT clamped to `schedules.closes_at`.
 * A fire alarm at 11:55 does not shorten the paper, and an invigilator with the
 * authority to stop a sitting has the authority to let it finish — which is why
 * the override is recorded three times over rather than prevented.
 */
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

/** EXTEND — add seconds to the deadline. The engine validated the number. */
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

/**
 * REOPEN — the only edge out of a terminal state.
 *
 * Refused once the result has been RELEASED: Pass 4 made release one-way, and
 * reopening a mark a candidate has already been told would contradict it.
 *
 * A HELD result and its grades are DELETED here. Leaving them would be worse
 * than it sounds: the grading sweeper's backlog query is "finalised attempts
 * with no `results` row", so a stale row would make the re-submitted paper
 * invisible to the safety net and the candidate's final mark would silently be
 * the one from before the reopen. The re-grade recomputes everything from the
 * frozen responses anyway, so nothing is lost.
 */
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
  if v_attempt.status not in ('SUBMITTED', 'AUTO_SUBMITTED') then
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
         -- A reopen hands the paper back: the candidate's browser must claim a
         -- fresh session before it can write again.
         active_session_id = null,
         reopened_count    = reopened_count + 1
   where id = p_attempt_id
     and status in ('SUBMITTED', 'AUTO_SUBMITTED');

  if not found then
    raise exception 'attempt could not be reopened (it changed concurrently)'
      using errcode = '40001';
  end if;

  -- Held marks only; a released one was refused above.
  delete from public.results r where r.attempt_id = p_attempt_id;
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
          jsonb_build_object('status', v_attempt.status, 'submitReason', v_attempt.submit_reason,
                             'submittedAt', v_attempt.submitted_at),
          jsonb_build_object('status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
                             'allowanceSec', p_allowance_sec, 'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
    'graceSec', v_attempt.grace_sec, 'allowanceSec', p_allowance_sec, 'serverNow', v_now
  );
end;
$fn$;

/**
 * UNLOCK — clear a candidate's login lock (docs/BUILD-SPEC.md §13).
 *
 * The counterpart to the throttle: an invigilator standing at the machine can
 * let a candidate back in immediately rather than the room waiting out a
 * backoff. Clears every (account, ip) bucket for that account by default, or one
 * address when the invigilator knows which machine.
 */
create or replace function public.unlock_login(
  p_user_id uuid,
  p_ip      text default null,
  p_reason  text default ''
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor   uuid := (select auth.uid());
  v_email   text;
  v_org     uuid;
  v_cleared integer := 0;
begin
  if not (app.can_unlock_account(p_user_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit unlocking this account' using errcode = '42501';
  end if;

  select u.email, p.org_id into v_email, v_org
  from auth.users u
  join public.profiles p on p.id = u.id
  where u.id = p_user_id;

  if v_email is null then
    raise exception 'account not found' using errcode = 'P0002';
  end if;

  update public.login_attempts
     set failures     = 0,
         locked_until = null,
         unlocked_at  = now(),
         unlocked_by  = v_actor
   where account_key = lower(btrim(v_email))
     and (p_ip is null or ip_key = lower(btrim(p_ip)));

  get diagnostics v_cleared = row_count;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (null, null, v_org, v_actor, p_user_id, 'unlock', coalesce(p_reason, ''),
     jsonb_build_object('ip', p_ip, 'bucketsCleared', v_cleared));

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (v_actor, v_org, 'auth.unlock', 'profile', p_user_id,
          jsonb_build_object('ip', p_ip, 'bucketsCleared', v_cleared,
                             'reason', coalesce(p_reason, '')));

  return jsonb_build_object('userId', p_user_id, 'bucketsCleared', v_cleared, 'serverNow', now());
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 13. The live board
-- -----------------------------------------------------------------------------

/**
 * One row per attempt on a schedule: who, where they are, how far they have got,
 * and what their integrity standing is.
 *
 * SECURITY DEFINER because it reads `profiles` across the cohort and joins
 * `exam_versions`, neither of which an invigilator reaches directly. Presence is
 * NOT computed here — `last_seen_at` goes out raw and lib/engine turns it into
 * online/slow/stale, so "two missed heartbeats is a lost candidate" is a tested
 * rule rather than a number buried in SQL.
 */
create or replace function public.schedule_live_view(p_schedule_id uuid)
returns table (
  attempt_id       uuid,
  user_id          uuid,
  full_name        text,
  email            text,
  status           text,
  paused           boolean,
  paused_total_sec integer,
  started_at       timestamptz,
  deadline_at      timestamptz,
  submitted_at     timestamptz,
  submit_reason    text,
  last_seen_at     timestamptz,
  total_items      integer,
  answered         integer,
  flagged          integer,
  counted_events   integer,
  last_event_type  text,
  last_event_at    timestamptz,
  reopened_count   integer,
  has_session      boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if not (app.can_invigilate_schedule(p_schedule_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit invigilating this exam' using errcode = '42501';
  end if;

  -- Every text column is cast EXPLICITLY. `auth.users.email` is a
  -- `character varying`, not `text`, and a RETURNS TABLE column list is matched
  -- by type, not by assignment cast — so without this the function fails at
  -- runtime with "structure of query does not match function result type",
  -- which names neither the column nor the reason.
  return query
  select
    a.id,
    a.user_id,
    coalesce(p.full_name, '')::text,
    coalesce(u.email, '')::text,
    a.status::text,
    a.paused_at is not null,
    a.paused_total_sec::integer,
    a.started_at,
    a.deadline_at,
    a.submitted_at,
    a.submit_reason::text,
    a.last_seen_at,
    a.total_items::integer,
    coalesce(r.answered, 0)::integer,
    coalesce(r.flagged, 0)::integer,
    coalesce(e.counted, 0)::integer,
    e.last_type::text,
    e.last_at,
    a.reopened_count::integer,
    a.active_session_id is not null
  from public.attempts a
  left join public.profiles p on p.id = a.user_id
  left join auth.users u on u.id = a.user_id
  left join lateral (
    select
      count(*) filter (where resp.value_jsonb is not null) as answered,
      count(*) filter (where resp.flagged)                 as flagged
    from public.responses resp
    where resp.attempt_id = a.id
  ) r on true
  left join lateral (
    select
      count(*) filter (where ev.counted) as counted,
      (select ev2.type from public.integrity_events ev2
        where ev2.attempt_id = a.id order by ev2.id desc limit 1) as last_type,
      max(ev.server_ts)                  as last_at
    from public.integrity_events ev
    where ev.attempt_id = a.id
  ) e on true
  where a.schedule_id = p_schedule_id
  order by coalesce(p.full_name, ''), a.id;
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 14. Login throttle — service role only
--
--     The policy NUMBERS (free attempts, backoff curve, cap, quiet period) live
--     in lib/engine/integrity/throttle.ts and are unit-tested there. These three
--     functions store, increment and clear a counter; they decide nothing.
-- -----------------------------------------------------------------------------

create or replace function public.login_throttle_state(
  p_account_key text,
  p_ip_key      text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_row public.login_attempts%rowtype;
begin
  if not app.is_system_caller() then
    raise exception 'login throttling is a server-side concern' using errcode = '42501';
  end if;

  select * into v_row from public.login_attempts l
  where l.account_key = p_account_key and l.ip_key = p_ip_key;

  return jsonb_build_object(
    'failures',      coalesce(v_row.failures, 0),
    'lockedUntil',   v_row.locked_until,
    'lastFailureAt', v_row.last_failure_at,
    'serverNow',     now()
  );
end;
$fn$;

/**
 * Record a failure and apply the lock the ENGINE computed.
 *
 * `p_lock_sec` is handed in rather than derived here, for the same reason
 * `start_attempt` is handed an allowance: the curve is a policy, policies belong
 * in lib/engine where they are tested, and a second implementation in SQL would
 * be a second thing to keep in step.
 */
create or replace function public.login_throttle_fail(
  p_account_key text,
  p_ip_key      text,
  p_lock_sec    integer default 0,
  p_reset_count boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_row public.login_attempts%rowtype;
begin
  if not app.is_system_caller() then
    raise exception 'login throttling is a server-side concern' using errcode = '42501';
  end if;

  insert into public.login_attempts (account_key, ip_key, failures, locked_until)
  values (
    p_account_key, p_ip_key, 1,
    case when coalesce(p_lock_sec, 0) > 0 then now() + make_interval(secs => p_lock_sec) end
  )
  on conflict (account_key, ip_key) do update
    set failures = case when p_reset_count then 1 else public.login_attempts.failures + 1 end,
        last_failure_at = now(),
        first_failure_at = case when p_reset_count then now()
                                else public.login_attempts.first_failure_at end,
        locked_until = case when coalesce(p_lock_sec, 0) > 0
                            then now() + make_interval(secs => p_lock_sec)
                            else public.login_attempts.locked_until end,
        unlocked_at = null,
        unlocked_by = null
  returning * into v_row;

  return jsonb_build_object(
    'failures', v_row.failures, 'lockedUntil', v_row.locked_until, 'serverNow', now()
  );
end;
$fn$;

/** A successful sign-in clears the bucket. Qualified, as every DML here is. */
create or replace function public.login_throttle_reset(
  p_account_key text,
  p_ip_key      text
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'login throttling is a server-side concern' using errcode = '42501';
  end if;

  delete from public.login_attempts l
  where l.account_key = p_account_key and l.ip_key = p_ip_key;
end;
$fn$;

/**
 * Record that a lock was applied, for the audit trail.
 *
 * Separate from `login_throttle_fail` because a failed login has no session and
 * `record_audit_event()` requires one. This writes the row directly, with a null
 * actor, which is the honest record: nobody was signed in.
 */
create or replace function public.record_login_lock(
  p_account_key text,
  p_ip_key      text,
  p_lock_sec    integer
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'login throttling is a server-side concern' using errcode = '42501';
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    null, null, 'auth.login_locked', 'session', null,
    jsonb_build_object('accountKey', p_account_key, 'ipKey', p_ip_key, 'lockSec', p_lock_sec)
  );
end;
$fn$;

-- =============================================================================
-- 15. GRANTS — every new function, revoked from the defaults and then granted
--
-- Supabase ships
--
--   alter default privileges in schema public
--     grant all on functions to postgres, anon, authenticated, service_role;
--
-- so every function above was granted to `anon` and `authenticated` BY NAME the
-- moment it was created, and a `revoke … from public` would not touch those
-- grants (migration 0007 §17 is the full story). Each line below is therefore
-- load-bearing, not decoration.
--
-- NO NEW ANONYMOUS-CALLABLE SURFACE. Every function in this migration requires
-- either a session or the service role.
-- =============================================================================

-- TWO revokes are needed per function, and both matter:
--
--   * `from public` removes the SQL-standard implicit EXECUTE grant that every
--     new function carries for the PUBLIC pseudo-role;
--   * `from anon, authenticated` removes the NAMED grants that Supabase's
--     default privileges hand out on creation.
--
-- Doing only the second leaves PUBLIC's grant intact, so `anon` can still call
-- the function through PUBLIC — which is how this migration first shipped, and
-- what `select count(*) … has_function_privilege('anon', …)` caught. Doing only
-- the first was Pass 3's mistake (migration 0007 §17 is the full story). Both,
-- every time.

-- (a) Service-role only: the server's own decisions and the throttle counter.
revoke all on function public.suspend_attempt(uuid, jsonb)                      from public, anon, authenticated;
revoke all on function public.login_throttle_state(text, text)                  from public, anon, authenticated;
revoke all on function public.login_throttle_fail(text, text, integer, boolean) from public, anon, authenticated;
revoke all on function public.login_throttle_reset(text, text)                  from public, anon, authenticated;
revoke all on function public.record_login_lock(text, text, integer)            from public, anon, authenticated;
grant execute on function public.suspend_attempt(uuid, jsonb)                      to service_role;
grant execute on function public.login_throttle_state(text, text)                  to service_role;
grant execute on function public.login_throttle_fail(text, text, integer, boolean) to service_role;
grant execute on function public.login_throttle_reset(text, text)                  to service_role;
grant execute on function public.record_login_lock(text, text, integer)            to service_role;

-- (b) Session required. anon may call nothing.
revoke all on function public.get_attempt_integrity(uuid, text)               from public, anon;
revoke all on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text) from public, anon;
revoke all on function public.claim_exam_session(uuid, text)                  from public, anon;
revoke all on function public.attempt_heartbeat(uuid, text)                   from public, anon;
revoke all on function public.pause_attempt(uuid, text)                       from public, anon;
revoke all on function public.resume_attempt(uuid, text)                      from public, anon;
revoke all on function public.extend_attempt(uuid, integer, text)             from public, anon;
revoke all on function public.reopen_attempt(uuid, integer, text)             from public, anon;
revoke all on function public.unlock_login(uuid, text, text)                  from public, anon;
revoke all on function public.schedule_live_view(uuid)                        from public, anon;
grant execute on function public.get_attempt_integrity(uuid, text)            to authenticated, service_role;
grant execute on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text) to authenticated, service_role;
grant execute on function public.claim_exam_session(uuid, text)               to authenticated, service_role;
grant execute on function public.attempt_heartbeat(uuid, text)                to authenticated, service_role;
grant execute on function public.pause_attempt(uuid, text)                    to authenticated, service_role;
grant execute on function public.resume_attempt(uuid, text)                   to authenticated, service_role;
grant execute on function public.extend_attempt(uuid, integer, text)          to authenticated, service_role;
grant execute on function public.reopen_attempt(uuid, integer, text)          to authenticated, service_role;
grant execute on function public.unlock_login(uuid, text, text)               to authenticated, service_role;
grant execute on function public.schedule_live_view(uuid)                     to authenticated, service_role;

-- (c) save_response was DROPPED and recreated with an extra parameter, so it is
--     a brand-new object with brand-new default grants: the 0007 hardening does
--     not carry over and is re-applied here. finalize_attempt and due_attempts
--     kept their signatures, and `create or replace` leaves grants alone, so
--     their 0007 revokes are still in force — repeated anyway, because `revoke`
--     is idempotent and a reader should not have to open another migration to
--     know who can call them.
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  from public, anon;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  to authenticated, service_role;
revoke all on function public.finalize_attempt(uuid, text) from public, anon;
revoke all on function public.due_attempts(integer)        from public, anon, authenticated;
