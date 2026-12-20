-- =============================================================================
-- 0001_init.sql — Pass 0 (Foundations)
-- Identity & access: orgs, profiles, roles, user_roles, cohorts, cohort_members
-- Plus an append-only audit_log.
--
-- Rules honoured here (docs/BUILD-SPEC.md §5, §13):
--   * RLS is ENABLED on every table in this migration.
--   * A user reads only their own profile; staff reach is scoped via user_roles.
--   * No unqualified DELETE/UPDATE in anything that runs as `authenticated`
--     (Supabase preloads `safeupdate`). Every DML statement below is qualified.
--   * Helper predicates are SECURITY DEFINER with an empty search_path so that
--     policies can read user_roles without recursing through RLS.
--
-- Rollback: supabase/migrations/0001_init.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. Schema for internal helper functions (never exposed through PostgREST)
-- -----------------------------------------------------------------------------
create schema if not exists app;

revoke all on schema app from public;
grant usage on schema app to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------

-- Organisation (tenant). profiles.org_id / cohorts.org_id reference this.
create table public.orgs (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (length(btrim(name)) > 0),
  slug        text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]{1,62}$'),
  status      text not null default 'active' check (status in ('active', 'suspended')),
  created_at  timestamptz not null default now()
);
comment on table public.orgs is 'Tenant boundary. Every profile and cohort belongs to exactly one org.';

-- One row per auth.users row, created by the handle_new_user trigger below.
create table public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  org_id      uuid references public.orgs (id) on delete restrict,
  full_name   text not null default '',
  status      text not null default 'active' check (status in ('active', 'invited', 'suspended')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
comment on table public.profiles is 'Application profile for an auth user. A user may read only their own row; org admins may read their own org.';

-- Role catalogue (reference data, seeded at the bottom of this migration).
create table public.roles (
  key         text primary key check (key ~ '^[a-z_]{3,32}$'),
  label       text not null,
  is_staff    boolean not null default true,
  sort_order  integer not null default 0
);
comment on table public.roles is 'Reference data. Read-only for authenticated; never written at runtime.';

-- Scoped RBAC: a role grant is global, or scoped to an org / exam / centre.
create table public.user_roles (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  role_key    text not null references public.roles (key) on delete restrict,
  scope_type  text not null check (scope_type in ('global', 'org', 'exam', 'centre')),
  scope_id    uuid,
  granted_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  constraint user_roles_scope_shape check (
    (scope_type = 'global' and scope_id is null)
    or (scope_type <> 'global' and scope_id is not null)
  ),
  constraint user_roles_unique_grant
    unique nulls not distinct (user_id, role_key, scope_type, scope_id)
);
comment on table public.user_roles is 'Scoped role grants. The single source of truth for staff authorisation.';

create table public.cohorts (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs (id) on delete cascade,
  name        text not null check (length(btrim(name)) > 0),
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  unique (org_id, name)
);

create table public.cohort_members (
  cohort_id   uuid not null references public.cohorts (id) on delete cascade,
  user_id     uuid not null references public.profiles (id) on delete cascade,
  added_by    uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  primary key (cohort_id, user_id)
);

-- Append-only. Enforced three ways: no UPDATE/DELETE policy, revoked grants,
-- and statement-level triggers that reject the operation even for service_role.
create table public.audit_log (
  id           bigint generated always as identity primary key,
  actor_id     uuid references public.profiles (id) on delete set null,
  org_id       uuid references public.orgs (id) on delete set null,
  action       text not null check (length(btrim(action)) > 0),
  entity       text not null check (length(btrim(entity)) > 0),
  entity_id    uuid,
  before_jsonb jsonb,
  after_jsonb  jsonb,
  ip           inet,
  user_agent   text,
  ts           timestamptz not null default now()
);
comment on table public.audit_log is 'Append-only audit trail of staff/invigilator actions and attempt transitions.';

-- -----------------------------------------------------------------------------
-- 2. Indexes
-- -----------------------------------------------------------------------------
create index profiles_org_id_idx        on public.profiles (org_id);
create index user_roles_user_id_idx     on public.user_roles (user_id);
create index user_roles_role_scope_idx  on public.user_roles (role_key, scope_type, scope_id);
create index cohorts_org_id_idx         on public.cohorts (org_id);
create index cohort_members_user_id_idx on public.cohort_members (user_id);
create index audit_log_actor_ts_idx     on public.audit_log (actor_id, ts desc);
create index audit_log_org_ts_idx       on public.audit_log (org_id, ts desc);
create index audit_log_entity_idx       on public.audit_log (entity, entity_id);

-- -----------------------------------------------------------------------------
-- 3. Helper predicates used by RLS policies
--    SECURITY DEFINER + empty search_path: lets a policy read user_roles without
--    recursing into user_roles' own policies.
-- -----------------------------------------------------------------------------

create or replace function app.current_org_id()
returns uuid
language sql
stable
security definer
set search_path = ''
as $fn$
  select p.org_id from public.profiles p where p.id = (select auth.uid());
$fn$;

-- True when the current user holds any of p_role_keys, either globally or on the
-- given scope. A null p_scope_id means "on any scope of this type".
create or replace function app.has_role(
  p_role_keys text[],
  p_scope_type text default 'org',
  p_scope_id uuid default null
)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.user_roles ur
    where ur.user_id = (select auth.uid())
      and ur.role_key = any (p_role_keys)
      and (
        ur.scope_type = 'global'
        or (
          ur.scope_type = p_scope_type
          and (p_scope_id is null or ur.scope_id = p_scope_id)
        )
      )
  );
