-- =============================================================================
-- 0002_question_bank.sql — Pass 1 (Question bank + import)
-- question_banks, questions, question_versions (immutable), media_assets.
--
-- Rules honoured here (docs/BUILD-SPEC.md §4, §5, §13):
--   * RLS is ENABLED on every table in this migration.
--   * A bank is visible and editable to its owner and to org admins of the same
--     org; everything below it (questions → versions) inherits that reach.
--   * answer_key_jsonb is NEVER selectable through the table API — not by a
--     student, not by an examiner, not by a buggy handler. The column SELECT
--     grant does not exist for `authenticated`. Authoring roles read a key only
--     through public.get_answer_key(), which checks role AND bank access.
--   * question_versions are immutable: no UPDATE/DELETE grant and statement-level
--     triggers that reject the attempt even for service_role.
--   * No unqualified DELETE/UPDATE anywhere.
--
-- Rollback: supabase/migrations/rollback/0002_question_bank.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------

create table public.question_banks (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs (id) on delete cascade,
  name        text not null check (length(btrim(name)) > 0 and length(name) <= 200),
  description text not null default '',
  owner_id    uuid not null references public.profiles (id) on delete restrict,
  status      text not null default 'active' check (status in ('active', 'archived')),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (org_id, name)
);
comment on table public.question_banks is
  'A collection of questions owned by an examiner. The authorisation root for everything beneath it.';

create table public.questions (
  id                 uuid primary key default gen_random_uuid(),
  bank_id            uuid not null references public.question_banks (id) on delete cascade,
  -- FK added after question_versions exists (the reference is circular).
  current_version_id uuid,
  tags               text[] not null default '{}',
  difficulty         integer check (difficulty between 1 and 5),
  status             text not null default 'draft'
                       check (status in ('draft', 'review', 'published', 'retired')),
  external_ref       text,
  created_by         uuid references public.profiles (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  -- Lets an import be idempotent per bank without trusting row order.
  unique (bank_id, external_ref)
);
comment on table public.questions is
  'A question identity. Content lives in immutable question_versions; current_version_id points at the live one.';

create table public.question_versions (
  id               uuid primary key default gen_random_uuid(),
  question_id      uuid not null references public.questions (id) on delete cascade,
  version          integer not null check (version >= 1),
  type             text not null
                     check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric')),
  stem_rich        text not null check (length(btrim(stem_rich)) > 0),
  payload_jsonb    jsonb not null default '{}'::jsonb,
  -- NEVER selectable through the table API. See the grants in §5.
  answer_key_jsonb jsonb not null,
  default_marks    numeric(8, 3) not null check (default_marks > 0),
  negative_marks   numeric(8, 3) not null default 0 check (negative_marks >= 0),
  created_by       uuid references public.profiles (id) on delete set null,
  created_at       timestamptz not null default now(),
  unique (question_id, version)
);
comment on table public.question_versions is
  'Immutable question content. Append a new version rather than editing one.';
comment on column public.question_versions.answer_key_jsonb is
  'Restricted: no SELECT grant for authenticated. Read via public.get_answer_key() only.';

alter table public.questions
  add constraint questions_current_version_fk
  foreign key (current_version_id) references public.question_versions (id) on delete set null;

create table public.media_assets (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs (id) on delete cascade,
  storage_key text not null unique,
  mime        text not null check (mime ~ '^[a-z]+/[a-z0-9.+-]+$'),
  bytes       bigint check (bytes >= 0),
  sha256      text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  alt_text    text not null default '',
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  -- Content-addressed: the same bytes are stored once per org.
  unique (org_id, sha256)
);

-- -----------------------------------------------------------------------------
-- 2. Indexes
-- -----------------------------------------------------------------------------
create index question_banks_org_idx        on public.question_banks (org_id);
create index question_banks_owner_idx      on public.question_banks (owner_id);
create index questions_bank_status_idx     on public.questions (bank_id, status);
-- docs/BUILD-SPEC.md §4: GIN index on questions(tags).
create index questions_tags_gin_idx        on public.questions using gin (tags);
create index question_versions_q_ver_idx   on public.question_versions (question_id, version desc);
create index media_assets_org_idx          on public.media_assets (org_id);

-- -----------------------------------------------------------------------------
-- 3. Authorisation predicates
--    SECURITY DEFINER + empty search_path, so a policy can walk bank → question
--    → version without recursing through those tables' own policies.
-- -----------------------------------------------------------------------------

-- The bank is the authorisation root: its owner, or an org admin of its org.
create or replace function app.can_access_bank(p_bank_id uuid)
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
      )
  );
