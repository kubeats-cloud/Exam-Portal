-- =============================================================================
-- 0014_seb_sso.sql — Pass 11 (High-stakes access: SEB lockdown + SSO)
--
-- docs/BUILD-SPEC.md §14: "Pass 11 — High-stakes access: SEB lockdown
-- (server-side key verification) + SSO (OIDC/SAML; final IdP wiring at deploy)".
--
-- Three tables and the functions around them:
--
--   1. **`exam_seb_configs`** — the Safe Exam Browser SECRETS for one exam
--      version: the Config Key, the Browser Exam Keys, and the generated `.seb`
--      file. It has NO grant to `authenticated` at all, which is the whole
--      point: a candidate who can read the Config Key can compute valid request
--      hashes from an ordinary browser, so the key is protected by a missing
--      GRANT rather than by a careful query (Pass 1's answer-key rule, Pass 6's
--      "protect bytes with a table").
--   2. **`sso_identities`** — the mapping from an identity provider's subject to
--      a portal user. One row per (provider, subject), written only by the
--      server after it has VERIFIED a token.
--   3. **`sso_role_mappings`** — the role-provisioning rules: which verified
--      group claim grants which role, per org and per provider. Readable by the
--      org's staff, writable only through an audited RPC.
--
-- ## The split between POLICY and SECRET
--
-- The per-exam toggle (`require_seb`) lives in `exam_versions.settings_jsonb.seb`
-- and is frozen with the version, validated at publish, and visible to the
-- engine. The KEYS live here, in a table nothing with a session can read. Two
-- homes for one feature is deliberate: the policy must be immutable with the
-- paper, and the keys must be rotatable (a Browser Exam Key changes when the lab
-- upgrades SEB) and must never be readable by the people being examined.
--
-- ## What no claim may do
--
-- `provision_sso_identity()` takes the grants the SERVER decided on, after
-- `lib/engine/sso` validated the token's signature, issuer, audience, nonce and
-- expiry. It refuses `super_admin` and every `global` scope outright, whatever it
-- is handed: a directory group describes somebody's standing in one institution,
-- and the role that can grant roles in every org is an explicit administrator
-- action or nothing. That refusal is restated here as well as in the engine
-- because this function runs as `service_role` and is the last line.
--
-- Rollback: supabase/migrations/rollback/0014_seb_sso.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. exam_seb_configs — the keys, in a table no session can reach
-- -----------------------------------------------------------------------------
create table public.exam_seb_configs (
  exam_version_id    uuid primary key references public.exam_versions (id) on delete cascade,
  /**
   * The Config Key: SHA-256 of the exam's SEB configuration, as reported by the
   * SEB Config Tool. 64 lowercase hex characters.
   *
   * Nullable: an exam may verify on Browser Exam Keys alone, and a config row may
   * exist to hold the generated `.seb` file before any key has been copied out of
   * the Config Tool.
   */
  config_key         text check (config_key is null or config_key ~ '^[0-9a-f]{64}$'),
  /**
   * Browser Exam Keys — one per SEB BUILD in use at the centre.
   *
   * Plural, and that is not over-engineering: the BEK covers the SEB version as
   * well as the configuration, so a lab upgrading mid-season produces a second
   * valid key and an exam holding only the old one would refuse every candidate
   * on the upgraded machines.
   */
  browser_exam_keys  text[] not null default '{}',
  /** SHA-256 of the quit password, as SEB stores it. Never the plaintext. */
  quit_password_hash text check (quit_password_hash is null or quit_password_hash ~ '^[0-9a-f]{64}$'),
  /** The generated `.seb` plist, kept so the same bytes can be re-downloaded. */
  config_xml         text,
  /** Where the generated config sends SEB on launch. */
  start_url          text not null default '',
  created_by         uuid references public.profiles (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  /**
   * Every element is a 64-hex digest, and there are at most ten.
   *
   * Checked by joining the array and matching one regex rather than by
   * `not exists (select … from unnest(…))`: a CHECK constraint may not contain a
   * subquery at all, which Postgres reports as `0A000` at migration time. The
   * joined form reads oddly and is the only shape available — the alternative is
   * an IMMUTABLE helper function, which hides the rule one indirection away from
   * the column it governs.
   */
  constraint exam_seb_configs_bek_shape check (
    coalesce(array_length(browser_exam_keys, 1), 0) <= 10
    and array_to_string(browser_exam_keys, ',') ~ '^([0-9a-f]{64})?(,[0-9a-f]{64})*$'
  )
);

comment on table public.exam_seb_configs is
  'Safe Exam Browser keys for one exam version. NO grant to authenticated: a candidate holding the Config Key could forge a valid request hash.';
comment on column public.exam_seb_configs.config_key is
  'Taken from the SEB Config Tool for the generated .seb file. This application verifies with it; it does not derive it.';

create trigger exam_seb_configs_set_updated_at
  before update on public.exam_seb_configs
  for each row execute function app.set_updated_at();

-- -----------------------------------------------------------------------------
-- 2. sso_identities — the identity-mapping layer
--
--    Protocol-agnostic on purpose. OIDC is what Pass 11 builds and tests; SAML
--    and LDAP are adapters whose only job is to arrive at a verified
--    (provider, subject) pair, after which everything downstream is this table.
-- -----------------------------------------------------------------------------
create table public.sso_identities (
  id             uuid primary key default gen_random_uuid(),
  /** Provider slug, e.g. `oidc:university`. Matches the configured registry. */
  provider       text not null check (provider ~ '^(oidc|saml|ldap):[a-z0-9][a-z0-9_-]{1,48}$'),
  /**
   * The identity provider's stable identifier for this person — OIDC's `sub`.
   *
   * NEVER an email address. An address is reassigned when a student graduates and
   * a member of staff inherits it; a subject is not. Matching on the address is
   * how one person ends up holding another person's exam history.
   */
  subject        text not null check (length(btrim(subject)) between 1 and 255),
  user_id        uuid not null references public.profiles (id) on delete cascade,
  org_id         uuid references public.orgs (id) on delete set null,
  /** The address at link time, for a human reconciling an account later. */
  email          text,
  /** A minimal snapshot of the VERIFIED claims, for support and audit. */
  claims_jsonb   jsonb not null default '{}'::jsonb,
  linked_at      timestamptz not null default now(),
  last_login_at  timestamptz,
  login_count    integer not null default 0 check (login_count >= 0),
  /** One portal user per identity-provider subject. */
  unique (provider, subject)
);

comment on table public.sso_identities is
  'Maps an identity provider subject to a portal user. Written only by the server, after a token has been verified.';

create index sso_identities_user_idx on public.sso_identities (user_id);
create index sso_identities_org_idx  on public.sso_identities (org_id);

-- -----------------------------------------------------------------------------
-- 3. sso_role_mappings — which verified claim grants which role
-- -----------------------------------------------------------------------------
create table public.sso_role_mappings (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.orgs (id) on delete cascade,
  provider    text not null check (provider ~ '^(oidc|saml|ldap):[a-z0-9][a-z0-9_-]{1,48}$'),
  /** Which claim carries the group — configurable because every IdP differs. */
  claim       text not null default 'groups' check (claim ~ '^[A-Za-z0-9_.:/-]{1,64}$'),
  claim_value text not null check (length(btrim(claim_value)) between 1 and 255),
  role_key    text not null references public.roles (key) on delete restrict,
  scope_type  text not null default 'org' check (scope_type in ('org', 'exam', 'centre')),
  scope_id    uuid,
  created_by  uuid references public.profiles (id) on delete set null,
  created_at  timestamptz not null default now(),
  unique (org_id, provider, claim, claim_value, role_key),
  /**
   * The two refusals that are STRUCTURAL rather than configurable, restated from
   * lib/engine/sso: `super_admin` can grant roles in every org, so sourcing it
   * from a directory group would make whoever edits that group the owner of this
   * deployment; and `global` is not a scope an institution's directory is in a
   * position to assert. `scope_type` already excludes 'global' above — this is
   * the role half.
   */
  constraint sso_role_mappings_no_super_admin check (role_key <> 'super_admin')
);

comment on table public.sso_role_mappings is
  'Role provisioning rules: a verified group claim grants a role in one org. super_admin and global scope are refused by constraint.';

create index sso_role_mappings_lookup_idx
  on public.sso_role_mappings (org_id, provider, claim);

-- -----------------------------------------------------------------------------
-- 4. Grants and RLS
-- -----------------------------------------------------------------------------
revoke all on public.exam_seb_configs  from anon, authenticated;
revoke all on public.sso_identities    from anon, authenticated;
revoke all on public.sso_role_mappings from anon, authenticated;

-- `service_role` reads this table directly (lib/services/seb/index.ts loads
-- `config_key` / `browser_exam_keys` on every SEB-gated request) and the test
-- fixtures write it. Stated explicitly rather than left to Supabase's default
-- privileges: that reliance is what left 0001's tables ungranted on a database
-- whose migrations were applied by hand, and here the failure would be silent —
-- the read ignores its error and falls back to `configKey: null`, so SEB would
-- behave as though no Browser Exam Key were configured. See migration 0019.
grant select, insert, update, delete on public.exam_seb_configs to service_role;

/**
 * `exam_seb_configs` gets NO grant at all — not even SELECT.
 *
 * Every other table in this schema is protected by RLS; this one is protected by
 * being unreachable. RLS is enabled anyway, so that a future grant added by
 * accident still finds no policy to let it through.
 */
alter table public.exam_seb_configs enable row level security;

grant select on public.sso_identities    to authenticated;
grant select on public.sso_role_mappings to authenticated;

-- `service_role` stated explicitly, for the same reason the `exam_seb_configs`
-- grant above is: the OIDC callback provisions an identity and reads the role
-- mappings with the service client, before any session exists. See 0021.
grant select, insert, update, delete on public.sso_identities    to service_role;
grant select, insert, update, delete on public.sso_role_mappings to service_role;

alter table public.sso_identities    enable row level security;
alter table public.sso_role_mappings enable row level security;

-- A user sees which institutional account is linked to their own login.
create policy sso_identities_select_own on public.sso_identities
  for select to authenticated
  using (user_id = (select auth.uid()));

-- An org admin sees their own org's links, which is what support requires.
create policy sso_identities_select_admin on public.sso_identities
  for select to authenticated
  using (org_id is not null and app.is_org_admin(org_id));

-- Mappings are policy, not secrets: any staff member of the org may read them.
create policy sso_role_mappings_select_staff on public.sso_role_mappings
  for select to authenticated
  using (org_id = app.current_org_id() and app.is_staff());

-- No INSERT/UPDATE/DELETE policy on any of the three: every write goes through
-- an audited SECURITY DEFINER function below.

-- -----------------------------------------------------------------------------
-- 5. app predicates
-- -----------------------------------------------------------------------------

/**
 * How many usable SEB keys an exam version holds.
 *
 * A COUNT is not a secret — it is what the publish check and the staff console
 * need — but the keys are, so this returns a number and never a key. It answers 0
 * for a caller who cannot read the exam at all, rather than raising: the publish
 * path already refuses them, and a predicate that raises inside a policy is a
 * much worse thing than one that answers conservatively.
 */
create or replace function app.exam_seb_key_count(p_exam_version_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $fn$
  select case
    when not (app.can_read_exam_version(p_exam_version_id) or app.is_system_caller()) then 0
    else coalesce(
      (
        select (case when c.config_key is null then 0 else 1 end)
             + coalesce(array_length(c.browser_exam_keys, 1), 0)
        from public.exam_seb_configs c
        where c.exam_version_id = p_exam_version_id
      ),
      0
    )
  end;
$fn$;

/** True when this exam version's frozen settings require Safe Exam Browser. */
create or replace function app.exam_requires_seb(p_exam_version_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(
    (
      select lower(coalesce(v.settings_jsonb -> 'seb' ->> 'require_seb', '')) in ('true', 't', '1', 'yes')
      from public.exam_versions v
      where v.id = p_exam_version_id
    ),
    false
  );
$fn$;

revoke all on function app.exam_seb_key_count(uuid)  from public, anon;
revoke all on function app.exam_requires_seb(uuid)   from public, anon;
grant execute on function app.exam_seb_key_count(uuid) to authenticated, service_role;
grant execute on function app.exam_requires_seb(uuid)  to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. The SEB staff path: set the keys, read the status, download the config
-- -----------------------------------------------------------------------------

/**
 * Store or replace an exam version's SEB keys and generated configuration.
 *
 * Deliberately NOT frozen by publication, unlike the paper and its settings. A
 * Browser Exam Key changes when the lab upgrades Safe Exam Browser, and an exam
 * season that could not add the new key would have to be re-published — which
 * would mean a new exam version, new schedules and, for an exam already sat, an
 * impossibility. Every change is audited instead, with the key itself never
 * written into the audit row.
 */
create or replace function public.set_exam_seb_config(
  p_exam_version_id    uuid,
  p_config_key         text default null,
  p_browser_exam_keys  text[] default '{}',
  p_quit_password_hash text default null,
  p_config_xml         text default null,
  p_start_url          text default '',
  /**
   * Clearing a quit password has to be distinguishable from not mentioning one.
   *
   * Without this, a staff member rotating a Browser Exam Key would silently drop
   * the exam's quit password, because the obvious upsert overwrites every column
   * it is handed. `null` means "leave it alone" and this flag means "remove it" —
   * the same distinction `config_xml` makes by coalescing.
   */
  p_clear_quit_password boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_version  public.exam_versions%rowtype;
  v_org      uuid;
  v_existing public.exam_seb_configs%rowtype;
  v_keys     text[] := coalesce(p_browser_exam_keys, '{}');
begin
  select * into v_version from public.exam_versions v where v.id = p_exam_version_id;
  if v_version.id is null then
    raise exception 'exam version not found' using errcode = 'P0002';
  end if;

  select e.org_id into v_org from public.exams e where e.id = v_version.exam_id;

  -- Authoring authority over THIS exam, or the system. `app.is_authoring_role()`
  -- is the Pass 1 predicate; the org check keeps it inside the tenant.
  if not (
    app.is_system_caller()
    or (v_org is not null and v_org = app.current_org_id() and app.is_authoring_role())
  ) then
    raise exception 'your roles do not permit configuring this exam' using errcode = '42501';
  end if;

  if p_config_key is not null and p_config_key !~ '^[0-9a-f]{64}$' then
    raise exception
      'a Config Key is 64 lowercase hex characters, as reported by the SEB Config Tool'
      using errcode = '22023';
  end if;

  select * into v_existing
  from public.exam_seb_configs c where c.exam_version_id = p_exam_version_id;

  insert into public.exam_seb_configs as c (
    exam_version_id, config_key, browser_exam_keys, quit_password_hash, config_xml,
    start_url, created_by
  )
  values (
    p_exam_version_id, p_config_key, v_keys, p_quit_password_hash, p_config_xml,
    coalesce(p_start_url, ''), v_actor
  )
  on conflict (exam_version_id) do update
    set config_key         = excluded.config_key,
        browser_exam_keys  = excluded.browser_exam_keys,
        quit_password_hash = case
                               when p_clear_quit_password then null
                               else coalesce(p_quit_password_hash, c.quit_password_hash)
                             end,
        config_xml         = coalesce(excluded.config_xml, c.config_xml),
        start_url          = case
                               when coalesce(excluded.start_url, '') = '' then c.start_url
                               else excluded.start_url
                             end;

  /**
   * The audit row records THAT the keys changed and never WHAT they are.
   *
   * An append-only log readable by org admins is exactly the wrong place to keep
   * a secret whose only job is to be unknown to the people being examined.
   */
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (
    v_actor, v_org, 'seb.config_set', 'exam_version', p_exam_version_id,
    jsonb_build_object(
      'hadConfigKey', v_existing.config_key is not null,
      'browserExamKeyCount', coalesce(array_length(v_existing.browser_exam_keys, 1), 0)
    ),
    jsonb_build_object(
      'hasConfigKey', p_config_key is not null,
      'browserExamKeyCount', coalesce(array_length(v_keys, 1), 0),
      'hasQuitPassword', p_quit_password_hash is not null and not p_clear_quit_password,
      'configGenerated', p_config_xml is not null
    )
  );

  return jsonb_build_object(
    'examVersionId', p_exam_version_id,
    'hasConfigKey', p_config_key is not null,
    'browserExamKeyCount', coalesce(array_length(v_keys, 1), 0),
    'keyCount', app.exam_seb_key_count(p_exam_version_id),
    'serverNow', now()
  );
end;
$fn$;

/**
 * What the staff console shows: whether keys exist, never what they are.
 *
 * Returning `hasConfigKey` rather than `configKey` is the whole discipline of
 * this pass in one function signature.
 */
create or replace function public.get_exam_seb_status(p_exam_version_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_version public.exam_versions%rowtype;
  v_org     uuid;
  v_config  public.exam_seb_configs%rowtype;
begin
  select * into v_version from public.exam_versions v where v.id = p_exam_version_id;
  if v_version.id is null then
    raise exception 'exam version not found' using errcode = 'P0002';
  end if;

  select e.org_id into v_org from public.exams e where e.id = v_version.exam_id;

  if not (
    app.is_system_caller()
    or (v_org is not null and v_org = app.current_org_id() and app.is_staff())
  ) then
    raise exception 'your roles do not permit reading this exam' using errcode = '42501';
  end if;

  select * into v_config
  from public.exam_seb_configs c where c.exam_version_id = p_exam_version_id;

  return jsonb_build_object(
    'examVersionId', p_exam_version_id,
    'requireSeb', app.exam_requires_seb(p_exam_version_id),
    'hasConfigKey', v_config.config_key is not null,
    'browserExamKeyCount', coalesce(array_length(v_config.browser_exam_keys, 1), 0),
    'hasQuitPassword', v_config.quit_password_hash is not null,
    'hasGeneratedConfig', v_config.config_xml is not null,
    'startUrl', coalesce(v_config.start_url, ''),
    'updatedAt', v_config.updated_at,
    'serverNow', now()
  );
end;
$fn$;

/**
 * What the RUNNER is told: that SEB is required, and what to say about it.
 *
 * Granted to `authenticated` and carrying no key, because the candidate's own
 * browser has to be able to render the "open this in Safe Exam Browser" screen —
 * and because a client that could ask for the key would make the whole mechanism
 * pointless.
 */
create or replace function public.attempt_seb_requirement(p_attempt_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_attempt  public.attempts%rowtype;
  v_settings jsonb;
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

  select coalesce(v.settings_jsonb -> 'seb', '{}'::jsonb) into v_settings
  from public.exam_versions v where v.id = v_attempt.exam_version_id;

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'required', app.exam_requires_seb(v_attempt.exam_version_id),
    'allowJsApi', coalesce(
      lower(coalesce(v_settings ->> 'allow_js_api', '')) not in ('false', 'f', '0', 'no'),
      true
    ),
    'downloadNote', coalesce(v_settings ->> 'download_note', ''),
    'quitPasswordSet', lower(coalesce(v_settings ->> 'quit_password_set', '')) in ('true', 't', '1'),
    'serverNow', now()
  );
end;
$fn$;

/**
 * Record a SEB accept or refuse, COALESCED.
 *
 * An exam request happens many times a minute per candidate, so auditing every
 * accepted one would bury the log it is meant to make readable. This writes a row
 * when the DECISION CHANGES, and at most one per window otherwise — the same
 * shape Pass 5 gave `record_integrity_event()`, and for the same reason: the
 * engine owns how long the window is and Postgres applies it atomically, because
 * a check in Node cannot stop two simultaneous requests both writing.
 *
 * `service_role` only: a SEB verdict is the server's, and a session that could
 * write one could write itself an acceptance.
 */
create or replace function public.record_seb_decision(
  p_attempt_id   uuid,
  p_accepted     boolean,
  p_reason       text default null,
  p_detail       jsonb default '{}'::jsonb,
  p_coalesce_sec integer default 300
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt public.attempts%rowtype;
  v_action  text := case when p_accepted then 'seb.accept' else 'seb.refuse' end;
  v_last    record;
  v_write   boolean := true;
begin
  if not app.is_system_caller() then
    raise exception 'only the system may record a Safe Exam Browser decision'
      using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  select l.action, l.ts into v_last
  from public.audit_log l
  where l.entity = 'attempt'
    and l.entity_id = p_attempt_id
    and l.action in ('seb.accept', 'seb.refuse')
  order by l.id desc
  limit 1;

  -- Same decision, inside the window: say nothing. A change of decision always
  -- writes, because "this candidate started being refused" is the event.
  if v_last.action is not null
     and v_last.action = v_action
     and p_coalesce_sec > 0
     and v_last.ts > now() - make_interval(secs => p_coalesce_sec) then
    v_write := false;
  end if;

  if v_write then
    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    values (
      v_attempt.user_id, v_attempt.org_id, v_action, 'attempt', p_attempt_id,
      coalesce(p_detail, '{}'::jsonb)
        || jsonb_build_object('reason', p_reason, 'accepted', p_accepted)
    );
  end if;

  return jsonb_build_object('recorded', v_write, 'action', v_action, 'serverNow', now());
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 7. The SSO path
-- -----------------------------------------------------------------------------

/**
 * Which portal user an identity-provider subject maps to.
 *
 * `service_role` only. The callback runs server-side with no session yet — there
 * IS no `auth.uid()` at this point in a login — so this cannot be an
 * ownership-checked function, and it must therefore be unreachable from a
 * session: a candidate able to ask "who is subject X" could enumerate the
 * directory.
 */
create or replace function public.sso_user_for_subject(
  p_provider text,
  p_subject  text
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_identity public.sso_identities%rowtype;
  v_profile  public.profiles%rowtype;
begin
  if not app.is_system_caller() then
    raise exception 'only the system may resolve an SSO subject' using errcode = '42501';
  end if;

  select * into v_identity
  from public.sso_identities i
  where i.provider = p_provider and i.subject = p_subject;

  if v_identity.id is null then
    return jsonb_build_object('found', false);
  end if;

  select * into v_profile from public.profiles p where p.id = v_identity.user_id;

  return jsonb_build_object(
    'found', true,
    'userId', v_identity.user_id,
    'orgId', v_identity.org_id,
    'status', v_profile.status,
    'linkedAt', v_identity.linked_at,
    'loginCount', v_identity.login_count,
    'roles', coalesce(
      (
        select jsonb_agg(distinct ur.role_key)
        from public.user_roles ur where ur.user_id = v_identity.user_id
      ),
      '[]'::jsonb
    )
  );
end;
$fn$;

/**
 * Link an identity and apply the grants the server decided on.
 *
 * One transaction: the identity row, the role grants, and the audit of both. If
 * any part fails, a half-provisioned user does not exist.
 *
 * ## What this function refuses, whatever it is handed
 *
 * `super_admin` and `global` scope, always. The engine refuses them too
 * (`canElevateFromClaim`), and the table refuses `super_admin` by constraint —
 * three layers for one rule, because the failure mode is somebody who can edit a
 * directory group taking over the deployment, and because this function runs as
 * `service_role` and is the last thing between a claim and a grant.
 */
create or replace function public.provision_sso_identity(
  p_user_id   uuid,
  p_provider  text,
  p_subject   text,
  p_email     text default null,
  p_org_id    uuid default null,
  p_claims    jsonb default '{}'::jsonb,
  /** `[{"roleKey":"student","scopeType":"org","scopeId":"…"}]` — the engine's decision. */
  p_grants    jsonb default '[]'::jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_grant     jsonb;
  v_role      text;
  v_scope     text;
  v_scope_id  uuid;
  v_granted   jsonb := '[]'::jsonb;
  v_refused   jsonb := '[]'::jsonb;
  v_identity  public.sso_identities%rowtype;
  v_first     boolean;
begin
  if not app.is_system_caller() then
    raise exception 'only the system may provision an SSO identity' using errcode = '42501';
  end if;

  if not exists (select 1 from public.profiles p where p.id = p_user_id) then
    raise exception 'no profile exists for this user' using errcode = 'P0002';
  end if;

  select * into v_identity
  from public.sso_identities i
  where i.provider = p_provider and i.subject = p_subject;

  v_first := v_identity.id is null;

  if v_first then
    insert into public.sso_identities (provider, subject, user_id, org_id, email, claims_jsonb, last_login_at, login_count)
    values (p_provider, p_subject, p_user_id, p_org_id, p_email, coalesce(p_claims, '{}'::jsonb), now(), 1)
    returning * into v_identity;
  else
    if v_identity.user_id <> p_user_id then
      /**
       * The subject is already linked to a DIFFERENT portal user.
       *
       * Never silently re-point it: that would move one person's exam history to
       * another account on the strength of a login. A human has to resolve it.
       */
      raise exception
        'this institutional account is already linked to another portal user; an administrator must unlink it first'
        using errcode = '23505';
    end if;

    update public.sso_identities
       set last_login_at = now(),
           login_count   = login_count + 1,
           email         = coalesce(p_email, email),
           claims_jsonb  = coalesce(p_claims, claims_jsonb),
           org_id        = coalesce(org_id, p_org_id)
     where id = v_identity.id
     returning * into v_identity;
  end if;

  -- Give the profile its org if it has none. Qualified, single row.
  if p_org_id is not null then
    update public.profiles
       set org_id = p_org_id
     where id = p_user_id and org_id is null;
  end if;

  for v_grant in select * from jsonb_array_elements(coalesce(p_grants, '[]'::jsonb))
  loop
    v_role     := v_grant ->> 'roleKey';
    v_scope    := coalesce(v_grant ->> 'scopeType', 'org');
    v_scope_id := nullif(v_grant ->> 'scopeId', '')::uuid;

    if v_role = 'super_admin' then
      v_refused := v_refused || jsonb_build_object(
        'roleKey', v_role,
        'reason', 'super_admin is never granted from an identity-provider claim'
      );
      continue;
    end if;

    if v_scope = 'global' then
      v_refused := v_refused || jsonb_build_object(
        'roleKey', v_role,
        'reason', 'a global role is never granted from an identity-provider claim'
      );
      continue;
    end if;

    if v_scope <> 'global' and v_scope_id is null then
      v_refused := v_refused || jsonb_build_object(
        'roleKey', v_role, 'reason', format('a %s-scoped grant must name its scope', v_scope)
      );
      continue;
    end if;

    if not exists (select 1 from public.roles r where r.key = v_role) then
      v_refused := v_refused || jsonb_build_object(
        'roleKey', v_role, 'reason', 'unknown role'
      );
      continue;
    end if;

    insert into public.user_roles (user_id, role_key, scope_type, scope_id, granted_by)
    values (p_user_id, v_role, v_scope, v_scope_id, null)
    on conflict do nothing;

    if found then
      v_granted := v_granted || jsonb_build_object(
        'roleKey', v_role, 'scopeType', v_scope, 'scopeId', v_scope_id
      );

      insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
      values (
        null, p_org_id, 'sso.role_grant', 'profile', p_user_id,
        jsonb_build_object(
          'provider', p_provider, 'roleKey', v_role,
          'scopeType', v_scope, 'scopeId', v_scope_id,
          'source', case when (v_grant ->> 'claimValue') is null or v_grant ->> 'claimValue' = ''
                         then 'default' else 'claim' end,
          'claim', v_grant ->> 'claim',
          'claimValue', v_grant ->> 'claimValue'
        )
      );
    end if;
  end loop;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    p_user_id, p_org_id,
    case when v_first then 'sso.provision' else 'sso.login' end,
    'profile', p_user_id,
    jsonb_build_object(
      'provider', p_provider,
      'subject', p_subject,
      'emailVerified', p_claims ->> 'email_verified',
      'granted', v_granted,
      'refused', v_refused,
      'loginCount', v_identity.login_count
    )
  );

  return jsonb_build_object(
    'userId', p_user_id,
    'provider', p_provider,
    'firstLogin', v_first,
    'granted', v_granted,
    'refused', v_refused,
    'loginCount', v_identity.login_count,
    'serverNow', now()
  );
end;
$fn$;

/** The mappings for one org and provider — read by the callback as the system. */
create or replace function public.sso_role_mappings_for(
  p_org_id   uuid,
  p_provider text
)
returns table (claim text, claim_value text, role_key text, scope_type text, scope_id uuid)
language sql
stable
security definer
set search_path = ''
as $fn$
  select m.claim, m.claim_value, m.role_key, m.scope_type, m.scope_id
  from public.sso_role_mappings m
  where m.org_id = p_org_id
    and m.provider = p_provider
    and app.is_system_caller()
  order by m.claim, m.claim_value, m.role_key;
$fn$;

/**
 * Create or remove a mapping. An org admin's action, audited.
 *
 * `p_remove` rather than a second function, so that adding and removing a rule
 * are one audited code path with one authorisation check.
 */
create or replace function public.set_sso_role_mapping(
  p_org_id      uuid,
  p_provider    text,
  p_claim       text,
  p_claim_value text,
  p_role_key    text,
  p_scope_type  text default 'org',
  p_scope_id    uuid default null,
  p_remove      boolean default false
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
  v_id    uuid;
  v_scope uuid := coalesce(p_scope_id, case when p_scope_type = 'org' then p_org_id else null end);
begin
  if not (app.is_system_caller() or app.is_org_admin(p_org_id)) then
    raise exception 'only an administrator of this organisation may change its SSO role mappings'
      using errcode = '42501';
  end if;

  if p_role_key = 'super_admin' then
    raise exception
      'super_admin is never granted from an identity-provider claim; grant it explicitly instead'
      using errcode = '42501';
  end if;

  if p_scope_type = 'global' then
    raise exception
      'a claim mapping cannot grant a global role: a directory speaks for one organisation'
      using errcode = '42501';
  end if;

  if p_remove then
    delete from public.sso_role_mappings m
     where m.org_id = p_org_id
       and m.provider = p_provider
       and m.claim = p_claim
       and m.claim_value = p_claim_value
       and m.role_key = p_role_key
     returning m.id into v_id;
  else
    insert into public.sso_role_mappings
      (org_id, provider, claim, claim_value, role_key, scope_type, scope_id, created_by)
    values
      (p_org_id, p_provider, p_claim, p_claim_value, p_role_key, p_scope_type, v_scope, v_actor)
    on conflict (org_id, provider, claim, claim_value, role_key) do update
      set scope_type = excluded.scope_type,
          scope_id   = excluded.scope_id
    returning id into v_id;
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, p_org_id,
    case when p_remove then 'sso.mapping_remove' else 'sso.mapping_set' end,
    'sso_role_mapping', v_id,
    jsonb_build_object(
      'provider', p_provider, 'claim', p_claim, 'claimValue', p_claim_value,
      'roleKey', p_role_key, 'scopeType', p_scope_type, 'scopeId', v_scope
    )
  );

  return jsonb_build_object(
    'id', v_id,
    'removed', p_remove,
    'found', v_id is not null,
    'serverNow', now()
  );
end;
$fn$;

/**
 * The EXPLICIT administrator path for role elevation.
 *
 * The brief's other half: "role elevation (staff) is an explicit admin action or
 * a verified IdP group claim". This is the admin action, and it is the only path
 * by which `super_admin` can ever be granted — a claim cannot reach it at all.
 * Audited with the reason, because "who made this person an examiner, and why" is
 * the question an audit of an exam board actually asks.
 */
create or replace function public.grant_user_role(
  p_user_id    uuid,
  p_role_key   text,
  p_scope_type text default 'org',
  p_scope_id   uuid default null,
  p_reason     text default ''
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor  uuid := (select auth.uid());
  v_target public.profiles%rowtype;
  v_scope  uuid := p_scope_id;
begin
  select * into v_target from public.profiles p where p.id = p_user_id;
  if v_target.id is null then
    raise exception 'no profile exists for this user' using errcode = 'P0002';
  end if;

  if p_scope_type = 'org' and v_scope is null then v_scope := v_target.org_id; end if;

  /**
   * Only a SUPER ADMIN may grant a global role or `super_admin` itself.
   *
   * An org admin can staff their own organisation and nothing beyond it: the
   * authority to grant authority across orgs has to come from above the org.
   */
  if p_role_key = 'super_admin' or p_scope_type = 'global' then
    if not (app.is_system_caller() or app.has_role(array['super_admin'], 'global', null)) then
      raise exception 'only a super administrator may grant a global role' using errcode = '42501';
    end if;
  elsif not (app.is_system_caller() or app.is_org_admin(v_target.org_id)) then
    raise exception 'only an administrator of this user''s organisation may grant a role'
      using errcode = '42501';
  end if;

  if p_scope_type <> 'global' and v_scope is null then
    raise exception 'a %-scoped grant must name its scope', p_scope_type using errcode = '22023';
  end if;

  insert into public.user_roles (user_id, role_key, scope_type, scope_id, granted_by)
  values (p_user_id, p_role_key, p_scope_type, case when p_scope_type = 'global' then null else v_scope end, v_actor)
  on conflict do nothing;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_target.org_id, 'role.grant', 'profile', p_user_id,
    jsonb_build_object(
      'roleKey', p_role_key, 'scopeType', p_scope_type, 'scopeId', v_scope,
      'reason', coalesce(p_reason, ''), 'source', 'admin'
    )
  );

  return jsonb_build_object('userId', p_user_id, 'roleKey', p_role_key, 'serverNow', now());
end;
$fn$;

/** The counterpart. Removing authority is as auditable as granting it. */
create or replace function public.revoke_user_role(
  p_user_id    uuid,
  p_role_key   text,
  p_scope_type text default 'org',
  p_scope_id   uuid default null,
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
  v_target  public.profiles%rowtype;
  v_scope   uuid := p_scope_id;
  v_removed integer := 0;
begin
  select * into v_target from public.profiles p where p.id = p_user_id;
  if v_target.id is null then
    raise exception 'no profile exists for this user' using errcode = 'P0002';
  end if;

  if p_scope_type = 'org' and v_scope is null then v_scope := v_target.org_id; end if;

  if p_role_key = 'super_admin' or p_scope_type = 'global' then
    if not (app.is_system_caller() or app.has_role(array['super_admin'], 'global', null)) then
      raise exception 'only a super administrator may revoke a global role' using errcode = '42501';
    end if;
  elsif not (app.is_system_caller() or app.is_org_admin(v_target.org_id)) then
    raise exception 'only an administrator of this user''s organisation may revoke a role'
      using errcode = '42501';
  end if;

  delete from public.user_roles ur
   where ur.user_id = p_user_id
     and ur.role_key = p_role_key
     and ur.scope_type = p_scope_type
     and ur.scope_id is not distinct from (case when p_scope_type = 'global' then null else v_scope end);

  get diagnostics v_removed = row_count;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (
    v_actor, v_target.org_id, 'role.revoke', 'profile', p_user_id,
    jsonb_build_object('roleKey', p_role_key, 'scopeType', p_scope_type, 'scopeId', v_scope),
    jsonb_build_object('removed', v_removed, 'reason', coalesce(p_reason, ''))
  );

  return jsonb_build_object('userId', p_user_id, 'removed', v_removed, 'serverNow', now());
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 8. Grants — BOTH revokes on every new function
--
--    `revoke … from anon, authenticated` removes Supabase's named
--    default-privilege grants; `revoke … from public` removes SQL's own implicit
--    grant to the PUBLIC pseudo-role. Either alone leaves `anon` a path in — the
--    trap that has now bitten in Passes 3, 5 and 8, and the reason the live probe
--    in tests/integration/seb-sso.test.ts asks the database rather than trusting
--    this list.
--
--    The SSO functions are service_role ONLY. They run during a login, when there
--    is no session to authorise against, so they cannot be ownership-checked —
--    which means they must be unreachable from a session entirely.
-- -----------------------------------------------------------------------------
revoke all on function public.set_exam_seb_config(uuid, text, text[], text, text, text, boolean)
  from public, anon;
revoke all on function public.get_exam_seb_status(uuid)         from public, anon;
revoke all on function public.attempt_seb_requirement(uuid)     from public, anon;
revoke all on function public.record_seb_decision(uuid, boolean, text, jsonb, integer)
  from public, anon, authenticated;
revoke all on function public.sso_user_for_subject(text, text)  from public, anon, authenticated;
revoke all on function public.provision_sso_identity(uuid, text, text, text, uuid, jsonb, jsonb)
  from public, anon, authenticated;
revoke all on function public.sso_role_mappings_for(uuid, text) from public, anon, authenticated;
revoke all on function public.set_sso_role_mapping(uuid, text, text, text, text, text, uuid, boolean)
  from public, anon;
revoke all on function public.grant_user_role(uuid, text, text, uuid, text)  from public, anon;
revoke all on function public.revoke_user_role(uuid, text, text, uuid, text) from public, anon;

grant execute on function public.set_exam_seb_config(uuid, text, text[], text, text, text, boolean)
  to authenticated, service_role;
grant execute on function public.get_exam_seb_status(uuid)     to authenticated, service_role;
grant execute on function public.attempt_seb_requirement(uuid) to authenticated, service_role;
grant execute on function public.record_seb_decision(uuid, boolean, text, jsonb, integer)
  to service_role;
grant execute on function public.sso_user_for_subject(text, text) to service_role;
grant execute on function public.provision_sso_identity(uuid, text, text, text, uuid, jsonb, jsonb)
  to service_role;
grant execute on function public.sso_role_mappings_for(uuid, text) to service_role;
grant execute on function public.set_sso_role_mapping(uuid, text, text, text, text, text, uuid, boolean)
  to authenticated, service_role;
grant execute on function public.grant_user_role(uuid, text, text, uuid, text)
  to authenticated, service_role;
grant execute on function public.revoke_user_role(uuid, text, text, uuid, text)
  to authenticated, service_role;
