-- =============================================================================
-- 0007_grading_results.down.sql — rollback for 0007
--
-- Order as always: tables first (their policies, indexes and triggers go with
-- them), then the functions those policies and triggers depended on.
--
-- No DML to undo: 0007 adds no rows of its own. The audit_log entries that
-- grading and release wrote are deliberately NOT removed — the trail is
-- append-only, and a rollback of the schema is not a reason to rewrite history.
-- =============================================================================

-- 1. Restore the Pass 3 version of app.reject_write_after_finalize().
--
--    0007 §18 let a DELETE through when the parent attempt is already gone, so
--    an attempt with saved answers could be deleted at all. Restoring the 0005
--    body re-instates the behaviour this rollback is returning to; it is a
--    faithful undo, and it is also why the Pass 4 test fixtures leave their
--    attempts behind once rolled back.
create or replace function app.reject_write_after_finalize()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_status     text;
begin
  v_attempt_id := case when tg_op = 'DELETE' then old.attempt_id else new.attempt_id end;

  select a.status into v_status
  from public.attempts a
  where a.id = v_attempt_id;

  if v_status is null then
    raise exception 'attempt % does not exist', v_attempt_id using errcode = 'P0002';
  end if;

  if v_status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)', v_status
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

-- 2. Tables, reverse dependency order (result_deliveries references results).
drop table if exists public.schedule_analytics;
drop table if exists public.result_deliveries;
drop table if exists public.results;
drop table if exists public.grades;

-- 3. Functions introduced by 0007. app.set_updated_at belongs to 0001 and
--    app.owns_attempt / app.can_watch_attempt to 0005; all three must survive.
drop function if exists public.schedule_delivery_stats(uuid);
drop function if exists public.get_attempt_result_summary(uuid);
drop function if exists public.request_schedule_analytics(uuid);
drop function if exists public.upsert_schedule_analytics(uuid, text, text, jsonb, integer, text);
drop function if exists public.get_attempt_review(uuid);
drop function if exists public.get_my_results();
drop function if exists public.release_failed_result_email(uuid);
drop function if exists public.mark_result_email(uuid, text, text, text, text);
drop function if exists public.claim_result_email(uuid, text);
drop function if exists public.pending_result_emails(integer);
drop function if exists public.due_result_releases(integer);
drop function if exists public.release_schedule_results(uuid, text);
drop function if exists public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean);
drop function if exists public.get_attempt_grading_inputs(uuid);
drop function if exists app.reject_unrelease();
drop function if exists app.assert_attempt_finalised();
drop function if exists app.live_attempts_on_schedule(uuid);
drop function if exists app.can_read_grades(uuid);
drop function if exists app.can_release_results(uuid);
drop function if exists app.is_results_staff();
drop function if exists app.result_is_released(uuid);
drop function if exists app.is_system_caller();

-- 4. The grant hardening in §17 is DELIBERATELY NOT UNDONE.
--
--    Most of it dies with the functions above. What survives is the revokes on
--    the Pass 1-3 functions: due_attempts, finalize_attempt, start_attempt,
--    save_response, get_attempt_questions, get_answer_key, record_audit_event,
--    import_questions_batch, publish_exam_version, publish_question_version —
--    all of which lose `anon`, and the first of which also loses
--    `authenticated`.
--
--    Restoring those grants would mean re-opening a hole (an unauthenticated
--    caller able to submit a candidate's exam) as a side effect of rolling back
--    an unrelated feature. A rollback undoes a change; it is not a reason to
--    reinstate a defect. Nothing in Passes 0-3 calls those functions as anon, so
--    the earlier schema behaves identically without the grants — and 0007
--    re-applies cleanly either way, because `revoke` is idempotent.
