-- =============================================================================
-- 0004_exam_builder.down.sql — rollback for 0004
--
-- Order, as established in 0001: tables first (their policies, indexes and
-- triggers go with them), functions after, because an RLS policy holds a
-- dependency on every predicate it calls.
--
-- Tables drop in reverse dependency order. section_rules references
-- question_versions with ON DELETE RESTRICT, so it must go before anything from
-- 0002 could ever be removed — that ordering is why this file drops it first.
--
-- No DML; 0004 added no rows.
-- =============================================================================

-- 1. Tables.
drop table if exists public.accommodations;
drop table if exists public.assignments;
drop table if exists public.schedules;
drop table if exists public.section_rules;
drop table if exists public.sections;
drop table if exists public.exam_versions;
drop table if exists public.exams;

-- 2. Functions, now that no policy or trigger references them.
drop function if exists public.publish_exam_version(uuid, jsonb);
drop function if exists app.assert_schedule_version_published();
drop function if exists app.assert_valid_timezone();
drop function if exists app.assert_exam_version_draft();
drop function if exists app.reject_published_version_change();
drop function if exists app.is_assigned_to_schedule(uuid);
drop function if exists app.is_delivery_staff();
drop function if exists app.can_read_section(uuid);
drop function if exists app.can_access_section(uuid);
drop function if exists app.can_access_exam_version(uuid);
drop function if exists app.can_read_exam_version(uuid);
drop function if exists app.can_access_exam(uuid);
drop function if exists app.can_read_exam(uuid);
