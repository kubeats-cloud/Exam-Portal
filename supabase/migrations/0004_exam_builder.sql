-- =============================================================================
-- 0004_exam_builder.sql — Pass 2 (Exam builder + scheduling)
--
-- exams, exam_versions, sections, section_rules, schedules, assignments,
-- accommodations. RLS on all seven.
--
-- Two ideas shape this schema:
--
--   1. **Publishing freezes a version.** A draft exam_version is editable; the
--      moment published_at is set, the version and everything beneath it
--      (sections, section_rules) becomes immutable, enforced by triggers that
--      service_role cannot bypass. A schedule may already be built on it.
--   2. **All times are timestamptz, stored UTC.** schedules.timezone is the zone
--      the exam is *rendered* in, never the zone it is stored in. A trigger
--      checks it against pg_timezone_names so a typo cannot reach exam day.
--
-- Rules honoured (docs/BUILD-SPEC.md §5, §9, §13):
--   * No unqualified DELETE/UPDATE anywhere.
--   * SECURITY INVOKER RPCs, so RLS applies.
--   * Append-only audit_log on publish, schedule and assign — written inside the
--     same transaction as the change.
--
-- Rollback: supabase/migrations/rollback/0004_exam_builder.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Exam definition
-- -----------------------------------------------------------------------------

create table public.exams (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs (id) on delete cascade,
  title       text not null check (length(btrim(title)) > 0 and length(title) <= 300),
  description text not null default '',
  -- Maps to an ExamMode plugin. 'standard' is the only MVP mode.
  mode_key    text not null default 'standard' check (mode_key ~ '^[a-z][a-z0-9_]{2,31}$'),
  status      text not null default 'draft'
                check (status in ('draft', 'published', 'archived')),
  owner_id    uuid not null references public.profiles (id) on delete restrict,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (org_id, title)
);
comment on table public.exams is
  'An exam identity. Content lives in exam_versions; publishing freezes a version.';

create table public.exam_versions (
  id             uuid primary key default gen_random_uuid(),
  exam_id        uuid not null references public.exams (id) on delete cascade,
  version        integer not null check (version >= 1),
  -- Timing, navigation, feedback and shuffle rules. Validated by lib/engine.
  settings_jsonb jsonb not null default '{}'::jsonb,
  -- Null while draft. Set once, by publish_exam_version(), and never cleared.
  published_at   timestamptz,
  published_by   uuid references public.profiles (id) on delete set null,
  -- The engine's validation report as it stood at publish time.
  summary_jsonb  jsonb,
  created_by     uuid references public.profiles (id) on delete set null,
  created_at     timestamptz not null default now(),
  unique (exam_id, version)
);
comment on column public.exam_versions.published_at is
  'Set by publish_exam_version(). Once set, this version and its sections are frozen.';

create table public.sections (
  id                   uuid primary key default gen_random_uuid(),
  exam_version_id      uuid not null references public.exam_versions (id) on delete cascade,
  ord                  integer not null check (ord >= 1),
  title                text not null check (length(btrim(title)) > 0 and length(title) <= 200),
  -- Null means the section has no clock of its own (the exam clock applies).
  duration_sec         integer check (duration_sec > 0 and duration_sec <= 86400),
  scoring_policy_jsonb jsonb not null default '{}'::jsonb,
  created_at           timestamptz not null default now(),
  unique (exam_version_id, ord)
);

create table public.section_rules (
  id                  uuid primary key default gen_random_uuid(),
  section_id          uuid not null references public.sections (id) on delete cascade,
  ord                 integer not null default 1 check (ord >= 1),
  kind                text not null check (kind in ('fixed', 'draw')),
  -- 'fixed': the exact question version to include.
  --   ON DELETE RESTRICT: a question that an exam depends on cannot be deleted
  --   out from under it.
  question_version_id uuid references public.question_versions (id) on delete restrict,
  -- 'draw': which bank to draw from, and the tag/difficulty filter.
  pool_filter_jsonb   jsonb,
  draw_count          integer check (draw_count >= 1 and draw_count <= 500),
  marks_override      numeric(8, 3) check (marks_override > 0),
  created_at          timestamptz not null default now(),
  unique (section_id, ord),
  -- A rule is one kind or the other, never a half-filled mixture.
  constraint section_rules_shape check (
    (
      kind = 'fixed'
      and question_version_id is not null
      and draw_count is null
      and pool_filter_jsonb is null
    )
    or (
      kind = 'draw'
      and question_version_id is null
      and draw_count is not null
      and pool_filter_jsonb is not null
    )
  )
);
comment on table public.section_rules is
  'How a section gets its questions: a fixed reference, or a draw-N-from-pool rule.';

