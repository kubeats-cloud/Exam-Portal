-- =============================================================================
-- 0002_question_bank.down.sql — rollback for 0002_question_bank.sql
--
-- Run with: npm run db:rollback   (defaults to the latest migration)
--
-- Order matters, as it did for 0001: RLS policies depend on the app.* predicates
-- and are dropped with their table, so TABLES go first and FUNCTIONS after.
-- questions.current_version_id references question_versions, so that FK is
-- dropped before the tables to keep the order independent of cascade behaviour.
--
-- Rule (docs/BUILD-SPEC.md §1, §13): no unqualified DELETE/UPDATE. This file
-- contains no DML at all — 0002 added no seed rows.
-- =============================================================================

-- 1. Circular FK between questions and question_versions.
alter table if exists public.questions
  drop constraint if exists questions_current_version_fk;

-- 2. Tables. Their policies, indexes and triggers go with them.
drop table if exists public.media_assets;
drop table if exists public.question_versions;
drop table if exists public.questions;
drop table if exists public.question_banks;

-- 3. Functions introduced by 0002 (app.set_updated_at and app.reject_mutation
--    belong to 0001 and must survive this rollback).
drop function if exists public.publish_question_version(uuid, uuid);
drop function if exists public.get_answer_key(uuid);
drop function if exists app.is_authoring_role();
drop function if exists app.can_access_question(uuid);
drop function if exists app.can_access_bank(uuid);
