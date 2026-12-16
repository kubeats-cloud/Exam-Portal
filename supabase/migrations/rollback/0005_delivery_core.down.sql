-- =============================================================================
-- 0005_delivery_core.down.sql — rollback for 0005
--
-- Order as always: tables first (their policies, indexes and triggers go with
-- them), then the functions those policies depended on.
--
-- No DML; 0005 added no rows.
-- =============================================================================

-- 1. Tables, reverse dependency order.
drop table if exists public.response_events;
drop table if exists public.responses;
drop table if exists public.attempt_items;
drop table if exists public.attempts;

-- 2. Functions introduced by 0005. app.set_updated_at and app.reject_mutation
--    belong to 0001 and must survive.
drop function if exists public.get_attempt_questions(uuid);
drop function if exists public.due_attempts(integer);
drop function if exists public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean);
drop function if exists public.finalize_attempt(uuid, text);
drop function if exists public.start_attempt(uuid, integer);
drop function if exists app.enforce_monotonic_seq();
drop function if exists app.reject_write_after_finalize();
drop function if exists app.attempt_is_live(uuid);
drop function if exists app.can_watch_attempt(uuid);
drop function if exists app.owns_attempt(uuid);
