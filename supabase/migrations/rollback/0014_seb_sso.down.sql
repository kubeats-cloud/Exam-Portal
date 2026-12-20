-- =============================================================================
-- 0014_seb_sso.down.sql — reverses Pass 11
--
-- Drops the ten functions, the three tables and the two `app` predicates this
-- pass added. Nothing earlier is re-emitted, because Pass 11 replaced no
-- existing function: the SEB gate lives in the application's request path and the
-- SSO flow in its own route handlers, so a rollback removes a surface rather than
-- restoring a previous version of one.
--
-- ## What rolling back MEANS
--
--   * **Safe Exam Browser stops being enforced.** `settings_jsonb.seb` keeps
--     saying `require_seb: true` on any exam configured for it, and nothing reads
--     it — an exam that was locked down becomes an ordinary one. The pre-flight
--     below therefore REFUSES while a schedule is open on a SEB-required exam,
--     rather than quietly unlocking a sitting in progress.
--   * **Institutional logins stop working, and their mappings are destroyed.**
--     Dropping `sso_identities` unlinks every institutional account from its
--     portal user: the users, their roles and their exam history all survive, but
--     the next SSO login would provision a NEW user rather than recognising the
--     old one. That is a data loss a rollback cannot avoid and must not hide, so
--     it is stated here and the pre-flight reports how many links will go.
--
-- The audit trail survives all of it: `audit_log` is append-only and keeps every
-- `sso.provision`, `sso.login`, `sso.role_grant`, `role.grant`, `seb.accept` and
-- `seb.refuse` row written while the pass was applied.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight — never unlock a live sitting, and never drop links silently
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_live     integer;
  v_identities integer;
begin
  select count(*) into v_live
  from public.schedules s
  join public.exam_versions v on v.id = s.exam_version_id
  where s.status <> 'cancelled'
    and s.closes_at > now()
    and app.exam_requires_seb(v.id);

  if v_live > 0 then
    raise exception
      '% scheduled exam(s) still open require Safe Exam Browser. Rolling back would stop the '
      'lockdown being enforced while they are being sat. Wait for the windows to close, or '
      'turn require_seb off on those exam versions first.', v_live
      using errcode = '55006';
  end if;

  select count(*) into v_identities from public.sso_identities;
  if v_identities > 0 then
    raise notice
      'dropping % linked institutional identit(y|ies): the portal users and their roles survive, '
      'but the next SSO login will not recognise them', v_identities;
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. Functions
-- -----------------------------------------------------------------------------
drop function if exists public.revoke_user_role(uuid, text, text, uuid, text);
drop function if exists public.grant_user_role(uuid, text, text, uuid, text);
drop function if exists public.set_sso_role_mapping(uuid, text, text, text, text, text, uuid, boolean);
drop function if exists public.sso_role_mappings_for(uuid, text);
drop function if exists public.provision_sso_identity(uuid, text, text, text, uuid, jsonb, jsonb);
drop function if exists public.sso_user_for_subject(text, text);
drop function if exists public.record_seb_decision(uuid, boolean, text, jsonb, integer);
drop function if exists public.attempt_seb_requirement(uuid);
drop function if exists public.get_exam_seb_status(uuid);
drop function if exists public.set_exam_seb_config(uuid, text, text[], text, text, text, boolean);

-- -----------------------------------------------------------------------------
-- 3. Tables
-- -----------------------------------------------------------------------------
drop table if exists public.sso_role_mappings;
drop table if exists public.sso_identities;
drop table if exists public.exam_seb_configs;

-- -----------------------------------------------------------------------------
-- 4. The app predicates
--
--    LAST, because the pre-flight at the top of this file calls
--    `app.exam_requires_seb()`.
-- -----------------------------------------------------------------------------
drop function if exists app.exam_seb_key_count(uuid);
drop function if exists app.exam_requires_seb(uuid);
