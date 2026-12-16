-- =============================================================================
-- 0001_init.down.sql — rollback for 0001_init.sql
--
-- Run with: npm run db:rollback   (scripts/db-rollback.mjs)
-- The Supabase CLI has no `migration down`, so rollbacks are explicit files
-- applied by that script, which also removes the row from
-- supabase_migrations.schema_migrations so the forward migration re-applies.
--
-- Order matters: RLS policies depend on the app.* predicates, and policies are
-- dropped with their table. So tables go FIRST, functions after — dropping a
-- function while a policy still references it fails with a dependency error.
--
-- Rule (docs/BUILD-SPEC.md §1, §13): no unqualified DELETE/UPDATE. The one
-- DELETE below carries an explicit predicate.
-- =============================================================================

-- 1. Triggers on tables that survive this rollback (auth.users is not ours).
drop trigger if exists on_auth_user_created on auth.users;

-- 2. Tables, in reverse dependency order. Their policies, indexes and triggers
--    (profiles_set_updated_at, audit_log_no_update/delete/truncate) go with them.
drop table if exists public.audit_log;
drop table if exists public.cohort_members;
drop table if exists public.cohorts;
drop table if exists public.user_roles;
drop table if exists public.roles;
drop table if exists public.profiles;
drop table if exists public.orgs;

-- 3. Functions, now that nothing references them.
drop function if exists public.record_audit_event(text, text, uuid, jsonb, jsonb, inet, text);
drop function if exists app.handle_new_user();
drop function if exists app.reject_mutation();
drop function if exists app.set_updated_at();
drop function if exists app.is_staff();
drop function if exists app.is_org_admin(uuid);
drop function if exists app.has_role(text[], text, uuid);
drop function if exists app.current_org_id();

-- 4. The helper schema.
drop schema if exists app cascade;

-- 5. Demo auth users created by the seed. A qualified predicate, never a bare
--    `delete from`: `safeupdate` rejects unqualified DML and so should we.
delete from auth.users
where email like '%@demo.exam-portal.test';