$fn$;

-- Same reach, resolved from a question instead of a bank.
create or replace function app.can_access_question(p_question_id uuid)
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
      and app.can_access_bank(q.bank_id)
  );
$fn$;

-- May create and version questions. Students are never in this set.
create or replace function app.is_authoring_role()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(array['super_admin', 'org_admin', 'examiner', 'reviewer'], 'org', null);
$fn$;

revoke all on function app.can_access_bank(uuid) from public;
revoke all on function app.can_access_question(uuid) from public;
revoke all on function app.is_authoring_role() from public;
grant execute on function app.can_access_bank(uuid) to authenticated, service_role;
grant execute on function app.can_access_question(uuid) to authenticated, service_role;
grant execute on function app.is_authoring_role() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Triggers
-- -----------------------------------------------------------------------------
create trigger question_banks_set_updated_at
  before update on public.question_banks
  for each row execute function app.set_updated_at();

create trigger questions_set_updated_at
  before update on public.questions
  for each row execute function app.set_updated_at();

-- Immutability, enforced for everyone including service_role (triggers are not
-- bypassed the way RLS is). Reuses app.reject_mutation() from 0001_init.sql.
create trigger question_versions_no_update
  before update on public.question_versions
  for each statement execute function app.reject_mutation();

create trigger question_versions_no_delete
  before delete on public.question_versions
  for each statement execute function app.reject_mutation();

create trigger question_versions_no_truncate
  before truncate on public.question_versions
  for each statement execute function app.reject_mutation();

-- -----------------------------------------------------------------------------
-- 5. Grants — the answer-key guarantee lives here
-- -----------------------------------------------------------------------------
revoke all on public.question_banks    from anon, authenticated;
revoke all on public.questions         from anon, authenticated;
revoke all on public.question_versions from anon, authenticated;
revoke all on public.media_assets      from anon, authenticated;