-- -----------------------------------------------------------------------------
-- 2. Scheduling. Every instant is timestamptz (UTC); `timezone` is for display.
-- -----------------------------------------------------------------------------

create table public.schedules (
  id                   uuid primary key default gen_random_uuid(),
  exam_version_id      uuid not null references public.exam_versions (id) on delete restrict,
  -- Denormalised from the exam so org-scoped RLS does not need a three-table walk.
  org_id               uuid not null references public.orgs (id) on delete cascade,
  name                 text not null default '' check (length(name) <= 200),
  opens_at             timestamptz not null,
  closes_at            timestamptz not null,
  -- IANA zone the window is rendered in. Validated by a trigger below.
  timezone             text not null default 'Asia/Kolkata',
  centre_id            uuid,
  -- How late a candidate may still start, measured from opens_at.
  late_start_limit_sec integer not null default 0
                         check (late_start_limit_sec >= 0 and late_start_limit_sec <= 86400),
  status               text not null default 'scheduled'
                         check (status in ('scheduled', 'cancelled', 'completed')),
  created_by           uuid references public.profiles (id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint schedules_window check (closes_at > opens_at)
);

create table public.assignments (
  id          uuid primary key default gen_random_uuid(),
  schedule_id uuid not null references public.schedules (id) on delete cascade,
  cohort_id   uuid references public.cohorts (id) on delete cascade,
  user_id     uuid references public.profiles (id) on delete cascade,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  -- Exactly one target: a cohort or an individual.
  constraint assignments_target check (
    (cohort_id is not null and user_id is null)
    or (cohort_id is null and user_id is not null)
  ),
  constraint assignments_unique unique nulls not distinct (schedule_id, cohort_id, user_id)
);

create table public.accommodations (
  id              uuid primary key default gen_random_uuid(),
  user_id         uuid not null references public.profiles (id) on delete cascade,
  exam_id         uuid not null references public.exams (id) on delete cascade,
  -- 1.0 = no extra time. Capped at 3× to catch a fat-fingered 10.
  time_multiplier numeric(4, 2) not null default 1.00
                    check (time_multiplier >= 1.00 and time_multiplier <= 3.00),
  note            text not null default '' check (length(note) <= 1000),
  created_by      uuid references public.profiles (id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (user_id, exam_id)
);

-- -----------------------------------------------------------------------------
-- 3. Indexes
-- -----------------------------------------------------------------------------
create index exams_org_status_idx          on public.exams (org_id, status);
create index exams_owner_idx               on public.exams (owner_id);
create index exam_versions_exam_idx        on public.exam_versions (exam_id, version desc);
create index exam_versions_published_idx   on public.exam_versions (exam_id) where published_at is not null;
create index sections_version_ord_idx      on public.sections (exam_version_id, ord);
create index section_rules_section_idx     on public.section_rules (section_id, ord);
create index section_rules_qv_idx          on public.section_rules (question_version_id);
create index schedules_org_window_idx      on public.schedules (org_id, opens_at, closes_at);
create index schedules_version_idx         on public.schedules (exam_version_id);
create index assignments_schedule_idx      on public.assignments (schedule_id);
create index assignments_user_idx          on public.assignments (user_id) where user_id is not null;
create index assignments_cohort_idx        on public.assignments (cohort_id) where cohort_id is not null;
create index accommodations_user_exam_idx  on public.accommodations (user_id, exam_id);

-- -----------------------------------------------------------------------------
-- 4. Authorisation predicates
-- -----------------------------------------------------------------------------

-- Read reach, mirroring question banks: owner, org admin, or a reviewer org-wide.
create or replace function app.can_read_exam(p_exam_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.exams e
    where e.id = p_exam_id
      and e.org_id = app.current_org_id()
      and (
        e.owner_id = (select auth.uid())
        or app.is_org_admin(e.org_id)
        or app.has_role(array['reviewer'], 'org', e.org_id)
      )
  );
$fn$;

-- Write reach: owner or org admin only.
create or replace function app.can_access_exam(p_exam_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.exams e
    where e.id = p_exam_id
      and e.org_id = app.current_org_id()
      and (e.owner_id = (select auth.uid()) or app.is_org_admin(e.org_id))
  );
$fn$;

create or replace function app.can_read_exam_version(p_exam_version_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.exam_versions ev
    where ev.id = p_exam_version_id and app.can_read_exam(ev.exam_id)
  );
$fn$;

create or replace function app.can_access_exam_version(p_exam_version_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.exam_versions ev
    where ev.id = p_exam_version_id and app.can_access_exam(ev.exam_id)
  );
$fn$;

create or replace function app.can_access_section(p_section_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.sections s
    where s.id = p_section_id and app.can_access_exam_version(s.exam_version_id)
  );
$fn$;

create or replace function app.can_read_section(p_section_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.sections s
    where s.id = p_section_id and app.can_read_exam_version(s.exam_version_id)
  );
$fn$;

-- Staff who may see the delivery side of an exam (adds invigilators).
create or replace function app.is_delivery_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(
    array['super_admin', 'org_admin', 'examiner', 'reviewer', 'invigilator'], 'org', null
  );
$fn$;

-- Is the current user assigned to this schedule, directly or through a cohort?
-- Students read their own schedule rows through this.
create or replace function app.is_assigned_to_schedule(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.assignments a
    where a.schedule_id = p_schedule_id
      and (
        a.user_id = (select auth.uid())
        or exists (
          select 1 from public.cohort_members cm
          where cm.cohort_id = a.cohort_id
            and cm.user_id = (select auth.uid())
        )
      )
  );
$fn$;

revoke all on function app.can_read_exam(uuid) from public;
revoke all on function app.can_access_exam(uuid) from public;
revoke all on function app.can_read_exam_version(uuid) from public;
revoke all on function app.can_access_exam_version(uuid) from public;
revoke all on function app.can_read_section(uuid) from public;
revoke all on function app.can_access_section(uuid) from public;
revoke all on function app.is_delivery_staff() from public;
revoke all on function app.is_assigned_to_schedule(uuid) from public;
grant execute on function app.can_read_exam(uuid)            to authenticated, service_role;
grant execute on function app.can_access_exam(uuid)          to authenticated, service_role;
grant execute on function app.can_read_exam_version(uuid)    to authenticated, service_role;
grant execute on function app.can_access_exam_version(uuid)  to authenticated, service_role;
grant execute on function app.can_read_section(uuid)         to authenticated, service_role;
grant execute on function app.can_access_section(uuid)       to authenticated, service_role;
grant execute on function app.is_delivery_staff()            to authenticated, service_role;
grant execute on function app.is_assigned_to_schedule(uuid)  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 5. Triggers
-- -----------------------------------------------------------------------------

create trigger exams_set_updated_at
  before update on public.exams
  for each row execute function app.set_updated_at();

create trigger schedules_set_updated_at
  before update on public.schedules
  for each row execute function app.set_updated_at();

create trigger accommodations_set_updated_at
  before update on public.accommodations
  for each row execute function app.set_updated_at();

-- A published exam_version is frozen: nothing about it may change again.
create or replace function app.reject_published_version_change()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if tg_op = 'UPDATE' then
    if old.published_at is not null then
      raise exception 'exam version % is published and cannot be changed', old.id
        using errcode = '42501';
    end if;
    -- published_at is write-once: only ever null → a timestamp.
    if new.published_at is not null and old.published_at is not null then
      raise exception 'published_at cannot be rewritten' using errcode = '42501';
    end if;
    return new;
  end if;

  if tg_op = 'DELETE' then
    if old.published_at is not null then
      raise exception 'exam version % is published and cannot be deleted', old.id
        using errcode = '42501';
    end if;
    return old;
  end if;

  return new;
end;
$fn$;

create trigger exam_versions_freeze
  before update or delete on public.exam_versions
  for each row execute function app.reject_published_version_change();

-- Sections and rules inherit the freeze from their exam_version.
create or replace function app.assert_exam_version_draft()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_version_id uuid;
  v_published  timestamptz;
begin
  if tg_table_name = 'sections' then
    v_version_id := case when tg_op = 'DELETE' then old.exam_version_id else new.exam_version_id end;
  else
    v_version_id := (
      select s.exam_version_id
      from public.sections s
      where s.id = case when tg_op = 'DELETE' then old.section_id else new.section_id end
    );
  end if;

  select ev.published_at into v_published
  from public.exam_versions ev
  where ev.id = v_version_id;

  if v_published is not null then
    raise exception 'exam version % is published; its % are frozen', v_version_id, tg_table_name
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

create trigger sections_require_draft
  before insert or update or delete on public.sections
  for each row execute function app.assert_exam_version_draft();

create trigger section_rules_require_draft
  before insert or update or delete on public.section_rules
  for each row execute function app.assert_exam_version_draft();

-- A bad timezone must fail when it is typed, not on exam morning.
create or replace function app.assert_valid_timezone()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if not exists (select 1 from pg_catalog.pg_timezone_names where name = new.timezone) then
    raise exception '"%" is not a known IANA time zone', new.timezone
      using errcode = '22023';
  end if;
  return new;
end;
$fn$;

create trigger schedules_valid_timezone
  before insert or update of timezone on public.schedules
  for each row execute function app.assert_valid_timezone();

-- A schedule may only point at a PUBLISHED version: scheduling a draft would
-- let the paper change under a candidate who has already been assigned.
create or replace function app.assert_schedule_version_published()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_published timestamptz;
begin
  select ev.published_at into v_published
  from public.exam_versions ev
  where ev.id = new.exam_version_id;

  if v_published is null then
    raise exception 'exam version % is not published and cannot be scheduled', new.exam_version_id
      using errcode = '42501';
  end if;
  return new;
end;
$fn$;

create trigger schedules_require_published_version
  before insert or update of exam_version_id on public.schedules
  for each row execute function app.assert_schedule_version_published();

-- -----------------------------------------------------------------------------
-- 6. Grants
-- -----------------------------------------------------------------------------
revoke all on public.exams          from anon, authenticated;
revoke all on public.exam_versions  from anon, authenticated;
revoke all on public.sections       from anon, authenticated;
revoke all on public.section_rules  from anon, authenticated;
revoke all on public.schedules      from anon, authenticated;
revoke all on public.assignments    from anon, authenticated;
revoke all on public.accommodations from anon, authenticated;

grant select, insert, update, delete on public.exams          to authenticated;
grant select, insert, update, delete on public.exam_versions  to authenticated;
grant select, insert, update, delete on public.sections       to authenticated;
grant select, insert, update, delete on public.section_rules  to authenticated;
grant select, insert, update, delete on public.schedules      to authenticated;
grant select, insert, update, delete on public.assignments    to authenticated;
grant select, insert, update, delete on public.accommodations to authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. The pre-create and
-- auto-submit jobs read every one of these to resolve a schedule's window, its
-- frozen version and its assignments. See migration 0021.
grant select, insert, update, delete on public.exams          to service_role;
grant select, insert, update, delete on public.exam_versions  to service_role;
grant select, insert, update, delete on public.sections       to service_role;
grant select, insert, update, delete on public.section_rules  to service_role;
grant select, insert, update, delete on public.schedules      to service_role;
grant select, insert, update, delete on public.assignments    to service_role;
grant select, insert, update, delete on public.accommodations to service_role;

-- -----------------------------------------------------------------------------
-- 7. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.exams          enable row level security;
alter table public.exam_versions  enable row level security;
alter table public.sections       enable row level security;
alter table public.section_rules  enable row level security;
alter table public.schedules      enable row level security;
alter table public.assignments    enable row level security;
alter table public.accommodations enable row level security;

-- exams ------------------------------------------------------------------------
-- Inlined rather than routed through can_read_exam(id): a STABLE function that
-- re-queries this same table cannot see the row an INSERT…RETURNING just made
-- (the lesson from 0003).
create policy exams_select on public.exams
  for select to authenticated
  using (
    org_id = app.current_org_id()
    and (
      owner_id = (select auth.uid())
      or app.is_org_admin(org_id)
      or app.has_role(array['reviewer'], 'org', org_id)
    )
  );

create policy exams_insert on public.exams
  for insert to authenticated
  with check (
    org_id = app.current_org_id()
    and owner_id = (select auth.uid())
    and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', org_id)
  );

create policy exams_update on public.exams
  for update to authenticated
  using (
    org_id = app.current_org_id()
    and (owner_id = (select auth.uid()) or app.is_org_admin(org_id))
  )
  with check (
    org_id = app.current_org_id()
    and (owner_id = (select auth.uid()) or app.is_org_admin(org_id))
  );

create policy exams_delete on public.exams
  for delete to authenticated
  using (org_id = app.current_org_id() and app.is_org_admin(org_id));

-- exam_versions -----------------------------------------------------------------
create policy exam_versions_select on public.exam_versions
  for select to authenticated
  using (app.can_read_exam(exam_id));

create policy exam_versions_insert on public.exam_versions
  for insert to authenticated
  with check (app.can_access_exam(exam_id) and app.is_authoring_role());

create policy exam_versions_update on public.exam_versions
  for update to authenticated
  using (app.can_access_exam(exam_id) and app.is_authoring_role())
  with check (app.can_access_exam(exam_id) and app.is_authoring_role());

create policy exam_versions_delete on public.exam_versions
  for delete to authenticated
  using (app.can_access_exam(exam_id) and app.is_authoring_role());

-- sections ------------------------------------------------------------------------
create policy sections_select on public.sections
  for select to authenticated
  using (app.can_read_exam_version(exam_version_id));

create policy sections_insert on public.sections
  for insert to authenticated
  with check (app.can_access_exam_version(exam_version_id) and app.is_authoring_role());

create policy sections_update on public.sections
  for update to authenticated
  using (app.can_access_exam_version(exam_version_id) and app.is_authoring_role())
  with check (app.can_access_exam_version(exam_version_id) and app.is_authoring_role());

create policy sections_delete on public.sections
  for delete to authenticated
  using (app.can_access_exam_version(exam_version_id) and app.is_authoring_role());

-- section_rules ---------------------------------------------------------------------
create policy section_rules_select on public.section_rules
  for select to authenticated
  using (app.can_read_section(section_id));

create policy section_rules_insert on public.section_rules
  for insert to authenticated
  with check (app.can_access_section(section_id) and app.is_authoring_role());

create policy section_rules_update on public.section_rules
  for update to authenticated
  using (app.can_access_section(section_id) and app.is_authoring_role())
  with check (app.can_access_section(section_id) and app.is_authoring_role());

create policy section_rules_delete on public.section_rules
  for delete to authenticated
  using (app.can_access_section(section_id) and app.is_authoring_role());

-- schedules -------------------------------------------------------------------------
-- Delivery staff see their org's schedules; a candidate sees only the ones they
-- are assigned to.
create policy schedules_select_staff on public.schedules
  for select to authenticated
  using (org_id = app.current_org_id() and app.is_delivery_staff());

create policy schedules_select_assigned on public.schedules
  for select to authenticated
  using (app.is_assigned_to_schedule(id));

create policy schedules_insert on public.schedules
  for insert to authenticated
  with check (
    org_id = app.current_org_id()
    and app.can_access_exam_version(exam_version_id)
    and app.is_authoring_role()
  );

create policy schedules_update on public.schedules
  for update to authenticated
  using (
    org_id = app.current_org_id()
    and app.can_access_exam_version(exam_version_id)
    and app.is_authoring_role()
  )
  with check (
    org_id = app.current_org_id()
    and app.can_access_exam_version(exam_version_id)
    and app.is_authoring_role()
  );

create policy schedules_delete on public.schedules
  for delete to authenticated
  using (org_id = app.current_org_id() and app.is_org_admin(org_id));

-- assignments ------------------------------------------------------------------------
create policy assignments_select_staff on public.assignments
  for select to authenticated
  using (
    exists (
      select 1 from public.schedules s
      where s.id = assignments.schedule_id
        and s.org_id = app.current_org_id()
        and app.is_delivery_staff()
    )
  );

create policy assignments_select_own on public.assignments
  for select to authenticated
  using (
    user_id = (select auth.uid())
    or exists (
      select 1 from public.cohort_members cm
      where cm.cohort_id = assignments.cohort_id
        and cm.user_id = (select auth.uid())
    )
  );

create policy assignments_insert on public.assignments
  for insert to authenticated
  with check (
    app.is_authoring_role()
    and exists (
      select 1 from public.schedules s
      where s.id = assignments.schedule_id
        and s.org_id = app.current_org_id()
        and app.can_access_exam_version(s.exam_version_id)
    )
  );

create policy assignments_delete on public.assignments
  for delete to authenticated
  using (
    app.is_authoring_role()
    and exists (
      select 1 from public.schedules s
      where s.id = assignments.schedule_id
        and s.org_id = app.current_org_id()
        and app.can_access_exam_version(s.exam_version_id)
    )
  );

-- accommodations ---------------------------------------------------------------------
create policy accommodations_select_staff on public.accommodations
  for select to authenticated
  using (app.can_read_exam(exam_id));

create policy accommodations_select_own on public.accommodations
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy accommodations_insert on public.accommodations
  for insert to authenticated
  with check (app.can_access_exam(exam_id) and app.is_authoring_role());

create policy accommodations_update on public.accommodations
  for update to authenticated
  using (app.can_access_exam(exam_id) and app.is_authoring_role())
  with check (app.can_access_exam(exam_id) and app.is_authoring_role());

create policy accommodations_delete on public.accommodations
  for delete to authenticated
  using (app.can_access_exam(exam_id) and app.is_authoring_role());

-- -----------------------------------------------------------------------------
-- 8. publish_exam_version — freeze a draft, atomically and audited
--
--    lib/engine has already validated the blueprint deeply (pool sizes, scoring
--    policies, draw counts). This re-checks the structural invariants in SQL as
--    the second layer and performs the freeze in one transaction.
-- -----------------------------------------------------------------------------
create or replace function public.publish_exam_version(
  p_exam_version_id uuid,
  p_summary         jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_actor       uuid := (select auth.uid());
  v_exam_id     uuid;
  v_version     integer;
  v_published   timestamptz;
  v_sections    integer;
  v_empty       integer;
  v_bad_fixed   integer;
  v_audit_id    bigint;
begin
  if v_actor is null then
    raise exception 'publish_exam_version requires an authenticated session'
      using errcode = '42501';
  end if;

  -- RLS hides a version the caller cannot reach, so this doubles as the access check.
  select ev.exam_id, ev.version, ev.published_at
    into v_exam_id, v_version, v_published
  from public.exam_versions ev
  where ev.id = p_exam_version_id;

  if v_exam_id is null then
    raise exception 'exam version not found' using errcode = 'P0002';
  end if;

  if v_published is not null then
    raise exception 'exam version % is already published', p_exam_version_id
      using errcode = '42501';
  end if;

  select count(*) into v_sections
  from public.sections s
  where s.exam_version_id = p_exam_version_id;

  if v_sections = 0 then
    raise exception 'cannot publish: the exam has no sections' using errcode = '22023';
  end if;

  -- Every section must resolve to at least one question.
  select count(*) into v_empty
  from public.sections s
  where s.exam_version_id = p_exam_version_id
    and not exists (select 1 from public.section_rules r where r.section_id = s.id);

  if v_empty > 0 then
    raise exception 'cannot publish: % section(s) have no questions', v_empty
      using errcode = '22023';
  end if;

  -- Every fixed reference must still point at a live question version.
  select count(*) into v_bad_fixed
  from public.section_rules r
  join public.sections s on s.id = r.section_id
  where s.exam_version_id = p_exam_version_id
    and r.kind = 'fixed'
    and not exists (
      select 1 from public.question_versions qv where qv.id = r.question_version_id
    );

  if v_bad_fixed > 0 then
    raise exception 'cannot publish: % fixed question(s) no longer exist', v_bad_fixed
      using errcode = '22023';
  end if;

  -- Freeze. Qualified UPDATE on the primary key.
  update public.exam_versions
     set published_at  = now(),
         published_by  = v_actor,
         summary_jsonb = p_summary
   where id = p_exam_version_id;

  -- Qualified UPDATE: the exam becomes published once it has a published version.
  update public.exams
     set status = 'published'
   where id = v_exam_id
     and status = 'draft';

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor,
    app.current_org_id(),
    'exam.publish',
    'exam_version',
    p_exam_version_id,
    jsonb_build_object('examId', v_exam_id, 'version', v_version, 'summary', p_summary)
  )
  returning id into v_audit_id;

  return jsonb_build_object(
    'examVersionId', p_exam_version_id,
    'examId', v_exam_id,
    'version', v_version,
    'auditEventId', v_audit_id
  );
end;
$fn$;

revoke all on function public.publish_exam_version(uuid, jsonb) from public;
grant execute on function public.publish_exam_version(uuid, jsonb) to authenticated, service_role;
