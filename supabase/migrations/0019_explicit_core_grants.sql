-- =============================================================================
-- 0019 — explicit DML grants on the six tables migration 0001 created
-- =============================================================================
--
-- Grants only. No table, no column, no function, no policy, no data.
--
-- ## The defect
--
-- 0001 §6 issued REVOKES and relied on Supabase's
--
--     alter default privileges … grant all on tables
--       to postgres, anon, authenticated, service_role
--
-- to supply the positive half. Under `supabase db reset` the statements run as
-- the role that configuration names, so the grants appear and everything works
-- — which is why ten passes of integration tests never noticed. Apply the same
-- migrations by hand in the hosted SQL Editor and the default-privilege
-- configuration does not apply to the role running them: the tables are created
-- with no `anon`/`authenticated`/`service_role` DML grant at all.
--
-- 0002 onward all grant explicitly (`grant select, insert, update, delete on
-- public.question_banks to authenticated;` and so on), so the damage is exactly
-- the seven tables 0001 creates and nothing else. On a hosted deployment the
-- visible symptom was that `select … from public.profiles` as `authenticated`
-- failed with 42501 "permission denied for table profiles" BEFORE RLS was
-- consulted — which `lib/auth/session.ts` runs on every authenticated request,
-- so every login reported "Signed in but no profile row exists."
--
-- ## What this migration does
--
-- Re-states 0001 §6's intent explicitly and per table. On a database where the
-- default privileges DID land it is almost entirely a no-op; the exception is
-- noted below. On one where they did not, it is the fix.
--
-- 0001 §6 has been corrected in place as well, so a fresh manual apply does not
-- reproduce this. That makes 0019 redundant for a brand-new database and
-- necessary for every database that has already run 0001 — which is the normal
-- shape of a grant fix and the reason it is a migration rather than an edit
-- alone.
--
-- ## The one deliberate narrowing
--
-- `public.user_roles` and `public.cohort_members` have no UPDATE policy: a role
-- grant and a cohort membership are added or removed, never edited in place
-- (which is also what 0014's grant_user_role() / revoke_user_role() do). The
-- Supabase default handed `authenticated` an UPDATE privilege on both anyway,
-- where it could never match a row. This migration withdraws it. Nothing in
-- `app/`, `lib/`, `worker/` or `tests/` performs either UPDATE.
--
-- ## Safety
--
-- * NO new session-reachable surface — every statement either restates a grant
--   0001 intended or removes one nothing uses. `anon` is re-revoked first.
-- * Idempotent: GRANT and REVOKE set a state rather than accumulating one.
-- * Rollback restores the two withdrawn UPDATE privileges and leaves the rest,
--   because re-granting what 0001 intended cannot be "undone" without breaking
--   the application.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. anon holds nothing on any of them — asserted first, so no intermediate
--    state of this transaction is wider than the final one.
-- -----------------------------------------------------------------------------
revoke all on public.orgs           from anon;
revoke all on public.profiles       from anon;
revoke all on public.roles          from anon;
revoke all on public.user_roles     from anon;
revoke all on public.cohorts        from anon;
revoke all on public.cohort_members from anon;
revoke all on public.audit_log      from anon;

-- -----------------------------------------------------------------------------
-- 2. The grants themselves. Each is annotated with the RLS policies that make
--    it safe, because a grant without a policy behind it is the thing this
--    migration exists to stop being implicit.
-- -----------------------------------------------------------------------------

-- orgs — orgs_select_own_org, orgs_update_by_admin. Provisioned out of band.
grant  select, update                 on public.orgs to authenticated;
grant  select, insert, update, delete on public.orgs to service_role;
revoke insert, delete                 on public.orgs from authenticated;

-- profiles — profiles_select_own, profiles_select_org_admin,
-- profiles_update_own, profiles_update_org_admin. Created by the SECURITY
-- DEFINER auth trigger, never by a client; UPDATE is column-level so a
-- candidate cannot move themselves into another org.
grant  select                         on public.profiles to authenticated;
grant  select, insert, update, delete on public.profiles to service_role;
revoke insert, delete                 on public.profiles from authenticated;
revoke update                         on public.profiles from authenticated;
grant  update (full_name, status)     on public.profiles to authenticated;

-- roles — roles_select_authenticated. Reference data; written by nobody.
grant  select                         on public.roles to authenticated, service_role;
revoke insert, update, delete         on public.roles from authenticated, service_role;

-- user_roles — user_roles_select_own, _select_org_admin, _insert_org_admin,
-- _delete_org_admin. No UPDATE policy, so no UPDATE grant (see header).
grant  select, insert, delete         on public.user_roles to authenticated;
grant  select, insert, update, delete on public.user_roles to service_role;
revoke update                         on public.user_roles from authenticated;

-- cohorts — cohorts_select_own_org, _insert_staff, _update_staff, _delete_admin.
grant  select, insert, update, delete on public.cohorts to authenticated, service_role;

-- cohort_members — cohort_members_select_own, _select_staff, _insert_staff,
-- _delete_staff. No UPDATE policy, so no UPDATE grant (see header).
grant  select, insert, delete         on public.cohort_members to authenticated;
grant  select, insert, update, delete on public.cohort_members to service_role;
revoke update                         on public.cohort_members from authenticated;

-- audit_log — audit_log_insert_self, audit_log_select_own,
-- audit_log_select_org_admin. Append-only means no UPDATE and no DELETE; it
-- does not mean no SELECT, and tests/integration/security-posture.test.ts
-- asserts (select, insert, update, delete) = (t, t, f, f) for authenticated.
grant  select, insert                 on public.audit_log to authenticated, service_role;
revoke update, delete, truncate       on public.audit_log from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 3. The same defect, one table further on — `public.exam_seb_configs` (0014)
-- -----------------------------------------------------------------------------
-- 0014 revokes it from `anon, authenticated` and says so loudly; what it never
-- does is grant it to `service_role`, which is left to the same default
-- privileges 0001 relied on. The table has a real direct reader:
-- `lib/services/seb/index.ts` loads `config_key` / `browser_exam_keys` with the
-- service client on every SEB-gated request.
--
-- That read ignores its error and falls back to `configKey: null`, so on a
-- database where the default did not land, SEB verification would quietly
-- behave as though no Browser Exam Key were configured — a security control
-- reading as "not switched on" because of a missing grant. Stated explicitly.
--
-- `public.result_deliveries` carries the same 0007 revoke and is left alone
-- here, on the reading that nothing touches it outside the SECURITY DEFINER RPCs
-- that own it.
--
-- CORRECTED BY 0021: that reading was wrong in two ways. The E2E and integration
-- suites read the ledger directly with the service client, and — more to the
-- point — the `service_role` half of this whole defect was never checked at all.
-- 0019's claim that the blast radius is "exactly the seven tables 0001 creates
-- and nothing else, because 0002 onward all grant explicitly" holds for
-- `authenticated` and NOT for `service_role`: twenty-eight tables, this one
-- included, left that role to the same default privileges. See 0021.
grant select, insert, update, delete on public.exam_seb_configs to service_role;
revoke all                           on public.exam_seb_configs from anon, authenticated;
