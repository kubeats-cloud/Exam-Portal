-- =============================================================================
-- 0022_candidate_provisioning.sql — creating candidate accounts from the
-- administrator console (parity backlog §E #1)
--
-- The Student management screen has said since the prototype port that
-- "candidates are provisioned by the university directory or on first
-- institutional sign-in, never from this console". That is the right default
-- for a university's own students and the wrong answer for the case this
-- portal is actually asked to serve: an EXTERNAL candidate, sitting an entrance
-- or a certification paper, who has no university email and will never appear
-- in the directory or at the identity provider.
--
-- So this migration adds the one authority that was missing, and nothing else:
-- an administrator of an organisation may create a candidate account IN THAT
-- ORGANISATION, and the act is audited inside the same transaction as the row.
--
-- ## What it does NOT add
--
-- It does not add a way to create STAFF. `provision_candidate()` grants exactly
-- one role, `student`, on exactly one scope, the caller's own organisation, and
-- the role key is a literal in the function body rather than a parameter —
-- there is no argument an elevation could travel in. Making somebody an
-- examiner stays where Pass 11 put it: `grant_user_role()`, from the roles
-- control on the same screen, with its reason recorded.
--
-- It does not add a way to overwrite an existing person. The function REFUSES
-- an id whose profile already carries a DIFFERENT organisation, and every
-- field it writes is written only where the stored value is EMPTY — so
-- "provision" can never silently move a candidate between tenants or rename an
-- account somebody is sitting an exam on. A duplicate address is skipped and
-- reported by the service above, never merged.
--
-- It does not create the AUTH user. That is `auth.admin.createUser()`, called
-- with the service-role key from `lib/services/candidates`, server-side, and it
-- cannot be reached from a session at all — a candidate account is an identity,
-- and minting identities is not an authority RLS can express. What this
-- migration does is decide, in Postgres, WHETHER the caller may ask for one and
-- then attach the result to their organisation under their own name.
--
-- PASS 3-15 SECURITY PATTERNS CARRIED FORWARD:
--   * Pass 5's TWO revokes on every new function: `from public, anon` and then
--     a narrow grant. Both are issued below.
--   * `app.is_system_caller()`, never `current_user` (Pass 4): the latter is
--     the function's OWNER inside a DEFINER body and enforces nothing.
--   * Every text column in a `returns table` is cast (Pass 5):
--     `auth.users.email` is `character varying`.
--   * No unqualified UPDATE/DELETE.
--   * The audit row is written INSIDE the function, in the same transaction as
--     the grant, so a provisioned candidate cannot exist without a trail.
--
-- Rollback: supabase/migrations/rollback/0022_candidate_provisioning.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The one new fact a profile has to hold
-- -----------------------------------------------------------------------------
-- A telephone number, because an external candidate's is often the only way an
-- invigilator can reach them on the morning of the paper — and because the bulk
-- sheet the registry already keeps has a column for it.
--
-- ORDINARY PROFILE DATA, deliberately. It is not a credential, not a second
-- factor and not a recovery channel: nothing in this portal sends to it, and
-- `lib/auth/mfa.ts` is TOTP. Storing it as anything more would be claiming a
-- capability that does not exist (Pass 6's inert-security-option rule).
alter table public.profiles
  add column if not exists phone text not null default '';

alter table public.profiles
  drop constraint if exists profiles_phone_check;

alter table public.profiles
  add constraint profiles_phone_check check (length(phone) <= 32);

comment on column public.profiles.phone is
  'Optional contact number. Ordinary profile data: never a credential, a second factor or a recovery channel.';

-- The column grant, re-stated in full rather than extended.
--
-- 0019's lesson is that a table's privileges must be WRITTEN DOWN and never
-- inherited; the same applies to a column list, which Postgres replaces rather
-- than merges. `full_name` and `status` are 0001's; `phone` joins them so that
-- `profiles_update_own` and `profiles_update_org_admin` can correct a number
-- that was typed in wrongly. Every other column stays unreachable from a
-- session, `org_id` above all.
revoke update on public.profiles from authenticated;
grant  update (full_name, status, phone) on public.profiles to authenticated;

-- -----------------------------------------------------------------------------
-- 2. May this caller provision, and into which organisation?
-- -----------------------------------------------------------------------------
-- Asked BEFORE any identity is created, which is the whole reason it is a
-- function of its own.
--
-- The alternative — create the auth user, then find out the caller is not an
-- administrator — leaves an orphan identity behind for every refused request,
-- and the service would have to delete it to clean up. Deciding first means the
-- refusal costs nothing and leaves nothing.
--
-- It also answers the second question in the same round trip. A super
-- administrator has authority everywhere and a HOME nowhere in particular, so
-- "which org does this candidate belong to" is a real question with a wrong
-- answer available (a global-scoped profile, which `profiles_select_org_admin`
-- would then hide from every administrator including the one who made it).
-- A caller with no organisation is refused, by name, rather than provisioning
-- something inert — the Pass 11 lesson about a safe default the database then
-- rejects.
create or replace function public.candidate_provisioning_scope()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_org  uuid := app.current_org_id();
  v_name text;
begin
  if not (app.is_system_caller() or app.is_org_admin(v_org)) then
    raise exception 'only an administrator may create candidate accounts'
      using errcode = '42501';
  end if;

  if v_org is null then
    raise exception 'your account is not attached to an organisation, so a candidate created here would belong to none; ask a super administrator to set your organisation first'
      using errcode = '22023';
  end if;

  select o.name into v_name from public.orgs o where o.id = v_org;

  return jsonb_build_object('orgId', v_org, 'orgName', coalesce(v_name, ''), 'serverNow', now());
end;
$fn$;

comment on function public.candidate_provisioning_scope() is
  'Refuses a non-administrator and returns the organisation a candidate created by this caller would belong to.';

-- -----------------------------------------------------------------------------
-- 3. Which of these addresses already has an account?
-- -----------------------------------------------------------------------------
-- The dry run's duplicate check.
--
-- ## The disclosure, stated
--
-- This tells an organisation's administrator that a given address already has a
-- portal account. It does NOT say whose, which organisation it belongs to, what
-- roles it holds or when it was created — the return is the subset of the
-- addresses they just typed, and nothing else.
--
-- That is information the commit would give them anyway, one row at a time, as
-- "skipped: already registered"; having it in the PREVIEW is what makes the
-- dry run honest, because a preview that reported fifty clean rows and then
-- created forty-eight would be the disagreement the whole dry-run/commit
-- pattern exists to prevent.
--
-- The input is capped so this cannot become a way to enumerate an address book
-- one request at a time: 1000 addresses is the bulk sheet's own ceiling, and a
-- caller has to be an administrator of an organisation to ask at all.
create or replace function public.candidate_emails_in_use(p_emails text[])
returns table (email text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_org uuid := app.current_org_id();
begin
  if not (app.is_system_caller() or app.is_org_admin(v_org)) then
    raise exception 'only an administrator may check candidate addresses'
      using errcode = '42501';
  end if;

  if p_emails is null or array_length(p_emails, 1) is null then
    return;
  end if;

  if array_length(p_emails, 1) > 1000 then
    raise exception 'too many addresses in one check (limit 1000)' using errcode = '22023';
  end if;

  return query
    -- `auth.users.email` is `character varying`; a `returns table (… text)`
    -- column list is matched BY TYPE, and the mismatch fails at runtime naming
    -- neither the column nor the reason (Pass 5).
    select lower(u.email)::text
    from auth.users u
    where lower(u.email) = any (select lower(e) from unnest(p_emails) as e);
end;
$fn$;

comment on function public.candidate_emails_in_use(text[]) is
  'The subset of the given addresses that already have a portal account. Administrators only; says nothing about whose.';

-- -----------------------------------------------------------------------------
-- 4. Attach a newly created identity to this organisation as a candidate
-- -----------------------------------------------------------------------------
-- Called with the ADMINISTRATOR'S OWN client, immediately after
-- `auth.admin.createUser()` has returned an id.
--
-- Running as the caller is what makes `auth.uid()` — and therefore
-- `audit_log.actor_id` and `user_roles.granted_by` — the administrator who
-- pressed the button rather than the service role that minted the identity.
-- A DEFINER wrapper called by the worker would have recorded "the system did
-- this", which is the one thing an audit of an exam board must not say.
--
-- SECURITY DEFINER all the same, because `authenticated` holds no INSERT on
-- `profiles` (0001, re-stated in 0019) and must not: a session that could
-- insert a profile row could attach one to any organisation it liked. The
-- authority is this function's, the identity is the caller's, and the two
-- checks below are what connects them.
create or replace function public.provision_candidate(
  p_user_id   uuid,
  p_email     text,
  p_full_name text default '',
  p_phone     text default ''
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_org      uuid := app.current_org_id();
  v_existing public.profiles%rowtype;
  v_email    text;
  v_created  boolean := false;
begin
  if not (app.is_system_caller() or app.is_org_admin(v_org)) then
    raise exception 'only an administrator may create candidate accounts'
      using errcode = '42501';
  end if;

  if v_org is null then
    raise exception 'your account is not attached to an organisation'
      using errcode = '22023';
  end if;

  -- The identity must exist and must be the one the caller just created. A
  -- random uuid is not provisionable: there is nothing to attach.
  select lower(u.email)::text into v_email from auth.users u where u.id = p_user_id;
  if v_email is null then
    raise exception 'no such account' using errcode = 'P0002';
  end if;

  if v_email is distinct from lower(btrim(p_email)) then
    raise exception 'the address does not match the account being provisioned'
      using errcode = '22023';
  end if;

  /*
    NEVER OVERWRITE.

    `handle_new_user` (0001) has already mirrored the auth row into `profiles`,
    so a row is expected here — what must not happen is this function being
    pointed at somebody ELSE'S established profile and quietly renaming it or
    moving it between organisations. A profile that already belongs to a
    different org is refused outright; one that already belongs to THIS org is
    left exactly as it is, and the caller is told it was already here.
  */
  select * into v_existing from public.profiles p where p.id = p_user_id;

  if v_existing.id is not null
     and v_existing.org_id is not null
     and v_existing.org_id <> v_org then
    raise exception 'that account already belongs to another organisation'
      using errcode = '23505';
  end if;

  if v_existing.id is null then
    insert into public.profiles (id, org_id, full_name, phone, status)
    values (p_user_id, v_org, btrim(coalesce(p_full_name, '')), btrim(coalesce(p_phone, '')), 'active')
    on conflict (id) do nothing;
    v_created := true;
  else
    /*
      The row `handle_new_user` (0001) has already written.

      It is the NORMAL case, not the exception: the trigger fires on the insert
      into `auth.users`, so by the time the service calls this function a
      profile always exists. An earlier draft treated that as "already
      established, leave it alone" and quietly dropped the telephone number for
      every candidate — the integration suite is what caught it.

      Filling a field in is not overwriting one. Each is written only where the
      stored value is EMPTY, so an established profile keeps every value it
      has: a name is never replaced, a number is never replaced, and an
      organisation is never moved (the refusal above has already run). The
      worst this can do to a row that was already somebody's is nothing at all.
    */
    update public.profiles
    set org_id    = coalesce(org_id, v_org),
        full_name = case when btrim(coalesce(full_name, '')) = ''
                         then btrim(coalesce(p_full_name, '')) else full_name end,
        phone     = case when btrim(coalesce(phone, '')) = ''
                         then btrim(coalesce(p_phone, '')) else phone end
    where id = p_user_id;

    /* "This provisioning established the profile", for the audit row. */
    v_created := v_existing.org_id is null
                 or btrim(coalesce(v_existing.full_name, '')) = '';
  end if;

  -- The role. `student`, scoped to this organisation, as a literal — there is
  -- no parameter an elevation could arrive in.
  insert into public.user_roles (user_id, role_key, scope_type, scope_id, granted_by)
  values (p_user_id, 'student', 'org', v_org, v_actor)
  on conflict do nothing;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_org, 'candidate.provision', 'profile', p_user_id,
    jsonb_build_object(
      'email', v_email,
      'fullName', btrim(coalesce(p_full_name, '')),
      'hasPhone', btrim(coalesce(p_phone, '')) <> '',
      'createdProfile', v_created,
      'roleKey', 'student',
      'scopeType', 'org',
      'scopeId', v_org
    )
  );

  return jsonb_build_object(
    'userId', p_user_id,
    'email', v_email,
    'orgId', v_org,
    'createdProfile', v_created,
    'serverNow', now()
  );
end;
$fn$;

comment on function public.provision_candidate(uuid, text, text, text) is
  'Attaches a newly created auth user to the calling administrator''s organisation as a student. Audited in the same transaction. Never overwrites an established profile.';

-- -----------------------------------------------------------------------------
-- 5. Grants — Pass 5's two revokes, then narrowly
-- -----------------------------------------------------------------------------
-- `revoke … from anon, authenticated` removes Supabase's named default-privilege
-- grants; `revoke … from public` removes SQL's own implicit grant to the PUBLIC
-- pseudo-role. Either alone leaves `anon` a path in.
revoke all on function public.candidate_provisioning_scope()                 from public, anon;
revoke all on function public.candidate_provisioning_scope()                 from authenticated;
revoke all on function public.candidate_emails_in_use(text[])                from public, anon;
revoke all on function public.candidate_emails_in_use(text[])                from authenticated;
revoke all on function public.provision_candidate(uuid, text, text, text)    from public, anon;
revoke all on function public.provision_candidate(uuid, text, text, text)    from authenticated;

-- All three refuse a non-administrator in their own bodies, so the grant is to
-- `authenticated` and the predicate is what narrows it — the same shape as
-- `grant_user_role()` (0014). `service_role` is granted because the integration
-- suite and any future maintenance script run as it.
grant execute on function public.candidate_provisioning_scope()              to authenticated, service_role;
grant execute on function public.candidate_emails_in_use(text[])             to authenticated, service_role;
grant execute on function public.provision_candidate(uuid, text, text, text) to authenticated, service_role;