$fn$;

-- Administrator of the given org (or a global super_admin).
create or replace function app.is_org_admin(p_org_id uuid default null)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(array['super_admin', 'org_admin'], 'org', p_org_id);
$fn$;

-- Any staff role (roles.is_staff), on any scope.
create or replace function app.is_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.user_roles ur
    join public.roles r on r.key = ur.role_key
    where ur.user_id = (select auth.uid())
      and r.is_staff
  );
$fn$;

revoke all on function app.current_org_id() from public;
revoke all on function app.has_role(text[], text, uuid) from public;
revoke all on function app.is_org_admin(uuid) from public;
revoke all on function app.is_staff() from public;
grant execute on function app.current_org_id() to authenticated, service_role;
grant execute on function app.has_role(text[], text, uuid) to authenticated, service_role;
grant execute on function app.is_org_admin(uuid) to authenticated, service_role;
grant execute on function app.is_staff() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Triggers
-- -----------------------------------------------------------------------------

create or replace function app.set_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  new.updated_at := now();
  return new;
end;
$fn$;

create trigger profiles_set_updated_at
  before update on public.profiles
  for each row execute function app.set_updated_at();

-- Mirror every new auth user into public.profiles.
create or replace function app.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $fn$
begin
  insert into public.profiles (id, org_id, full_name)
  values (
    new.id,
    nullif(new.raw_user_meta_data ->> 'org_id', '')::uuid,
    coalesce(new.raw_user_meta_data ->> 'full_name', '')
  )
  on conflict (id) do nothing;
  return new;
end;
$fn$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function app.handle_new_user();

-- audit_log is append-only for everyone, service_role included. Statement-level
-- triggers fire even when a statement matches zero rows, so an unqualified
-- DELETE is rejected too.
create or replace function app.reject_mutation()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  raise exception '% is append-only (% rejected)', tg_table_name, tg_op
    using errcode = '42501';
end;
$fn$;

create trigger audit_log_no_update
  before update on public.audit_log
  for each statement execute function app.reject_mutation();

create trigger audit_log_no_delete
  before delete on public.audit_log
  for each statement execute function app.reject_mutation();

create trigger audit_log_no_truncate
  before truncate on public.audit_log
  for each statement execute function app.reject_mutation();

-- -----------------------------------------------------------------------------
-- 5. Row Level Security — enabled on every table
-- -----------------------------------------------------------------------------
alter table public.orgs            enable row level security;
alter table public.profiles        enable row level security;
alter table public.roles           enable row level security;
alter table public.user_roles      enable row level security;
alter table public.cohorts         enable row level security;
alter table public.cohort_members  enable row level security;
alter table public.audit_log       enable row level security;

-- orgs: you can see the org you belong to. Only an org admin may rename it.
create policy orgs_select_own_org on public.orgs
  for select to authenticated
  using (id = app.current_org_id());

create policy orgs_update_by_admin on public.orgs
  for update to authenticated
  using (app.is_org_admin(id))
  with check (app.is_org_admin(id));

-- profiles: a user reads ONLY their own profile …
create policy profiles_select_own on public.profiles
  for select to authenticated
  using (id = (select auth.uid()));

-- … and an org admin reads the profiles of their own org (scoped via user_roles).
create policy profiles_select_org_admin on public.profiles
  for select to authenticated
  using (org_id is not null and org_id = app.current_org_id() and app.is_org_admin(org_id));

-- Self-service edit. The column grants in §6 restrict this to full_name/status.
create policy profiles_update_own on public.profiles
  for update to authenticated
  using (id = (select auth.uid()))
  with check (id = (select auth.uid()));

