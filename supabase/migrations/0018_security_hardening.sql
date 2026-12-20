-- =============================================================================
-- 0018_security_hardening.sql — the security-hardening pass
--
-- Two findings from the live audit, and one change that stops the class coming
-- back. No table, no column, no new function: this migration only takes
-- privileges AWAY.
--
-- -----------------------------------------------------------------------------
-- F-06 — the `app` schema never got the Pass 5 "two revokes" treatment
-- -----------------------------------------------------------------------------
-- Pass 5 established that a function needs BOTH `revoke … from anon,
-- authenticated` (Supabase's named default-privilege grants) AND `revoke … from
-- public` (SQL's own implicit grant to the PUBLIC pseudo-role). Every pass since
-- has applied that to `public` — and the live probe proves it worked: 0 of 92
-- functions in `public` are reachable by `anon` or by `PUBLIC`.
--
-- Nobody ever pointed the rule at the `app` schema. Probing it found 12
-- functions carrying `proacl = NULL`, which means the PostgreSQL default of
-- owner + PUBLIC — so `has_function_privilege('anon', …)` answered TRUE for all
-- twelve.
--
-- ## Why this was not exploitable, stated honestly
--
-- Two independent reasons, both verified live rather than assumed:
--
--   1. `anon` has no USAGE on the `app` schema (`has_schema_privilege('anon',
--      'app','usage')` = false), so it cannot name anything inside it; and
--   2. all twelve return `trigger`, and PostgreSQL refuses to call a trigger
--      function directly ("can only be called as a trigger").
--
-- It is therefore a defence-in-depth gap, not a live hole — and it is fixed
-- because "unreachable for two other reasons" is exactly the argument that
-- stops being true when somebody later grants USAGE for an unrelated reason.
--
-- ## Why revoking is safe for the triggers
--
-- PostgreSQL checks EXECUTE on a trigger function at CREATE TRIGGER time, not
-- when the trigger fires. The append-only guards, the updated_at stamps and the
-- finalise guards all keep working; the whole test suite fires them constantly,
-- which is the proof.
--
-- The `app` RLS helpers (`can_read_bank`, `is_staff`, …) are NOT touched: they
-- carry EXPLICIT `authenticated` and `service_role` grants, which is what lets
-- an RLS policy evaluate them, and revoking PUBLIC does not disturb an explicit
-- grant. Verified by reading `proacl` before writing this.
--
-- -----------------------------------------------------------------------------
-- F-11 — `app.close_expired_sections()` did not need an `authenticated` grant
-- -----------------------------------------------------------------------------
-- It MUTATES (it locks timed-out sections) and `authenticated` could execute it.
-- Unreachable in practice — PostgREST exposes only `public` and
-- `graphql_public` (supabase/config.jsonc), so no session can name `app.…` over
-- the API — but its three callers (`get_attempt_sections`,
-- `enter_attempt_section`, `finish_attempt_section`) are all SECURITY DEFINER
-- and therefore run as the owner, so the grant bought nothing and is removed.
--
-- -----------------------------------------------------------------------------
-- Keeping the class closed
-- -----------------------------------------------------------------------------
-- The one-time revokes below fix today. `alter default privileges` fixes
-- tomorrow: PostgreSQL grants EXECUTE to PUBLIC on every newly created function,
-- which is the trap that produced F-06 and that Pass 8 hit when
-- `save_response()` gained a parameter and became a NEW function. Revoking the
-- default means a future migration cannot reintroduce it by accident.
--
-- It is set `for role postgres` because that is the role migrations run as. A
-- function created by any other role would still get the PUBLIC default — which
-- is why the mechanical guard (`tests/integration/security-posture.test.ts`)
-- asks the LIVE database rather than trusting this statement.
--
-- PASS 3-15 SECURITY PATTERNS CARRIED FORWARD:
--   * no `current_user` anywhere (no function is defined here);
--   * NO new anonymous-callable surface — this migration only revokes;
--   * no unqualified DML.
--
-- Rollback: supabase/migrations/rollback/0018_security_hardening.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. F-06 — take EXECUTE away from PUBLIC and anon across the `app` schema
-- -----------------------------------------------------------------------------
revoke all on all functions in schema app from public;
revoke all on all functions in schema app from anon;

-- Belt and braces for `public` too. The probe says this is already a no-op
-- there; restating it costs nothing and the live guard is what proves it.
revoke all on all functions in schema public from public;
revoke all on all functions in schema public from anon;

-- The `app` schema itself must stay unnameable by `anon`.
revoke all on schema app from public;
revoke all on schema app from anon;

-- -----------------------------------------------------------------------------
-- 2. F-11 — a mutating sweeper needs no session-role grant
-- -----------------------------------------------------------------------------
revoke all on function app.close_expired_sections(uuid) from authenticated;

-- -----------------------------------------------------------------------------
-- 3. Stop the class coming back
-- -----------------------------------------------------------------------------
alter default privileges for role postgres in schema app
  revoke execute on functions from public;

alter default privileges for role postgres in schema public
  revoke execute on functions from public;

comment on schema app is
  'Internal predicates, trigger functions and sweepers. NOT exposed through '
  'PostgREST (see supabase/config.jsonc "schemas"), no USAGE for anon, and no '
  'EXECUTE for PUBLIC or anon on anything in it. The RLS helpers carry explicit '
  'authenticated grants because an RLS policy evaluates them as the caller; '
  'nothing else here does.';
