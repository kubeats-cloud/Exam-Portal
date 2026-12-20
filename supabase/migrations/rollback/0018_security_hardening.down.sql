-- =============================================================================
-- 0018_security_hardening.down.sql — reverses the security-hardening revokes
--
-- ## Read this before running it
--
-- Rolling back RESTORES privileges that the audit took away. There is no data to
-- lose and no constraint to re-validate, so it cannot fail — which makes it more
-- dangerous than the usual rollback, not less: it quietly re-opens
--
--   * EXECUTE for PUBLIC on every function in `app` and `public`, and
--   * EXECUTE for `authenticated` on the mutating section sweeper.
--
-- The only legitimate reason to run this is to bisect a problem that this
-- migration is suspected of causing — most plausibly a trigger that stopped
-- firing. (It should not: PostgreSQL checks EXECUTE on a trigger function at
-- CREATE TRIGGER time, not when it fires, and the whole test suite exercises
-- those triggers.) Run it, confirm or clear the suspicion, and re-apply 0018.
--
-- `tests/integration/security-posture.test.ts` FAILS while this rollback is in
-- effect, by design: the guard asks the live database whether anon or PUBLIC can
-- execute anything, and after this it can. A red suite is the correct response
-- to a deployment in this state.
--
-- ## What is deliberately NOT restored
--
-- The exact pre-0018 ACLs were `proacl = NULL` on twelve trigger functions,
-- which is PostgreSQL's "owner + PUBLIC" default rather than an explicit grant.
-- `grant execute … to public` writes an EXPLICIT grant instead, so the ACLs will
-- read differently afterwards even though the effective privilege matches. That
-- difference is harmless and is noted so nobody mistakes it for drift.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Default privileges, back to the PostgreSQL/Supabase default
-- -----------------------------------------------------------------------------
alter default privileges for role postgres in schema app
  grant execute on functions to public;

alter default privileges for role postgres in schema public
  grant execute on functions to public;

-- -----------------------------------------------------------------------------
-- 2. The explicit grants
-- -----------------------------------------------------------------------------
grant execute on all functions in schema app to public;
grant execute on all functions in schema public to public;

grant execute on function app.close_expired_sections(uuid) to authenticated;

-- `anon` is NOT re-granted USAGE on `app`, and no `anon` EXECUTE is restored.
-- Neither existed before 0018 either: `anon` never had schema USAGE, and the
-- twelve functions were reachable to it only through the PUBLIC default, which
-- the statements above have just restored. Writing an explicit `anon` grant here
-- would create access this database has never had.

comment on schema app is
  'Internal predicates, trigger functions and sweepers. NOT exposed through '
  'PostgREST (see supabase/config.jsonc "schemas").';