create policy profiles_update_org_admin on public.profiles
  for update to authenticated
  using (org_id is not null and org_id = app.current_org_id() and app.is_org_admin(org_id))
  with check (org_id is not null and org_id = app.current_org_id() and app.is_org_admin(org_id));

-- roles: reference data, readable by any signed-in user. No write policy exists.
create policy roles_select_authenticated on public.roles
  for select to authenticated
  using (true);

-- user_roles: you see your own grants; an org admin sees and manages grants for
-- members of their own org, and may not mint a super_admin.
create policy user_roles_select_own on public.user_roles
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy user_roles_select_org_admin on public.user_roles
  for select to authenticated
  using (
    app.is_org_admin(app.current_org_id())
    and exists (
      select 1 from public.profiles p
      where p.id = user_roles.user_id
        and p.org_id = app.current_org_id()
    )
  );

create policy user_roles_insert_org_admin on public.user_roles
  for insert to authenticated
  with check (
    role_key <> 'super_admin'
    and app.is_org_admin(app.current_org_id())
    and exists (
      select 1 from public.profiles p
      where p.id = user_roles.user_id
        and p.org_id = app.current_org_id()
    )
  );

create policy user_roles_delete_org_admin on public.user_roles
  for delete to authenticated
  using (
    role_key <> 'super_admin'
    and app.is_org_admin(app.current_org_id())
    and exists (
      select 1 from public.profiles p
      where p.id = user_roles.user_id
        and p.org_id = app.current_org_id()
    )
  );

-- cohorts: readable inside the org; managed by org admins and examiners.
create policy cohorts_select_own_org on public.cohorts
  for select to authenticated
  using (org_id = app.current_org_id());

create policy cohorts_insert_staff on public.cohorts
  for insert to authenticated
  with check (
    org_id = app.current_org_id()
    and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', org_id)
  );

create policy cohorts_update_staff on public.cohorts
  for update to authenticated
  using (
    org_id = app.current_org_id()
    and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', org_id)
  )
  with check (
    org_id = app.current_org_id()
    and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', org_id)
  );

create policy cohorts_delete_admin on public.cohorts
  for delete to authenticated
  using (org_id = app.current_org_id() and app.is_org_admin(org_id));

-- cohort_members: a student sees their own membership; staff see the whole cohort.
create policy cohort_members_select_own on public.cohort_members
  for select to authenticated
  using (user_id = (select auth.uid()));

create policy cohort_members_select_staff on public.cohort_members
  for select to authenticated
  using (
    exists (
      select 1 from public.cohorts c
      where c.id = cohort_members.cohort_id
        and c.org_id = app.current_org_id()
        and app.has_role(array['super_admin', 'org_admin', 'examiner', 'invigilator'], 'org', c.org_id)
    )
  );

create policy cohort_members_insert_staff on public.cohort_members
  for insert to authenticated
  with check (
    exists (
      select 1 from public.cohorts c
      where c.id = cohort_members.cohort_id
        and c.org_id = app.current_org_id()
        and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', c.org_id)
    )
  );

create policy cohort_members_delete_staff on public.cohort_members
  for delete to authenticated
  using (
    exists (
      select 1 from public.cohorts c
      where c.id = cohort_members.cohort_id
        and c.org_id = app.current_org_id()
        and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', c.org_id)
    )
  );

-- audit_log: append-only. Insert your own actions, read your own trail; org
-- admins read the whole org. There is deliberately NO update/delete policy.
create policy audit_log_insert_self on public.audit_log
  for insert to authenticated
  with check (actor_id = (select auth.uid()));

create policy audit_log_select_own on public.audit_log
  for select to authenticated
  using (actor_id = (select auth.uid()));

create policy audit_log_select_org_admin on public.audit_log
  for select to authenticated
  using (org_id is not null and org_id = app.current_org_id() and app.is_org_admin(org_id));

