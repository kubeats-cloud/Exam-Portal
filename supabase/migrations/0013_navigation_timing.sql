-- =============================================================================
-- 0013_navigation_timing.sql — Pass 10 (Navigation & timing modes)
--
-- docs/BUILD-SPEC.md §14: "per-section timing, linear and sectional-lock
-- ExamMode strategies". Pass 2 stored `settings_jsonb.navigation` and
-- `settings_jsonb.timing` and validated them at publish; NOTHING enforced them
-- at delivery, so every exam has run as free navigation on one clock whatever
-- its author chose. This migration is the enforcement.
--
-- Four things happen here:
--
--   1. **`attempt_sections`** — the server's record of each section WITHIN one
--      attempt: when the candidate entered it, when its own clock runs out, and
--      whether it is locked. A candidate may read their own rows and can write
--      none of them, exactly as with `attempts`: the transitions go through
--      SECURITY DEFINER functions that check ownership explicitly.
--   2. **The section clock**, derived the way the exam clock has been derived
--      since Pass 3: the allowance is `duration x multiplier`, both instants come
--      from ONE `now()` inside the database, and the deadline is CLAMPED to the
--      attempt's own deadline. A section cannot outlive the paper.
--   3. **The write gate.** `save_response()` is re-emitted with two new
--      refusals — a locked or time-expired section, and a linear paper's closed
--      answer — and a TRIGGER rejects the same writes, so a client that never
--      asked the service is refused by Postgres. This is the Pass 3 "enforced in
--      the service AND in the database" discipline applied to sections.
--   4. **Expiry without a client.** `due_sections()` and `lock_due_sections()`
--      are the database half of the per-section lock: the delayed BullMQ job is
--      the precise path and the worker's sweeper is the safety net, exactly as
--      for the global auto-submit. A section locks on time whether the candidate
--      is idle, offline, or has closed the laptop.
--
-- ## What a mode MEANS here
--
--   free        the Pass 3 behaviour. No section rows are materialised at all
--               (see `app.needs_section_state`), so a plain MCQ paper pays
--               nothing for this pass.
--   linear      a question that holds an answer cannot be rewritten once a LATER
--               question holds one. Derived from `responses` alone — see
--               `save_response()` for why `visited` cannot be used.
--   sectional   sections are attempted in order; leaving one locks it unless the
--               author allowed re-entry.
--   timing      'exam' = one clock (the Pass 3 deadline). 'section' = a clock per
--               section from `sections.duration_sec`, and the exam does not end
--               when one runs out — that section locks and the candidate moves on.
--
-- ## Restating an engine rule in SQL
--
-- `app.attempt_mode()` restates `resolveExamMode()` and
-- `app.section_allowance_sec()` restates `sectionAllowanceSec()`, as Pass 9's
-- `app.identity_gate_satisfied()` restates `identityGate()`. The engine remains
-- the policy of record; the database has to know these two things because it is
-- the only party present when a section expires with nobody watching.
-- tests/integration/navigation-timing.test.ts asserts the two agree.
--
-- Rollback: supabase/migrations/rollback/0013_navigation_timing.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. attempt_sections — per-attempt section state
-- -----------------------------------------------------------------------------
create table public.attempt_sections (
  id              uuid primary key default gen_random_uuid(),
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  /**
   * The authored section this came from.
   *
   * `on delete set null` matches `attempt_items.section_id`: an exam version can
   * be deleted long after a sitting, and the record of how a candidate moved
   * through their paper must survive it. `ord` and `title` are snapshotted for
   * exactly that reason, and `ord` is what orders the sections afterwards.
   */
  section_id      uuid references public.sections (id) on delete set null,
  ord             integer not null check (ord >= 0),
  title           text not null default '',
  /**
   * This section's own clock, snapshotted from `sections.duration_sec`.
   *
   * Null means the section has no clock of its own, which is every section of an
   * exam-timed paper. A section with no clock never expires; only the attempt's
   * own deadline ends it.
   */
  duration_sec    integer check (duration_sec is null or (duration_sec > 0 and duration_sec <= 86400)),
  started_at      timestamptz,
  deadline_at     timestamptz,
  locked_at       timestamptz,
  lock_reason     text check (lock_reason in ('expired', 'submitted', 'advanced')),
  /** How many times the candidate has opened it. Re-entry is visible, not inferred. */
  entered_count   integer not null default 0 check (entered_count >= 0),
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (attempt_id, ord),
  -- A locked section must say why, and an unlocked one must not pretend to.
  constraint attempt_sections_lock_shape check (
    (locked_at is null and lock_reason is null)
    or (locked_at is not null and lock_reason is not null)
  ),
  -- A deadline without a start is a clock that began nowhere.
  constraint attempt_sections_clock_shape check (
    deadline_at is null or started_at is not null
  )
);

comment on table public.attempt_sections is
  'Per-attempt section state: entry, the section clock, and the lock. Written only by enter/finish/lock functions.';
comment on column public.attempt_sections.deadline_at is
  'Server-computed as least(started_at + duration x multiplier, attempts.deadline_at). Never sent by a client.';

-- One row per authored section per attempt, where the section still exists.
create unique index attempt_sections_unique_section_idx
  on public.attempt_sections (attempt_id, section_id)
  where section_id is not null;

create index attempt_sections_attempt_idx on public.attempt_sections (attempt_id, ord);

/**
 * The sweeper's index.
 *
 * Partial on exactly the rows `due_sections()` looks at — open sections with a
 * running clock — so the safety net costs an index scan over the sections
 * currently being sat rather than over every section of every sitting ever.
 */
create index attempt_sections_due_idx
  on public.attempt_sections (deadline_at)
  where locked_at is null and deadline_at is not null;

-- -----------------------------------------------------------------------------
-- 2. updated_at
-- -----------------------------------------------------------------------------
create trigger attempt_sections_set_updated_at
  before update on public.attempt_sections
  for each row execute function app.set_updated_at();

-- -----------------------------------------------------------------------------
-- 3. Grants and RLS
--
--    A candidate READS their own section state and writes none of it, exactly as
--    with `attempts`. Every transition is a SECURITY DEFINER function with an
--    explicit ownership check.
-- -----------------------------------------------------------------------------
revoke all on public.attempt_sections from anon, authenticated;
grant select on public.attempt_sections to authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. `lock_due_sections()`
-- and the per-section sweeper write these rows. See migration 0021.
grant select, insert, update, delete on public.attempt_sections to service_role;

