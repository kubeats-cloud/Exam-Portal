-- =============================================================================
-- 0012_proctoring_identity.down.sql — reverses Pass 9
--
-- Restores the Pass 7 shape of `media_assets` (content-addressed per org, no
-- kind/bucket/attempt), the Pass 8 shape of `integrity_events.type` and
-- `invigilator_actions.action`, and the 0005/0008 bodies of the two functions
-- 0012 re-emitted.
--
-- ## What this rollback refuses to do
--
-- **Narrow `media_assets` while a capture row exists.** Restoring
-- `unique (org_id, sha256)` over a table containing candidate photographs is the
-- disclosure §2 of the forward migration exists to prevent, and dropping the
-- `kind` column would turn every capture into a question figure sitting in the
-- wrong bucket with nothing to say otherwise. It fails, saying how to clear them
-- first — with the purge function, which destroys the bytes as well as the rows.
--
-- ## What it deliberately leaves behind
--
-- The `proctor-captures` BUCKET and any objects in it. A rollback is a schema
-- operation; silently destroying a candidate's photographs because somebody
-- reverted a migration would be the one irreversible thing in this file. Drain
-- the captures first (the pre-flight insists) and the bucket is then empty, and
-- harmless.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight — refuse with an explanation rather than a constraint violation
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_captures integer;
  v_identity integer;
  v_queued   integer;
begin
  select count(*) into v_captures from public.media_assets m where m.kind <> 'question';

  if v_captures > 0 then
    raise exception
      '% proctoring capture(s) are still stored. Rolling back would restore content '
      'addressing over candidate photographs (a cross-candidate disclosure) and leave the '
      'bytes unreferenced in the bucket. Destroy them first, which also destroys the files: '
      'select public.purge_attempt_captures(attempt_id, ''rollback'') from (select distinct '
      'attempt_id from public.media_assets where kind <> ''question'') t;', v_captures
      using errcode = '23514';
  end if;

  select count(*) into v_queued
  from public.storage_purge_queue q where q.purged_at is null;

  if v_queued > 0 then
    raise exception
      '% storage object(s) are queued for destruction and have not been destroyed yet. Let the '
      'worker drain the queue first, or the files are orphaned in the bucket permanently '
      '(select * from public.storage_purge_queue where purged_at is null).', v_queued
      using errcode = '23514';
  end if;

  select count(*) into v_identity from public.attempt_identity;
  if v_identity > 0 then
    raise notice
      'dropping % identity-check record(s). Their photographs are already gone (the check '
      'above), so what is lost is the record that a check happened — keep an export if an '
      'appeal might need it.', v_identity;
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. The Pass 9 RPCs
-- -----------------------------------------------------------------------------
drop function if exists public.complete_storage_purge(bigint[], text);
drop function if exists public.claim_storage_purge(integer);
drop function if exists public.purge_expired_captures(integer, integer);
drop function if exists public.purge_attempt_captures(uuid, text);
drop function if exists public.bypass_identity_check(uuid, text);
drop function if exists public.verify_attempt_identity(uuid, text, text);
drop function if exists public.schedule_delivery_policy(uuid);
drop function if exists public.capture_storage_key(uuid);
drop function if exists public.get_attempt_captures(uuid, integer, integer);
drop function if exists public.record_proctor_snapshot(uuid, text, text, bigint, text, text, integer, integer, timestamptz, jsonb);
drop function if exists public.attach_identity_capture(uuid, text, text, text, bigint, text, text);
drop function if exists public.record_identity_consent(uuid, text, text);

-- -----------------------------------------------------------------------------
-- 3. start_attempt — back to the 0005 body (no identity gate)
--
--    NEEDS_MANUAL is kept in the already-submitted branch: Pass 8 added that
--    status and 0012 is where the message was corrected, so removing it here
--    would reintroduce a defect that belongs to neither migration. Rolling back
--    0011 is what removes the status itself.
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

revoke all on function public.start_attempt(uuid, integer) from public, anon;
grant execute on function public.start_attempt(uuid, integer) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. record_integrity_event — back to the 0008 refusal list
-- -----------------------------------------------------------------------------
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

  if not v_system and p_type in (
    'session_claimed', 'session_superseded', 'auto_suspended',
    'attempt_paused', 'attempt_resumed', 'attempt_extended', 'attempt_reopened',
    'login_locked', 'login_unlocked'
  ) then
    raise exception 'integrity event type "%" is written by the server only', p_type
      using errcode = '42501';
  end if;

  if p_countable then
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
    'sessionValid',  (
      v_attempt.active_session_id is null
      or p_session_id is null
      or p_session_id = v_attempt.active_session_id
    )
  );
end;
$fn$;