-- -----------------------------------------------------------------------------
-- 6. Grants — least privilege on top of RLS
--
-- Every grant here is EXPLICIT and per-table. The first draft of this migration
-- issued revokes only and relied on Supabase's `alter default privileges … grant
-- all on tables to anon, authenticated, service_role` to supply the positive
-- half. That works under `supabase db reset`, and it is the reason these six
-- tables — and ONLY these six, because 0002 onward grant explicitly — came up
-- with no DML grant at all on a project whose migrations were applied by hand
-- in the hosted SQL Editor, where the default-privilege configuration did not
-- apply to the role running the statements. `select … from profiles` as
-- `authenticated` then fails with 42501 BEFORE RLS is consulted, which the
-- application reports as "Signed in but no profile row exists".
--
-- An implicit grant is not a grant you can read. Declare them.
-- -----------------------------------------------------------------------------
revoke all on public.orgs           from anon;
revoke all on public.profiles       from anon;
revoke all on public.roles          from anon;
revoke all on public.user_roles     from anon;
revoke all on public.cohorts        from anon;
revoke all on public.cohort_members from anon;
revoke all on public.audit_log      from anon;

-- orgs: read your own org (orgs_select_own_org), renamed by an org admin
-- (orgs_update_by_admin). Provisioned out-of-band (seed / admin RPC), so no
-- session INSERTs or DELETEs one.
grant  select, update                 on public.orgs to authenticated;
grant  select, insert, update, delete on public.orgs to service_role;
revoke insert, delete                 on public.orgs from authenticated;

-- profiles: read your own (profiles_select_own) or your org's as an admin
-- (profiles_select_org_admin). A row is created by the SECURITY DEFINER auth
-- trigger in §4, never by a client. UPDATE is COLUMN-level — the policies say
-- which ROWS, the grant says which COLUMNS, and nobody moves themselves into
-- another org.
grant  select                         on public.profiles to authenticated;
grant  select, insert, update, delete on public.profiles to service_role;
revoke insert, delete                 on public.profiles from authenticated;
revoke update                         on public.profiles from authenticated;
grant  update (full_name, status)     on public.profiles to authenticated;

-- roles: reference data, readable by anyone signed in
-- (roles_select_authenticated). Nobody writes it at runtime, service_role
-- included.
grant  select                         on public.roles to authenticated, service_role;
revoke insert, update, delete         on public.roles from authenticated, service_role;

-- user_roles: your own grants, plus org-admin management of your org's
-- (user_roles_select_own / _select_org_admin / _insert_org_admin /
-- _delete_org_admin). No UPDATE policy exists and therefore no UPDATE grant: a
-- role change is a delete plus an insert, which is what grant_user_role() and
-- revoke_user_role() do in 0014.
grant  select, insert, delete         on public.user_roles to authenticated;
grant  select, insert, update, delete on public.user_roles to service_role;
revoke update                         on public.user_roles from authenticated;

-- cohorts: org-wide read, staff write. All four verbs carry a policy.
grant  select, insert, update, delete on public.cohorts to authenticated, service_role;

-- cohort_members: your own membership, plus staff (cohort_members_select_own /
-- _select_staff / _insert_staff / _delete_staff). As with user_roles there is
-- no UPDATE policy — a membership is added or removed, never edited.
grant  select, insert, delete         on public.cohort_members to authenticated;
grant  select, insert, update, delete on public.cohort_members to service_role;
revoke update                         on public.cohort_members from authenticated;

-- audit_log: append-only. SELECT is intended — a user reads their own trail
-- (audit_log_select_own) and an org admin the org's (audit_log_select_org_admin).
-- Append-only means no UPDATE and no DELETE; it does not mean no SELECT.
-- Belt and braces (the triggers in §4 are the braces).
grant  select, insert                 on public.audit_log to authenticated, service_role;
revoke update, delete, truncate       on public.audit_log from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 7. record_audit_event — the only sanctioned way for the app to append
--    SECURITY INVOKER: RLS still applies, and actor_id/org_id are derived from
--    the session rather than taken from the caller (no spoofing).
-- -----------------------------------------------------------------------------
create or replace function public.record_audit_event(
  p_action     text,
  p_entity     text,
  p_entity_id  uuid default null,
  p_before     jsonb default null,
  p_after      jsonb default null,
  p_ip         inet default null,
  p_user_agent text default null
)
returns bigint
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
  v_id bigint;
begin
  if v_actor is null then
    raise exception 'record_audit_event requires an authenticated session'
      using errcode = '42501';
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id,
                                before_jsonb, after_jsonb, ip, user_agent)
  values (v_actor, app.current_org_id(), p_action, p_entity, p_entity_id,
          p_before, p_after, p_ip, p_user_agent)
  returning id into v_id;

  return v_id;
end;
$fn$;

revoke all on function public.record_audit_event(text, text, uuid, jsonb, jsonb, inet, text) from public;
grant execute on function public.record_audit_event(text, text, uuid, jsonb, jsonb, inet, text)
  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 8. Reference data — the role catalogue
-- -----------------------------------------------------------------------------
insert into public.roles (key, label, is_staff, sort_order) values
  ('super_admin',  'Super Admin',  true,  10),
  ('org_admin',    'Org Admin',    true,  20),
  ('examiner',     'Examiner',     true,  30),
  ('reviewer',     'Reviewer',     true,  40),
  ('grader',       'Grader',       true,  50),
  ('invigilator',  'Invigilator',  true,  60),
  ('analyst',      'Analyst',      true,  70),
  ('student',      'Student',      false, 80)
on conflict (key) do nothing;