alter table public.attempt_sections enable row level security;

create policy attempt_sections_select_own on public.attempt_sections
  for select to authenticated
  using (app.owns_attempt(attempt_id));

create policy attempt_sections_select_staff on public.attempt_sections
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

-- -----------------------------------------------------------------------------
-- 4. app predicates — the engine's rules, restated where Postgres needs them
-- -----------------------------------------------------------------------------

/**
 * `resolveExamMode()` in SQL.
 *
 * Forgiving in exactly the same way, and for the same reason: a version
 * published in Pass 2 carries whatever Pass 2 wrote, and absence or nonsense
 * must resolve to the Pass 3 behaviour — free navigation on one clock — rather
 * than raise. Both input vocabularies are accepted ('global'/'per_section' as
 * well as 'exam'/'section') because a hand-written or imported row may carry
 * either; `lib/contracts` normalises everything that arrives over HTTP.
 *
 * `allowBackward` is forced off under linear and `allowSectionReentry` off
 * outside sectional, as the engine does: each is the definition of its mode
 * rather than an option within it, and a frozen row must not be able to deliver
 * as a contradiction.
 */
create or replace function app.attempt_mode(p_attempt_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $fn$
  with raw as (
    select
      case
        when lower(coalesce(v.settings_jsonb -> 'navigation' ->> 'mode', '')) in ('linear', 'forward_only')
          then 'linear'
        when lower(coalesce(v.settings_jsonb -> 'navigation' ->> 'mode', '')) in ('sectional', 'section_locked')
          then 'sectional'
        else 'free'
      end as navigation,
      case
        when lower(coalesce(v.settings_jsonb -> 'timing' ->> 'mode', '')) in ('section', 'per_section', 'sectional')
          then 'section'
        else 'exam'
      end as timing,
      /**
       * Read, never CAST.
       *
       * `(x ->> 'allowBackward')::boolean` raises on anything that is not a
       * boolean literal, and this function sits on the delivery path: a
       * hand-edited or imported row carrying `"yes"` would take the exam down
       * rather than be ignored. Pass 7's rule — a function the system depends on
       * must be cast-free — applied here rather than discovered on exam day.
       */
      lower(coalesce(v.settings_jsonb -> 'navigation' ->> 'allowBackward', '')) not in ('false', 'f', '0', 'no')
        as allow_backward,
      lower(coalesce(v.settings_jsonb -> 'navigation' ->> 'allowSectionReentry', '')) in ('true', 't', '1', 'yes')
        as allow_reentry
    from public.attempts a
    join public.exam_versions v on v.id = a.exam_version_id
    where a.id = p_attempt_id
  )
  select coalesce(
    (
      select jsonb_build_object(
        'navigation', r.navigation,
        'timing', r.timing,
        'allowBackward', case when r.navigation = 'linear' then false else r.allow_backward end,
        'allowSectionReentry', case when r.navigation = 'sectional' then r.allow_reentry else false end
      )
      from raw r
    ),
    jsonb_build_object(
      'navigation', 'free', 'timing', 'exam',
      'allowBackward', true, 'allowSectionReentry', false
    )
  );
$fn$;

/** True when this mode needs per-attempt section rows at all. */
create or replace function app.needs_section_state(p_mode jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $fn$
  select coalesce(p_mode ->> 'timing', 'exam') = 'section'
      or coalesce(p_mode ->> 'navigation', 'free') = 'sectional';
$fn$;

/**
 * `sectionAllowanceSec()` in SQL: duration x multiplier, floored.
 *
 * The database needs this because it is the only party present when a section
 * clock has to START with no client involved — `start_attempt()` opening the
 * first section, and `finish_attempt_section()` advancing to the next. Passing
 * an allowance in, the way Pass 3 passes the exam allowance, cannot serve those
 * paths. The engine remains the policy of record and the integration suite
 * asserts the two produce the same number.
 */
create or replace function app.section_allowance_sec(
  p_duration_sec integer,
  p_multiplier   numeric
)
returns integer
language sql
immutable
set search_path = ''
as $fn$
  select case
    when p_duration_sec is null or p_duration_sec <= 0 then null
    else greatest(1, floor(p_duration_sec * coalesce(p_multiplier, 1))::integer)
  end;
$fn$;

/**
 * `isAnsweredValue()` in SQL — does this stored value count as an answer?
 *
 * Needed because LINEAR navigation closes a question once it has been answered,
 * and the server decides that from `responses` rather than from anything a
 * client asserts. Shape for shape with lib/engine/attempt/answered.ts, including
 * the cleared forms: `{"selectedOptionId": null}` and a `pairs` array whose
 * every `targetId` is null are deliberate CLEARINGS that the save path records,
 * and both must read as unanswered — otherwise clearing a question under linear
 * navigation would lock it with nothing in it.
 */
create or replace function app.response_is_answered(p_value jsonb)
returns boolean
language sql
immutable
set search_path = ''
as $fn$
  select case
    when p_value is null or p_value = 'null'::jsonb or jsonb_typeof(p_value) <> 'object' then false
    when p_value ? 'selectedOptionId' then
      coalesce(btrim(coalesce(p_value ->> 'selectedOptionId', '')) <> '', false)
    when p_value ? 'selectedOptionIds' then
      exists (
        select 1 from jsonb_array_elements_text(
          case when jsonb_typeof(p_value -> 'selectedOptionIds') = 'array'
               then p_value -> 'selectedOptionIds' else '[]'::jsonb end
        ) as t(id)
        where btrim(coalesce(t.id, '')) <> ''
      )
    when p_value ? 'value' then
      coalesce(btrim(coalesce(p_value ->> 'value', '')) <> '', false)
    when p_value ? 'pairs' then
      exists (
        select 1 from jsonb_array_elements(
          case when jsonb_typeof(p_value -> 'pairs') = 'array'
               then p_value -> 'pairs' else '[]'::jsonb end
        ) as t(pair)
        where btrim(coalesce(t.pair ->> 'targetId', '')) <> ''
      )
    when p_value ? 'order' then
      jsonb_typeof(p_value -> 'order') = 'array'
        and jsonb_array_length(p_value -> 'order') > 0
    when p_value ? 'text' then
      coalesce(btrim(coalesce(p_value ->> 'text', '')) <> '', false)
    when p_value ? 'artifactIds' then
      jsonb_typeof(p_value -> 'artifactIds') = 'array'
        and jsonb_array_length(p_value -> 'artifactIds') > 0
    else false
  end;
$fn$;

/**
 * May a response in this section still be written?
 *
 * TIME is what closes a section; the lock row is the server's record of having
 * noticed. So an expired-but-unlocked section refuses writes exactly as a locked
 * one does — the delayed job may not have fired, Redis may be down, or the
 * candidate may have been offline for the whole of it. Grace is the attempt's
 * own, so a save that left the browser just before the section deadline still
 * lands, for the same reason the exam deadline has grace.
 *
 * A section with no row, or no clock, accepts writes: that is every exam
 * published before this pass.
 */
create or replace function app.attempt_section_writable(
  p_attempt_id uuid,
  p_section_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select not exists (
    select 1
    from public.attempt_sections s
    join public.attempts a on a.id = s.attempt_id
    where s.attempt_id = p_attempt_id
      and s.section_id = p_section_id
      and (
        s.locked_at is not null
        or (
          s.deadline_at is not null
          and now() > s.deadline_at + make_interval(secs => a.grace_sec)
        )
      )
  );
$fn$;

revoke all on function app.attempt_mode(uuid)                      from public, anon;
revoke all on function app.needs_section_state(jsonb)              from public, anon;
revoke all on function app.section_allowance_sec(integer, numeric)  from public, anon;
revoke all on function app.response_is_answered(jsonb)             from public, anon;
revoke all on function app.attempt_section_writable(uuid, uuid)    from public, anon;

grant execute on function app.attempt_mode(uuid)                     to authenticated, service_role;
grant execute on function app.needs_section_state(jsonb)             to authenticated, service_role;
grant execute on function app.section_allowance_sec(integer, numeric) to authenticated, service_role;
grant execute on function app.response_is_answered(jsonb)            to authenticated, service_role;
grant execute on function app.attempt_section_writable(uuid, uuid)   to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. Internal writers — in `app`, so PostgREST cannot reach them at all
--
--    These do no authorisation of their own: every caller is a SECURITY DEFINER
--    function in `public` that has already established who is asking. They are
--    granted to NOBODY, which is what keeps that true — a function in `app` with
--    no grant is reachable only from inside another function owned by the same
--    role.
-- -----------------------------------------------------------------------------

/**
 * Materialise this attempt's section rows from its items.
 *
 * Idempotent, and FAIL-SOFT in the Pass 3 sense: "never fail a start because
 * pre-create did not run". The pre-create path writes these rows, and this
 * rebuilds them for an attempt created before this migration, or by a build that
 * raced it. The title and duration are snapshotted from `sections` where it
 * still exists, because a candidate cannot read that table and a deleted exam
 * version must not erase the record of how its sitting ran.
 */
create or replace function app.ensure_attempt_sections(p_attempt_id uuid)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_inserted integer := 0;
begin
  insert into public.attempt_sections (attempt_id, section_id, ord, title, duration_sec)
  select
    p_attempt_id,
    ai.section_id,
    coalesce(s.ord, 0),
    coalesce(s.title, ''),
    s.duration_sec
  from (
    select distinct ai.section_id
    from public.attempt_items ai
    where ai.attempt_id = p_attempt_id and ai.section_id is not null
  ) ai
  left join public.sections s on s.id = ai.section_id
  on conflict do nothing;

  get diagnostics v_inserted = row_count;
  return v_inserted;
end;
$fn$;

/**
 * Open one section: record the entry and, if it has a clock, start it.
 *
 * `started_at` is only ever set ONCE. Re-entering a section under
 * `allowSectionReentry` does not restart its clock — it is the section's time
 * limit, not a per-visit allowance, and restarting it would turn re-entry into
 * unlimited time.
 *
 * The deadline is `least(now + duration x multiplier, attempts.deadline_at)`,
 * both instants from the one `now()` the caller passes in. The clamp is the
 * guard: a section cannot outlive the paper, so a candidate who opens their last
 * section five minutes before the end gets five minutes, not twenty.
 */
create or replace function app.open_attempt_section(
  p_attempt_id uuid,
  p_section_id uuid,
  p_now        timestamptz
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt  public.attempts%rowtype;
  v_section  public.attempt_sections%rowtype;
  v_allow    integer;
  v_deadline timestamptz;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  select * into v_section
  from public.attempt_sections s
  where s.attempt_id = p_attempt_id and s.section_id = p_section_id;

  if v_section.id is null then
    raise exception 'that section is not part of this attempt' using errcode = 'P0002';
  end if;

  v_allow := app.section_allowance_sec(v_section.duration_sec, v_attempt.time_multiplier);

  if v_section.deadline_at is not null then
    v_deadline := v_section.deadline_at;
  elsif v_allow is not null then
    v_deadline := p_now + make_interval(secs => v_allow);
    if v_attempt.deadline_at is not null then
      v_deadline := least(v_deadline, v_attempt.deadline_at);
    end if;
  else
    v_deadline := null;
  end if;

  update public.attempt_sections
     set started_at    = coalesce(started_at, p_now),
         deadline_at   = v_deadline,
         entered_count = entered_count + 1
   where id = v_section.id;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    (select auth.uid()), v_attempt.org_id, 'attempt.section.enter', 'attempt', p_attempt_id,
    jsonb_build_object(
      'sectionId', p_section_id, 'ord', v_section.ord, 'title', v_section.title,
      'startedAt', coalesce(v_section.started_at, p_now), 'deadlineAt', v_deadline,
      'allowanceSec', v_allow, 'reentry', v_section.started_at is not null
    )
  );

  return jsonb_build_object(
    'sectionId', p_section_id,
    'ord', v_section.ord,
    'title', v_section.title,
    'durationSec', v_section.duration_sec,
    'startedAt', coalesce(v_section.started_at, p_now),
    'deadlineAt', v_deadline,
    'allowanceSec', v_allow
  );
end;
$fn$;

/**
 * Lock one section, if it is not locked already. Idempotent.
 *
 * Returns true when THIS call applied the lock, so a caller can tell a real
 * transition from a repeat — the same distinction `finalize_attempt()` draws
 * with `alreadyFinal`, and for the same reason: the delayed job and the sweeper
 * can both arrive at the same section.
 */
create or replace function app.lock_attempt_section(
  p_attempt_id uuid,
  p_section_id uuid,
  p_reason     text,
  p_now        timestamptz
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt public.attempts%rowtype;
  v_section public.attempt_sections%rowtype;
begin
  if p_reason not in ('expired', 'submitted', 'advanced') then
    raise exception 'unknown section lock reason %', p_reason using errcode = '22023';
  end if;

  select * into v_section
  from public.attempt_sections s
  where s.attempt_id = p_attempt_id and s.section_id = p_section_id;

  if v_section.id is null then
    raise exception 'that section is not part of this attempt' using errcode = 'P0002';
  end if;
  if v_section.locked_at is not null then
    return false;
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;

  -- Guarded on "still unlocked", so two concurrent lockers cannot both claim it.
  update public.attempt_sections
     set locked_at   = p_now,
         lock_reason = p_reason
   where id = v_section.id
     and locked_at is null;

  if not found then
    return false;
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (
    (select auth.uid()), v_attempt.org_id, 'attempt.section.lock', 'attempt', p_attempt_id,
    jsonb_build_object('sectionId', p_section_id, 'deadlineAt', v_section.deadline_at),
    jsonb_build_object(
      'sectionId', p_section_id, 'ord', v_section.ord, 'title', v_section.title,
      'lockedAt', p_now, 'reason', p_reason, 'system', app.is_system_caller()
    )
  );

  return true;
end;
$fn$;

revoke all on function app.ensure_attempt_sections(uuid)                  from public, anon, authenticated;
revoke all on function app.open_attempt_section(uuid, uuid, timestamptz)  from public, anon, authenticated;
revoke all on function app.lock_attempt_section(uuid, uuid, text, timestamptz)
  from public, anon, authenticated;
grant execute on function app.ensure_attempt_sections(uuid) to service_role;

/**
 * Lock every section of this attempt whose clock has run out.
 *
 * Callable by the candidate's own session, deliberately: `save_response()` calls
 * it when it finds an expired-but-unlocked section, so the refusal the candidate
 * receives is accompanied by the server actually recording the lock rather than
 * re-deciding it on every save. It authorises rather than raising — a caller
 * with no business here gets 0 and no audit rows — because it sits on the hot
 * path and must be safe to call speculatively.
 *
 * A PAUSED attempt is skipped: an invigilator stopping the clock stops the
 * section clocks with it, and `resume_attempt()` pushes every section deadline
 * out by the paused seconds.
 */
create or replace function app.close_expired_sections(p_attempt_id uuid)
returns integer
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt public.attempts%rowtype;
  v_now     timestamptz := now();
  v_locked  integer := 0;
  v_row     record;
begin
  if not (
    app.owns_attempt(p_attempt_id)
    or app.can_watch_attempt(p_attempt_id)
    or app.is_system_caller()
  ) then
    return 0;
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null or v_attempt.paused_at is not null then
    return 0;
  end if;

  for v_row in
    select s.section_id
    from public.attempt_sections s
    where s.attempt_id = p_attempt_id
      and s.locked_at is null
      and s.deadline_at is not null
      and s.section_id is not null
      and v_now > s.deadline_at + make_interval(secs => v_attempt.grace_sec)
    order by s.ord
  loop
    if app.lock_attempt_section(p_attempt_id, v_row.section_id, 'expired', v_now) then
      v_locked := v_locked + 1;
    end if;
  end loop;

  return v_locked;
end;
$fn$;

revoke all on function app.close_expired_sections(uuid) from public, anon;
grant execute on function app.close_expired_sections(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. The trigger — a write into a closed section is refused by Postgres
--
--    The service refuses it, `save_response()` refuses it, and this refuses it.
--    Pass 3's discipline: a delivery rule that only one layer enforces is a rule
--    one bug away from not existing.
--
--    INSERT and UPDATE only. A DELETE trigger would abort the CASCADE from
--    `attempts` and make a sat paper undeletable — the Pass 4 §18 lesson,
--    applied preemptively here as Pass 5 applied it to `integrity_events`.
-- -----------------------------------------------------------------------------
create or replace function app.reject_write_to_closed_section()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_section_id uuid;
  v_title      text;
  v_reason     text;
begin
  select ai.section_id into v_section_id
  from public.attempt_items ai
  where ai.id = new.attempt_item_id;

  if v_section_id is null then
    return new;
  end if;

  if app.attempt_section_writable(new.attempt_id, v_section_id) then
    return new;
  end if;

  select s.title, s.lock_reason into v_title, v_reason
  from public.attempt_sections s
  where s.attempt_id = new.attempt_id and s.section_id = v_section_id;

  raise exception
    'the time for "%" has ended or it has been completed; answers in it can no longer be saved (%)',
    coalesce(nullif(v_title, ''), 'this section'), coalesce(v_reason, 'expired')
    using errcode = '42501';
end;
$fn$;

revoke all on function app.reject_write_to_closed_section() from public, anon, authenticated;

create trigger responses_reject_closed_section
  before insert or update on public.responses
  for each row execute function app.reject_write_to_closed_section();

create trigger response_events_reject_closed_section
  before insert on public.response_events
  for each row execute function app.reject_write_to_closed_section();

-- -----------------------------------------------------------------------------
-- 7. get_attempt_sections — what the runner and the live board read
--
--    SECURITY DEFINER and it resolves the MODE itself, because a candidate
--    cannot read `exam_versions` and neither can an invigilator
--    (`can_read_exam()` excludes the role). Pass 9 learned that the hard way:
--    `loadLiveBoard()` read the frozen settings as the caller, got nothing, and
--    rendered a plausible default over the top of it for three passes.
-- -----------------------------------------------------------------------------
create or replace function public.get_attempt_sections(p_attempt_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt public.attempts%rowtype;
  v_mode    jsonb;
  v_now     timestamptz := now();
  v_sections jsonb;
  v_current uuid;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (
    app.owns_attempt(p_attempt_id)
    or app.can_watch_attempt(p_attempt_id)
    or app.is_system_caller()
  ) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  v_mode := app.attempt_mode(p_attempt_id);

  /**
   * Bring the state up to date before reporting it.
   *
   * A read is the moment somebody is actually looking, so it is the cheapest
   * place to notice that a section expired while nobody was. The delayed job and
   * the sweeper are still the paths that work when nobody looks; this means the
   * answer a candidate is given never contradicts the one the next save will
   * enforce.
   */
  if app.needs_section_state(v_mode) and v_attempt.status = 'IN_PROGRESS' then
    perform app.close_expired_sections(p_attempt_id);
  end if;

  -- Ordered by the NUMBER, not by its text: `jsonb_agg(… order by entry ->>
  -- 'ord')` would sort section 10 before section 2.
  select jsonb_agg(entry order by ord_value)
    into v_sections
  from (
    select s.ord as ord_value, jsonb_build_object(
      'sectionId', s.section_id,
      'ord', s.ord,
      'title', s.title,
      'durationSec', s.duration_sec,
      'startedAt', s.started_at,
      'deadlineAt', s.deadline_at,
      'lockedAt', s.locked_at,
      'lockReason', s.lock_reason,
      'enteredCount', s.entered_count,
      'positions', coalesce(
        (
          select jsonb_agg(ai.position order by ai.position)
          from public.attempt_items ai
          where ai.attempt_id = p_attempt_id and ai.section_id = s.section_id
        ),
        '[]'::jsonb
      )
    ) as entry
    from public.attempt_sections s
    where s.attempt_id = p_attempt_id
  ) rows;

  -- The section the candidate is IN: started, unlocked, and not timed out.
  select s.section_id into v_current
  from public.attempt_sections s
  where s.attempt_id = p_attempt_id
    and s.started_at is not null
    and s.locked_at is null
    and (
      s.deadline_at is null
      or v_now <= s.deadline_at + make_interval(secs => v_attempt.grace_sec)
    )
  order by s.ord
  limit 1;

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'mode', v_mode,
    'serverNow', v_now,
    'currentSectionId', v_current,
    'sections', coalesce(v_sections, '[]'::jsonb)
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 8. enter_attempt_section — open a section (and start its clock)
--
--    SECURITY DEFINER with an explicit ownership check, because a candidate has
--    no write grant on `attempt_sections` at all. The navigation rules it
--    applies are `canEnterSection()`'s, restated: the engine answers the service
--    with a sentence the runner can show, and this makes it true for a client
--    that never asked.
-- -----------------------------------------------------------------------------
create or replace function public.enter_attempt_section(
  p_attempt_id uuid,
  p_section_id uuid,
  p_session_id text default null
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
  v_section public.attempt_sections%rowtype;
  v_mode    jsonb;
  v_now     timestamptz := now();
  v_next    public.attempt_sections%rowtype;
  v_entered jsonb;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (app.is_system_caller() or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  /**
   * The refusal order is Pass 5's: finalised, then session, then paused. All
   * three can be true at once and only one of them is useful.
   */
  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception
      'this exam is not in progress (status %), so a section cannot be opened', v_attempt.status
      using errcode = '42501';
  end if;

  if v_attempt.active_session_id is not null
     and not app.is_system_caller()
     and (p_session_id is null or p_session_id <> v_attempt.active_session_id) then
    raise exception
      'this exam has been opened in another window or on another device; this session is no longer active'
      using errcode = '42501';
  end if;

  if v_attempt.paused_at is not null then
    raise exception
      'an invigilator has paused this exam; sections cannot be opened until it is resumed'
      using errcode = '42501';
  end if;

  v_mode := app.attempt_mode(p_attempt_id);
  perform app.ensure_attempt_sections(p_attempt_id);
  perform app.close_expired_sections(p_attempt_id);

  select * into v_section
  from public.attempt_sections s
  where s.attempt_id = p_attempt_id and s.section_id = p_section_id;

  if v_section.id is null then
    raise exception 'that section is not part of this paper' using errcode = 'P0002';
  end if;

  if v_section.locked_at is not null then
    raise exception
      '"%" has been completed and cannot be reopened',
      coalesce(nullif(v_section.title, ''), 'that section')
      using errcode = '42501';
  end if;

  if v_section.deadline_at is not null
     and v_now > v_section.deadline_at + make_interval(secs => v_attempt.grace_sec) then
    raise exception
      'the time for "%" has ended, so it can no longer be opened',
      coalesce(nullif(v_section.title, ''), 'that section')
      using errcode = '42501';
  end if;

  /**
   * SECTIONAL: sections are attempted in order, so the candidate may open the
   * first one that is still open and nothing beyond it. Skipping ahead over an
   * open section would forfeit it silently, and under no re-entry they could not
   * undo that. Leaving the section they are in is `finish_attempt_section()`,
   * which asks them to confirm first.
   */
  if coalesce(v_mode ->> 'navigation', 'free') = 'sectional' then
    select * into v_next
    from public.attempt_sections s
    where s.attempt_id = p_attempt_id
      and s.locked_at is null
      and (
        s.deadline_at is null
        or v_now <= s.deadline_at + make_interval(secs => v_attempt.grace_sec)
      )
    order by s.ord
    limit 1;

    if v_next.id is not null and v_next.section_id <> p_section_id then
      raise exception
        'you must finish "%" before moving on to "%"',
        coalesce(nullif(v_next.title, ''), 'the current section'),
        coalesce(nullif(v_section.title, ''), 'that section')
        using errcode = '42501';
    end if;
  end if;

  v_entered := app.open_attempt_section(p_attempt_id, p_section_id, v_now);

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'entered', v_entered,
    'serverNow', v_now,
    'state', public.get_attempt_sections(p_attempt_id)
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 9. finish_attempt_section — close a section deliberately, and advance
--
--    ONE transaction for both halves on purpose. Locking the current section and
--    opening the next are a single act from the candidate's point of view, and
--    splitting them over two requests would leave a crash between them with a
--    locked section and nowhere to be.
-- -----------------------------------------------------------------------------
create or replace function public.finish_attempt_section(
  p_attempt_id uuid,
  p_section_id uuid,
  p_session_id text default null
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
  v_section public.attempt_sections%rowtype;
  v_mode    jsonb;
  v_now     timestamptz := now();
  v_next    public.attempt_sections%rowtype;
  v_locked  boolean;
  v_entered jsonb := null;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (app.is_system_caller() or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception
      'this exam is not in progress (status %), so a section cannot be finished', v_attempt.status
      using errcode = '42501';
  end if;

  if v_attempt.active_session_id is not null
     and not app.is_system_caller()
     and (p_session_id is null or p_session_id <> v_attempt.active_session_id) then
    raise exception
      'this exam has been opened in another window or on another device; this session is no longer active'
      using errcode = '42501';
  end if;

  if v_attempt.paused_at is not null then
    raise exception
      'an invigilator has paused this exam; a section cannot be finished until it is resumed'
      using errcode = '42501';
  end if;

  v_mode := app.attempt_mode(p_attempt_id);

  if not app.needs_section_state(v_mode) then
    raise exception
      'this exam is not sat section by section, so there is no section to finish'
      using errcode = '42501';
  end if;

  perform app.ensure_attempt_sections(p_attempt_id);

  select * into v_section
  from public.attempt_sections s
  where s.attempt_id = p_attempt_id and s.section_id = p_section_id;

  if v_section.id is null then
    raise exception 'that section is not part of this paper' using errcode = 'P0002';
  end if;

  v_locked := app.lock_attempt_section(p_attempt_id, p_section_id, 'submitted', v_now);

  /**
   * Anything EARLIER that is somehow still open goes too, as 'advanced'.
   *
   * Under sectional navigation without re-entry it should be impossible for an
   * earlier section to be open at this point — `enter_attempt_section()` refuses
   * to skip ahead over one. But "should be impossible" is not a guarantee a
   * candidate's paper should rest on, and the distinction is worth recording:
   * `submitted` is the section they finished, `advanced` is one they were
   * carried past. Leaving it open would contradict "one at a time, in order".
   */
  if coalesce(v_mode ->> 'navigation', 'free') = 'sectional'
     and coalesce(v_mode ->> 'allowSectionReentry', 'false') <> 'true' then
    for v_next in
      select * from public.attempt_sections s
      where s.attempt_id = p_attempt_id
        and s.ord < v_section.ord
        and s.locked_at is null
        and s.section_id is not null
      order by s.ord
    loop
      perform app.lock_attempt_section(p_attempt_id, v_next.section_id, 'advanced', v_now);
    end loop;
  end if;

  -- Anything else whose clock has since run out goes with it, so the state the
  -- candidate is handed back is the true one.
  perform app.close_expired_sections(p_attempt_id);

  if coalesce(v_mode ->> 'navigation', 'free') = 'sectional' then
    select * into v_next
    from public.attempt_sections s
    where s.attempt_id = p_attempt_id
      and s.locked_at is null
      and (
        s.deadline_at is null
        or v_now <= s.deadline_at + make_interval(secs => v_attempt.grace_sec)
      )
    order by s.ord
    limit 1;

    if v_next.id is not null and v_next.section_id is not null then
      v_entered := app.open_attempt_section(p_attempt_id, v_next.section_id, v_now);
    end if;
  end if;

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'sectionId', p_section_id,
    'locked', v_locked,
    'lockReason', 'submitted',
    'nextSectionId', case when v_entered is null then null else v_entered ->> 'sectionId' end,
    'entered', v_entered,
    'serverNow', v_now,
    'state', public.get_attempt_sections(p_attempt_id)
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 10. The expiry path, with no client in it
--
--     `due_sections()` is the sweeper's query and `lock_due_sections()` is the
--     delayed job's action. Both are service_role ONLY: a section locking is a
--     server decision, exactly as a suspension is (Pass 5), and nothing a
--     candidate's credentials can reach may perform it.
-- -----------------------------------------------------------------------------
/**
 * What is due to lock, optionally for ONE attempt.
 *
 * The attempt filter is a parameter rather than something the caller applies
 * afterwards, so that the delayed per-attempt job cannot miss its own section
 * behind five hundred other candidates' overdue ones. `lock_due_sections()`
 * reads this, so the "what is overdue" predicate exists exactly once.
 */
create or replace function public.due_sections(
  p_attempt_id uuid default null,
  p_limit      integer default 500
)
returns table (attempt_id uuid, section_id uuid, deadline_at timestamptz, grace_sec integer)
language sql
stable
security definer
set search_path = ''
as $fn$
  select s.attempt_id, s.section_id, s.deadline_at, a.grace_sec
  from public.attempt_sections s
  join public.attempts a on a.id = s.attempt_id
  where s.locked_at is null
    and s.deadline_at is not null
    and s.section_id is not null
    and a.status = 'IN_PROGRESS'
    -- An invigilator stopped this candidate's clock. The safety net must not
    -- undo the thing it is a safety net for.
    and a.paused_at is null
    and now() >= s.deadline_at + make_interval(secs => a.grace_sec)
    and (p_attempt_id is null or s.attempt_id = p_attempt_id)
  order by s.deadline_at
  limit least(greatest(p_limit, 1), 2000);
$fn$;

create or replace function public.lock_due_sections(
  p_attempt_id uuid default null,
  p_limit      integer default 500
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_row    record;
  v_locked integer := 0;
  v_seen   integer := 0;
begin
  if not app.is_system_caller() then
    raise exception 'only the system may lock a section on time' using errcode = '42501';
  end if;

  for v_row in
    select d.attempt_id, d.section_id from public.due_sections(p_attempt_id, p_limit) d
  loop
    v_seen := v_seen + 1;
    if app.lock_attempt_section(v_row.attempt_id, v_row.section_id, 'expired', now()) then
      v_locked := v_locked + 1;
    end if;
  end loop;

  return jsonb_build_object('checked', v_seen, 'locked', v_locked, 'serverNow', now());
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 11. save_response — the section gate and the linear gate
--
--     The 0011 body VERBATIM, with one block added after the pause check and
--     nothing else. The eight-parameter signature is unchanged, so `create or
--     replace` genuinely replaces: adding a parameter would create a second
--     OVERLOAD that Supabase's default privileges would promptly make
--     anon-callable, which is how Pass 8 briefly shipped two save paths.
--
--     ## Where the new refusals sit, and why
--
--     After finalised / session / paused, before the idempotency replay. A
--     finalised attempt, a superseded tab and a paused exam are all facts about
--     the whole sitting and all say something more useful than "that section is
--     closed". But a closed section must be refused BEFORE the replay check,
--     because a replayed write into a locked section must not report success.
--
--     ## Why LINEAR is decided from `responses` alone
--
--     `visited` is a client assertion: the save path records it, nothing can
--     verify it, and a crafted client could simply never set it and unlock its
--     own past. The set of positions that hold an ANSWER cannot be understated
--     the same way without the candidate also giving up the answers. So the rule
--     enforced here is "an answer cannot be rewritten once a LATER question has
--     been answered", which is `acceptLinearWrite()` in lib/engine, and the
--     runner additionally refuses the navigation that would lead there.
-- -----------------------------------------------------------------------------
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
  v_section_id uuid;
  v_position   integer;
  v_attempt    public.attempts%rowtype;
  v_existing   public.responses%rowtype;
  v_accepted   boolean := false;
  v_mode       jsonb;
  v_title      text;
  v_reason     text;
begin
  select ai.attempt_id, ai.section_id, ai.position
    into v_attempt_id, v_section_id, v_position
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

  -- Pass 8: a paper being marked is as finalised as a marked one.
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

  -- Pass 10 -----------------------------------------------------------------
  if v_section_id is not null then
    /**
     * TIME is what closes a section; the lock row is the server's record of
     * having noticed. So this refuses on the DEADLINE and does not try to
     * record the lock on the way past.
     *
     * It cannot: raising aborts the transaction, so a lock written here would be
     * rolled back with the refusal, leaving an audit row that never existed and
     * a candidate told something the record does not show. The lock is applied by
     * the paths that do not raise — the delayed job, the sweeper, and
     * `get_attempt_sections()`, which every heartbeat goes through — so it is
     * recorded the moment anybody looks, and the refusal holds whether or not
     * anybody has.
     */
    if not app.attempt_section_writable(v_attempt_id, v_section_id) then
      select s.title, s.lock_reason into v_title, v_reason
      from public.attempt_sections s
      where s.attempt_id = v_attempt_id and s.section_id = v_section_id;

      if coalesce(v_reason, 'expired') = 'expired' then
        raise exception
          'the time for "%" has ended; answers in it can no longer be saved',
          coalesce(nullif(v_title, ''), 'this section')
          using errcode = '42501';
      else
        raise exception
          '"%" has been completed and can no longer be changed',
          coalesce(nullif(v_title, ''), 'this section')
          using errcode = '42501';
      end if;
    end if;
  end if;

  v_mode := app.attempt_mode(v_attempt_id);

  if coalesce(v_mode ->> 'navigation', 'free') = 'linear' then
    if app.response_is_answered(
         (select r.value_jsonb from public.responses r where r.attempt_item_id = p_attempt_item_id)
       )
       and exists (
         select 1
         from public.responses r2
         join public.attempt_items ai2 on ai2.id = r2.attempt_item_id
         where r2.attempt_id = v_attempt_id
           and ai2.position > v_position
           and app.response_is_answered(r2.value_jsonb)
       ) then
      raise exception
        'this paper is answered in order; an answer cannot be changed once a later question has been answered'
        using errcode = '42501';
    end if;
  end if;
  -- end Pass 10 --------------------------------------------------------------

  -- Pass 8: a file answer is recorded by uploading, never by naming files.
  if p_value ? 'artifactIds' then
    raise exception
      'a file answer is recorded by uploading the file, not by sending a list of files'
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
-- 12. start_attempt — the first section's clock starts with the exam
--
--     The 0012 body verbatim, plus one block after the status UPDATE.
--
--     This is load-bearing rather than tidy. If the first section's clock only
--     started when the browser said so, a candidate could sit on section 1 for
--     the whole paper and the "20 minutes per section" the exam advertises would
--     mean nothing. The server starts it, from the same `now()` the attempt
--     started at.
--
--     Signature unchanged, so this genuinely replaces rather than overloading.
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
  v_mode      jsonb;
  v_first     uuid;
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

  /**
   * Pass 9. The identity gate.
   *
   * `app.identity_gate_satisfied()` restates lib/engine's `identityGate()`. The
   * message is deliberately the generic one: the runner has the detailed state
   * from `get_attempt_captures()` and shows the right screen, and this path is
   * reached only by a client that skipped it — which does not need a tailored
   * explanation so much as a closed door.
   */
  if not app.identity_gate_satisfied(p_attempt_id) then
    raise exception
      'this exam requires an identity check before the timer starts'
      using errcode = '42501';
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

  /**
   * Pass 10. Materialise the section state and open the first section.
   *
   * Only for a mode that HAS section state: a free, exam-timed paper — every
   * exam published before this pass — gets no rows and no extra work.
   *
   * The first section is opened from the same `v_now` the attempt started at, so
   * its clock and the exam's begin together rather than whenever the browser
   * gets around to asking.
   */
  v_mode := app.attempt_mode(p_attempt_id);

  if app.needs_section_state(v_mode) then
    perform app.ensure_attempt_sections(p_attempt_id);

    select s.section_id into v_first
    from public.attempt_sections s
    where s.attempt_id = p_attempt_id and s.section_id is not null
    order by s.ord
    limit 1;

    if v_first is not null then
      perform app.open_attempt_section(p_attempt_id, v_first, v_now);
    end if;
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_attempt.org_id, 'attempt.start', 'attempt', p_attempt_id,
    jsonb_build_object(
      'startedAt', v_now, 'deadlineAt', v_deadline,
      'navigation', v_mode ->> 'navigation', 'timing', v_mode ->> 'timing'
    )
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

-- -----------------------------------------------------------------------------
-- 13. The invigilator's actions move the SECTION clocks too
--
--     Without this, per-section timing quietly withdraws every invigilator
--     power: a fire alarm would stop the exam clock and let the section clocks
--     run down behind the pause screen, and an extension would add time to a
--     paper whose current section had already closed. The same BullMQ trap
--     applies as in Passes 4 and 5 — a delayed job whose timing can change must
--     be re-armed with `replace: true`, which the service does for each section.
-- -----------------------------------------------------------------------------

/**
 * RESUME — give the paused seconds back to the exam AND to every open section.
 *
 * The 0008 body, with the section shift added. Deliberately NOT clamped to
 * `schedules.closes_at`, for the reason 0008 gives: an invigilator with the
 * authority to stop a sitting has the authority to let it finish. A section
 * deadline is clamped to the ATTEMPT's deadline on entry and that relationship
 * is preserved here, because both move by the same amount.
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
  v_shifted  integer := 0;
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

  /**
   * Pass 10. Every section that was still open when the clock stopped gets the
   * same seconds back.
   *
   * A locked section is left alone: its time is already over, and handing back
   * seconds to a section the candidate has finished would reopen a paper they
   * were told was closed.
   */
  if v_paused > 0 then
    update public.attempt_sections
       set deadline_at = deadline_at + make_interval(secs => v_paused)
     where attempt_id = p_attempt_id
       and locked_at is null
       and deadline_at is not null;
    get diagnostics v_shifted = row_count;
  end if;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'resume', coalesce(p_reason, ''),
     jsonb_build_object('pausedSec', v_paused, 'deadlineAt', v_deadline,
                        'sectionsShifted', v_shifted));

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
                             'sectionsShifted', v_shifted, 'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'paused', false, 'pausedSec', v_paused,
    'deadlineAt', v_deadline, 'sectionsShifted', v_shifted, 'serverNow', v_now
  );
end;
$fn$;

/**
 * EXTEND — add seconds to the deadline, and to the section the candidate is in.
 *
 * The 0008 body plus the section shift. Extending only the exam clock would be
 * useless under per-section timing: the candidate would still be locked out of
 * the section they are working in at its old deadline, and the extra time would
 * be spendable only on sections they have not opened yet. The extension goes to
 * every OPEN section, which under sectional navigation is exactly one.
 */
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
  v_shifted  integer := 0;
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

  -- Pass 10: the open sections move with it. A locked one does not — its time is
  -- over, and an extension is not a reopening.
  update public.attempt_sections
     set deadline_at = least(
           deadline_at + make_interval(secs => p_extra_sec),
           v_deadline
         )
   where attempt_id = p_attempt_id
     and locked_at is null
     and deadline_at is not null;
  get diagnostics v_shifted = row_count;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'extend', coalesce(p_reason, ''),
     jsonb_build_object('extraSec', p_extra_sec, 'deadlineAt', v_deadline,
                        'sectionsShifted', v_shifted));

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
                             'sectionsShifted', v_shifted, 'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'deadlineAt', v_deadline,
    'extraSec', p_extra_sec, 'sectionsShifted', v_shifted, 'serverNow', v_now
  );
end;
$fn$;

/**
 * REOPEN — hand the paper back, sections included.
 *
 * The 0011 body with one addition: every section is UNLOCKED and its clock
 * reset. A reopened paper is a paper not yet submitted, and leaving its sections
 * locked would hand the candidate back an exam in which every question refuses
 * to be answered — a reopen that reopens nothing.
 *
 * The clocks are reset rather than resumed because a reopen already grants a
 * fresh exam allowance; a section clock that resumed from where it stopped would
 * expire before the candidate could type. They restart on entry, clamped as
 * always to the new attempt deadline.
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
  v_sections integer := 0;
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
  -- Pass 8: NEEDS_MANUAL joins the reopenable set.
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
         -- A reopen hands the paper back: the candidate's browser must claim a
         -- fresh session before it can write again.
         active_session_id = null,
         reopened_count    = reopened_count + 1
   where id = p_attempt_id
     and status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL');

  if not found then
    raise exception 'attempt could not be reopened (it changed concurrently)'
      using errcode = '40001';
  end if;

  -- Pass 10: unlock the sections and reset their clocks.
  update public.attempt_sections
     set locked_at   = null,
         lock_reason = null,
         started_at  = null,
         deadline_at = null
   where attempt_id = p_attempt_id;
  get diagnostics v_sections = row_count;

  -- Held marks only; a released one was refused above. Pass 8 adds the marking
  -- queue and the individual human marks to what a reopen discards.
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
                        'allowanceSec', p_allowance_sec, 'deadlineAt', v_deadline,
                        'sectionsUnlocked', v_sections));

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
                             'sectionsUnlocked', v_sections,
                             'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
    'graceSec', v_attempt.grace_sec, 'sectionsUnlocked', v_sections, 'serverNow', v_now
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 14. Backfill — sittings that are already in flight
--
--     An attempt started before this migration on a sectional or section-timed
--     exam has no section rows. Materialise them, and open the section the
--     candidate is plainly in (the first one) from the attempt's own
--     `started_at`, so nobody mid-paper is handed a section clock that starts
--     now and runs past the end of their exam.
-- -----------------------------------------------------------------------------
do $backfill$
declare
  v_attempt record;
  v_first   uuid;
  v_count   integer := 0;
begin
  for v_attempt in
    select a.id, a.started_at
    from public.attempts a
    where a.status = 'IN_PROGRESS'
      and app.needs_section_state(app.attempt_mode(a.id))
  loop
    perform app.ensure_attempt_sections(v_attempt.id);

    select s.section_id into v_first
    from public.attempt_sections s
    where s.attempt_id = v_attempt.id and s.section_id is not null
    order by s.ord
    limit 1;

    if v_first is not null and v_attempt.started_at is not null then
      perform app.open_attempt_section(v_attempt.id, v_first, v_attempt.started_at);
    end if;

    v_count := v_count + 1;
  end loop;

  if v_count > 0 then
    raise notice 'backfilled section state for % in-progress attempt(s)', v_count;
  end if;
end;
$backfill$;

-- -----------------------------------------------------------------------------
-- 15. Grants — BOTH revokes on every new function
--
--     `revoke … from anon, authenticated` removes Supabase's named
--     default-privilege grants; `revoke … from public` removes SQL's own
--     implicit grant to the PUBLIC pseudo-role. Either alone leaves `anon` a
--     path in (Pass 5 §: this trap has now bitten three times). The live probe
--     in tests/integration/navigation-timing.test.ts asks the database rather
--     than trusting this list.
--
--     `due_sections` and `lock_due_sections` are service_role ONLY: a section
--     locking is a server decision, like a Pass 5 suspension, and must not be
--     performable with a candidate's credentials.
-- -----------------------------------------------------------------------------
revoke all on function public.get_attempt_sections(uuid)                from public, anon;
revoke all on function public.enter_attempt_section(uuid, uuid, text)   from public, anon;
revoke all on function public.finish_attempt_section(uuid, uuid, text)  from public, anon;
revoke all on function public.due_sections(uuid, integer)                from public, anon, authenticated;
revoke all on function public.lock_due_sections(uuid, integer)          from public, anon, authenticated;

grant execute on function public.get_attempt_sections(uuid)               to authenticated, service_role;
grant execute on function public.enter_attempt_section(uuid, uuid, text)  to authenticated, service_role;
grant execute on function public.finish_attempt_section(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.due_sections(uuid, integer)               to service_role;
grant execute on function public.lock_due_sections(uuid, integer)         to service_role;

-- Re-emitted functions keep their privileges under `create or replace`, but the
-- revokes are re-asserted rather than assumed: this is the one place a reviewer
-- looks to see that nothing in this file is anon-callable.
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  from public, anon;
revoke all on function public.start_attempt(uuid, integer)   from public, anon;
revoke all on function public.resume_attempt(uuid, text)     from public, anon;
revoke all on function public.extend_attempt(uuid, integer, text) from public, anon;
revoke all on function public.reopen_attempt(uuid, integer, text) from public, anon;

grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  to authenticated, service_role;
grant execute on function public.start_attempt(uuid, integer)        to authenticated, service_role;
grant execute on function public.resume_attempt(uuid, text)          to authenticated, service_role;
grant execute on function public.extend_attempt(uuid, integer, text) to authenticated, service_role;
grant execute on function public.reopen_attempt(uuid, integer, text) to authenticated, service_role;