revoke all on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text)
  from public, anon;
grant execute on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. The event and action vocabularies
-- -----------------------------------------------------------------------------
alter table public.integrity_events
  drop constraint if exists integrity_events_type_check;
alter table public.integrity_events
  add constraint integrity_events_type_check
  check (type in (
    'visibility_hidden', 'window_blur', 'fullscreen_exit',
    'fullscreen_entered', 'copy_blocked', 'paste_blocked', 'context_menu_blocked',
    'session_claimed', 'session_superseded', 'auto_suspended',
    'attempt_paused', 'attempt_resumed', 'attempt_extended', 'attempt_reopened',
    'login_locked', 'login_unlocked'
  ));

alter table public.invigilator_actions
  drop constraint if exists invigilator_actions_action_check;
alter table public.invigilator_actions
  add constraint invigilator_actions_action_check
  check (action in ('pause', 'resume', 'extend', 'reopen', 'unlock'));

-- -----------------------------------------------------------------------------
-- 6. attempt_identity and the tombstone queue
-- -----------------------------------------------------------------------------
drop trigger if exists attempt_identity_guard on public.attempt_identity;
drop trigger if exists attempt_identity_set_updated_at on public.attempt_identity;
drop function if exists app.guard_attempt_identity();
drop table if exists public.attempt_identity;

drop trigger if exists media_assets_queue_purge on public.media_assets;
drop function if exists app.queue_storage_purge();
drop table if exists public.storage_purge_queue;

-- -----------------------------------------------------------------------------
-- 7. The Pass 9 predicates
-- -----------------------------------------------------------------------------
drop function if exists app.identity_gate_satisfied(uuid);
drop function if exists app.attempt_identity_required(uuid);
drop function if exists app.attempt_proctoring(uuid);
drop function if exists app.can_view_captures(uuid);

-- -----------------------------------------------------------------------------
-- 8. media_assets — back to the Pass 7 shape
-- -----------------------------------------------------------------------------
drop index if exists public.media_assets_capture_age_idx;
drop index if exists public.media_assets_attempt_idx;
drop index if exists public.media_assets_question_sha_idx;

/**
 * The policies go FIRST.
 *
 * Every one of them now references `kind`, so Postgres refuses to drop the
 * column while they stand ("other objects depend on it"). They are recreated in
 * their Pass 7 form below, once the column is gone.
 */
drop policy if exists media_assets_select on public.media_assets;
drop policy if exists media_assets_insert on public.media_assets;
drop policy if exists media_assets_update on public.media_assets;
drop policy if exists media_assets_delete on public.media_assets;

alter table public.media_assets drop constraint if exists media_assets_capture_mime;
alter table public.media_assets drop constraint if exists media_assets_kind_shape;
alter table public.media_assets drop constraint if exists media_assets_bucket_check;
alter table public.media_assets drop constraint if exists media_assets_kind_check;

alter table public.media_assets drop column if exists client_ts;
alter table public.media_assets drop column if exists attempt_id;
alter table public.media_assets drop column if exists bucket;
alter table public.media_assets drop column if exists kind;

-- The pre-flight guarantees nothing but question figures remain, so restoring
-- the table-level uniqueness cannot fail on a candidate photograph.
alter table public.media_assets
  add constraint media_assets_org_id_sha256_key unique (org_id, sha256);

-- The Pass 7 immutability trigger, without the Pass 9 columns.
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

-- The Pass 7 policies (0010 §2), which knew nothing of `kind`. The `drop`s above
-- have already removed the Pass 9 versions; these `if exists` guards only make a
-- re-run of this file a no-op rather than an error.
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

drop policy if exists media_assets_delete on public.media_assets;
create policy media_assets_delete on public.media_assets
  for delete to authenticated
  using (
    org_id = app.current_org_id()
    and app.is_org_admin(org_id)
    and not app.media_asset_in_use(id)
  );

-- The 0002 insert/update policies, restored verbatim.
drop policy if exists media_assets_insert on public.media_assets;
create policy media_assets_insert on public.media_assets
  for insert to authenticated
  with check (org_id = app.current_org_id() and app.is_authoring_role());

drop policy if exists media_assets_update on public.media_assets;
create policy media_assets_update on public.media_assets
  for update to authenticated
  using (org_id = app.current_org_id() and app.is_authoring_role())
  with check (org_id = app.current_org_id() and app.is_authoring_role());

comment on table public.media_assets is
  'Images attached to questions (BUILD-SPEC §4). Content-addressed per org by sha256, so the '
  'same picture is stored once; alt_text is required by constraint. The bytes live in the '
  'private question-media Storage bucket, which no session can reach.';

-- The proctor-captures bucket is left in place deliberately; see the header.