grant select, insert, update, delete on public.question_banks to authenticated;
grant select, insert, update, delete on public.questions      to authenticated;
grant select, insert, update, delete on public.media_assets   to authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`. That default applies under
-- `supabase db reset` and NOT when these files are applied by hand in the hosted
-- SQL Editor, which is how twenty-eight tables came up with no DML grant for the
-- worker at all. See migration 0021.
grant select, insert, update, delete on public.question_banks to service_role;
grant select, insert, update, delete on public.questions      to service_role;
grant select, insert, update, delete on public.media_assets   to service_role;

-- question_versions: column-level SELECT that deliberately OMITS answer_key_jsonb.
-- A request for that column — including `select=*`, which PostgREST expands to
-- every column — is refused by Postgres itself, before RLS is even consulted.
grant select (
  id, question_id, version, type, stem_rich, payload_jsonb,
  default_marks, negative_marks, created_by, created_at
) on public.question_versions to authenticated;

-- INSERT may write the key (authoring), even though SELECT may never read it.
grant insert (
  id, question_id, version, type, stem_rich, payload_jsonb, answer_key_jsonb,
  default_marks, negative_marks, created_by, created_at
) on public.question_versions to authenticated;

-- `service_role` is the trusted backend role and reads the whole row, the key
-- included: grading is server-side by design, and the column-level grant above
-- is what keeps the key away from a SESSION. Stated explicitly (see 0021).
grant select, insert on public.question_versions to service_role;

-- Immutable: no UPDATE or DELETE grant at all, for anyone.
revoke update, delete, truncate on public.question_versions from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.question_banks    enable row level security;
alter table public.questions         enable row level security;
alter table public.question_versions enable row level security;
alter table public.media_assets      enable row level security;

-- question_banks ---------------------------------------------------------------
create policy question_banks_select on public.question_banks
  for select to authenticated
  using (
    org_id = app.current_org_id()
    and (owner_id = (select auth.uid()) or app.is_org_admin(org_id))
  );

create policy question_banks_insert on public.question_banks
  for insert to authenticated
  with check (
    org_id = app.current_org_id()
    and owner_id = (select auth.uid())
    and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', org_id)
  );

create policy question_banks_update on public.question_banks
  for update to authenticated
  using (
    org_id = app.current_org_id()
    and (owner_id = (select auth.uid()) or app.is_org_admin(org_id))
  )
  with check (
    org_id = app.current_org_id()
    and (owner_id = (select auth.uid()) or app.is_org_admin(org_id))
  );

-- Deleting a bank cascades to its questions, so it is an admin-only action.
create policy question_banks_delete on public.question_banks
  for delete to authenticated
  using (org_id = app.current_org_id() and app.is_org_admin(org_id));

-- questions ---------------------------------------------------------------------
create policy questions_select on public.questions
  for select to authenticated
  using (app.can_access_bank(bank_id));

create policy questions_insert on public.questions
  for insert to authenticated
  with check (app.can_access_bank(bank_id) and app.is_authoring_role());

create policy questions_update on public.questions
  for update to authenticated
  using (app.can_access_bank(bank_id) and app.is_authoring_role())
  with check (app.can_access_bank(bank_id) and app.is_authoring_role());

create policy questions_delete on public.questions
  for delete to authenticated
  using (app.can_access_bank(bank_id) and app.is_authoring_role());

-- question_versions ---------------------------------------------------------------
-- Row reach only; the answer-key column is held back by the grants in §5.
create policy question_versions_select on public.question_versions
  for select to authenticated
  using (app.can_access_question(question_id));

create policy question_versions_insert on public.question_versions
  for insert to authenticated
  with check (app.can_access_question(question_id) and app.is_authoring_role());

-- media_assets ---------------------------------------------------------------
create policy media_assets_select on public.media_assets
  for select to authenticated
  using (org_id = app.current_org_id());

create policy media_assets_insert on public.media_assets
  for insert to authenticated
  with check (org_id = app.current_org_id() and app.is_authoring_role());

create policy media_assets_update on public.media_assets
  for update to authenticated
  using (org_id = app.current_org_id() and app.is_authoring_role())
  with check (org_id = app.current_org_id() and app.is_authoring_role());

create policy media_assets_delete on public.media_assets
  for delete to authenticated
  using (org_id = app.current_org_id() and app.is_org_admin(org_id));

-- -----------------------------------------------------------------------------
-- 7. get_answer_key — the only path to an answer key
--    SECURITY DEFINER (it must read a column `authenticated` cannot select), so
--    it checks the caller explicitly: an authoring role AND access to the bank.
-- -----------------------------------------------------------------------------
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

  -- Order matters: role first, so a student learns nothing from the error.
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

-- -----------------------------------------------------------------------------
-- 8. publish_question_version — append a version and move the pointer atomically
--    SECURITY INVOKER: RLS applies to both statements. The UPDATE is qualified.
-- -----------------------------------------------------------------------------
create or replace function public.publish_question_version(
  p_question_id uuid,
  p_version_id  uuid
)
returns void
language plpgsql
security invoker
set search_path = ''
as $fn$
begin
  if not exists (
    select 1 from public.question_versions qv
    where qv.id = p_version_id and qv.question_id = p_question_id
  ) then
    raise exception 'version % does not belong to question %', p_version_id, p_question_id
      using errcode = '22023';
  end if;

  update public.questions
     set current_version_id = p_version_id,
         status = case when status = 'draft' then 'published' else status end
   where id = p_question_id;  -- qualified: never an unfiltered UPDATE
end;
$fn$;

revoke all on function public.publish_question_version(uuid, uuid) from public;
grant execute on function public.publish_question_version(uuid, uuid) to authenticated, service_role;
