-- =============================================================================
-- restore-core-grants.sql — paste into the hosted Supabase SQL Editor.
-- =============================================================================
--
-- Restores the grants migration 0001 never issued explicitly, and re-asserts
-- every function EXECUTE grant the migrations do issue.
--
-- IDEMPOTENT: GRANT and REVOKE are both "set to this state", not "add one
-- more". Running it twice changes nothing the second time. It creates nothing,
-- drops nothing, and touches no row of data.
--
-- NOTHING HERE IS BROADER THAN THE MIGRATIONS INTEND. Every deliberate withhold
-- from 0001 §6 is preserved, and three privileges that the Supabase default
-- would have handed out are deliberately NOT granted because no RLS policy
-- backs them (noted inline).
--
--   §1  the six tables from 0001          — run this if verify-grants.sql A
--                                           returned rows
--   §2  function EXECUTE, all 142         — run this only if verify-grants.sql
--                                           B or C returned rows
--
-- Run `verify-grants.sql` again afterwards. All five audits should return zero
-- rows.
--
-- THIS FILE COVERS `authenticated` AND THE SEVEN TABLES 0001 CREATES. It does
-- NOT cover `service_role` on the twenty-eight tables 0002-0015 create, which
-- left that role to the same Supabase default privileges and which broke the
-- worker on a hand-applied database. That is `restore-service-role-grants.sql`,
-- audited by section A3 of `verify-grants.sql`. Run both.
-- =============================================================================


-- #############################################################################
-- §1. The six core identity tables
-- #############################################################################

begin;

-- -----------------------------------------------------------------------------
-- 1.1 anon holds nothing. Re-asserted first so a partial state cannot leave a
--     window where anon has more than it should.
-- -----------------------------------------------------------------------------
revoke all on public.orgs           from anon;
revoke all on public.profiles       from anon;
revoke all on public.roles          from anon;
revoke all on public.user_roles     from anon;
revoke all on public.cohorts        from anon;
revoke all on public.cohort_members from anon;
revoke all on public.audit_log      from anon;

-- -----------------------------------------------------------------------------
-- 1.2 orgs — RLS: orgs_select_own_org, orgs_update_by_admin.
--     No INSERT or DELETE policy exists; orgs are provisioned out of band.
-- -----------------------------------------------------------------------------
grant select, update                 on public.orgs to authenticated;
grant select, insert, update, delete on public.orgs to service_role;
revoke insert, delete                on public.orgs from authenticated;

-- -----------------------------------------------------------------------------
-- 1.3 profiles — RLS: profiles_select_own, profiles_select_org_admin,
--     profiles_update_own, profiles_update_org_admin.
--
--     A row is created by the SECURITY DEFINER auth trigger (app.handle_new_user),
--     never by a client, so there is no INSERT grant. UPDATE is COLUMN-level:
--     the policies say WHICH ROWS, the column grant says WHICH COLUMNS, and a
--     candidate must not be able to move themselves into another org.
--
--     This is the table whose missing SELECT produced "Signed in but no profile
--     row exists": lib/auth/session.ts reads it on every authenticated request.
-- -----------------------------------------------------------------------------
grant select                         on public.profiles to authenticated;
grant select, insert, update, delete on public.profiles to service_role;
revoke insert, delete                on public.profiles from authenticated;
revoke update                        on public.profiles from authenticated;
grant  update (full_name, status)    on public.profiles to authenticated;

-- -----------------------------------------------------------------------------
-- 1.4 roles — RLS: roles_select_authenticated (using true). Reference data;
--     there is deliberately NO write policy, and 0001 §6 revokes write from
--     service_role as well as from authenticated.
-- -----------------------------------------------------------------------------
grant select                     on public.roles to authenticated, service_role;
revoke insert, update, delete    on public.roles from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 1.5 user_roles — RLS: user_roles_select_own, user_roles_select_org_admin,
--     user_roles_insert_org_admin, user_roles_delete_org_admin.
--
--     UPDATE is deliberately NOT granted to authenticated: there is no UPDATE
--     policy, so the privilege could never match a row. A role change is a
--     delete plus an insert, which is also what grant_user_role() /
--     revoke_user_role() do. Supabase's blanket default would have granted it;
--     this is the one place §1 is narrower than the default, and narrower is
--     the direction that is safe.
--
--     INSERT and DELETE ARE granted, because the org-admin policies are the
--     authorisation and tests/integration/rls.test.ts asserts that a student's
--     insert is refused BY RLS — a missing grant would refuse it for the wrong
--     reason and the test would pass while the policy was broken.
-- -----------------------------------------------------------------------------
grant select, insert, delete         on public.user_roles to authenticated;
grant select, insert, update, delete on public.user_roles to service_role;
revoke update                        on public.user_roles from authenticated;

-- -----------------------------------------------------------------------------
-- 1.6 cohorts — RLS: cohorts_select_own_org, cohorts_insert_staff,
--     cohorts_update_staff, cohorts_delete_admin. All four verbs are policied.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.cohorts to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 1.7 cohort_members — RLS: cohort_members_select_own,
--     cohort_members_select_staff, cohort_members_insert_staff,
--     cohort_members_delete_staff.
--
--     As with user_roles, UPDATE has no policy: membership is added or removed,
--     never edited in place. Not granted to authenticated.
-- -----------------------------------------------------------------------------
grant select, insert, delete         on public.cohort_members to authenticated;
grant select, insert, update, delete on public.cohort_members to service_role;
revoke update                        on public.cohort_members from authenticated;

-- -----------------------------------------------------------------------------
-- 1.8 audit_log — append-only, and already correct per the audit. Included
--     because it is the seventh table 0001 creates and leaving it out of a
--     script named "core grants" invites someone to assume it was forgotten.
--
--     SELECT IS intended: a user reads their own trail (audit_log_select_own)
--     and an org admin reads the org's (audit_log_select_org_admin).
--     tests/integration/security-posture.test.ts asserts
--     (select, insert, update, delete) = (true, true, false, false) for
--     authenticated. "Append-only" means no UPDATE and no DELETE — it does not
--     mean no SELECT.
-- -----------------------------------------------------------------------------
grant select, insert                 on public.audit_log to authenticated, service_role;
revoke update, delete, truncate      on public.audit_log from authenticated, service_role;

commit;


-- #############################################################################
-- §2. Function EXECUTE — all 142 grants the migrations issue
-- #############################################################################
--
-- Run ONLY if verify-grants.sql B or C returned rows.
--
-- Generated mechanically by replaying every `grant execute` / `revoke … on
-- function` statement in `supabase/migrations/*.sql` in migration order and
-- keeping the grant that survives to the end. Three dropped overloads
-- (save_response/7, import_questions_batch/4, apply_attempt_grade/5) are
-- excluded, so every statement below names a function that exists.
--
-- GRANT on a function that does not exist is an ERROR, not a no-op, so this
-- block is wrapped in its own transaction: if your database is missing a
-- migration, the whole block rolls back and the error names the function.
--
-- 2.1 first re-asserts the hardening pass's revokes, because a GRANT to
-- authenticated does not disturb PUBLIC and PUBLIC includes anon.
-- -----------------------------------------------------------------------------

begin;

-- 2.1 — the Pass 5 "two revokes", applied to both schemas (migration 0018).
--
--       CAUTION, and the only thing in this file worth a second look: the two
--       `in schema public` revokes hit EVERY function in that schema, ours or
--       not. This repository creates no extensions (grep: zero `create
--       extension`) and Supabase installs its own into the `extensions` schema,
--       so on a stock project there is nothing else there. If you have added an
--       extension to `public` from the dashboard, check it does not rely on
--       PUBLIC holding EXECUTE before running this — these four lines are a
--       faithful replay of migration 0018, which your database may already have
--       applied, in which case they change nothing.
revoke all on all functions in schema app    from public;
revoke all on all functions in schema app    from anon;
revoke all on all functions in schema public from public;
revoke all on all functions in schema public from anon;
revoke all on schema app from public;
revoke all on schema app from anon;
grant usage on schema app to authenticated, service_role;

alter default privileges for role postgres in schema app
  revoke execute on functions from public;
alter default privileges for role postgres in schema public
  revoke execute on functions from public;

-- 2.2 — the grants themselves.
grant execute on function app.current_org_id() to authenticated, service_role;
grant execute on function app.has_role(text[], text, uuid) to authenticated, service_role;
grant execute on function app.is_org_admin(uuid) to authenticated, service_role;
grant execute on function app.is_staff() to authenticated, service_role;
grant execute on function public.record_audit_event(text, text, uuid, jsonb, jsonb, inet, text) to authenticated, service_role;
grant execute on function app.can_access_bank(uuid) to authenticated, service_role;
grant execute on function app.can_access_question(uuid) to authenticated, service_role;
grant execute on function app.is_authoring_role() to authenticated, service_role;
grant execute on function public.get_answer_key(uuid) to authenticated, service_role;
grant execute on function public.publish_question_version(uuid, uuid) to authenticated, service_role;
grant execute on function app.can_read_bank(uuid) to authenticated, service_role;
grant execute on function app.can_read_question(uuid) to authenticated, service_role;
grant execute on function app.is_answer_key_role() to authenticated, service_role;
grant execute on function app.can_read_exam(uuid) to authenticated, service_role;
grant execute on function app.can_access_exam(uuid) to authenticated, service_role;
grant execute on function app.can_read_exam_version(uuid) to authenticated, service_role;
grant execute on function app.can_access_exam_version(uuid) to authenticated, service_role;
grant execute on function app.can_read_section(uuid) to authenticated, service_role;
grant execute on function app.can_access_section(uuid) to authenticated, service_role;
grant execute on function app.is_delivery_staff() to authenticated, service_role;
grant execute on function app.is_assigned_to_schedule(uuid) to authenticated, service_role;
grant execute on function public.publish_exam_version(uuid, jsonb) to authenticated, service_role;
grant execute on function app.owns_attempt(uuid) to authenticated, service_role;
grant execute on function app.can_watch_attempt(uuid) to authenticated, service_role;
grant execute on function app.attempt_is_live(uuid) to authenticated, service_role;
grant execute on function public.start_attempt(uuid, integer) to authenticated, service_role;
grant execute on function public.finalize_attempt(uuid, text) to authenticated, service_role;
grant execute on function public.due_attempts(integer) to service_role;
grant execute on function public.get_attempt_questions(uuid) to authenticated, service_role;
grant execute on function app.is_system_caller() to authenticated, service_role;
grant execute on function app.can_read_grades(uuid) to authenticated, service_role;
grant execute on function app.result_is_released(uuid) to authenticated, service_role;
grant execute on function app.is_results_staff() to authenticated, service_role;
grant execute on function app.can_release_results(uuid) to authenticated, service_role;
grant execute on function app.live_attempts_on_schedule(uuid) to authenticated, service_role;
grant execute on function public.get_attempt_grading_inputs(uuid) to service_role;
grant execute on function public.release_schedule_results(uuid, text) to authenticated, service_role;
grant execute on function public.due_result_releases(integer) to service_role;
grant execute on function public.pending_result_emails(integer) to service_role;
grant execute on function public.claim_result_email(uuid, text) to service_role;
grant execute on function public.mark_result_email(uuid, text, text, text, text) to service_role;
grant execute on function public.release_failed_result_email(uuid) to service_role;
grant execute on function public.get_my_results() to authenticated, service_role;
grant execute on function public.get_attempt_review(uuid) to authenticated, service_role;
grant execute on function public.upsert_schedule_analytics(uuid, text, text, jsonb, integer, text) to service_role;
grant execute on function public.request_schedule_analytics(uuid) to authenticated, service_role;
grant execute on function public.get_attempt_result_summary(uuid) to authenticated, service_role;
grant execute on function public.schedule_delivery_stats(uuid) to authenticated, service_role;
grant execute on function app.can_invigilate_attempt(uuid) to authenticated, service_role;
grant execute on function app.can_invigilate_schedule(uuid) to authenticated, service_role;
grant execute on function app.can_unlock_account(uuid) to authenticated, service_role;
grant execute on function public.suspend_attempt(uuid, jsonb) to service_role;
grant execute on function public.login_throttle_state(text, text) to service_role;
grant execute on function public.login_throttle_fail(text, text, integer, boolean) to service_role;
grant execute on function public.login_throttle_reset(text, text) to service_role;
grant execute on function public.record_login_lock(text, text, integer) to service_role;
grant execute on function public.get_attempt_integrity(uuid, text) to authenticated, service_role;
grant execute on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text) to authenticated, service_role;
grant execute on function public.claim_exam_session(uuid, text) to authenticated, service_role;
grant execute on function public.attempt_heartbeat(uuid, text) to authenticated, service_role;
grant execute on function public.pause_attempt(uuid, text) to authenticated, service_role;
grant execute on function public.resume_attempt(uuid, text) to authenticated, service_role;
grant execute on function public.extend_attempt(uuid, integer, text) to authenticated, service_role;
grant execute on function public.reopen_attempt(uuid, integer, text) to authenticated, service_role;
grant execute on function public.unlock_login(uuid, text, text) to authenticated, service_role;
grant execute on function public.schedule_live_view(uuid) to authenticated, service_role;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text) to authenticated, service_role;
grant execute on function public.pending_import_drafts(integer) to service_role;
grant execute on function public.claim_import_draft(uuid) to service_role;
grant execute on function public.read_import_draft_file(uuid) to service_role;
grant execute on function public.complete_import_draft(uuid, text, jsonb, jsonb, text) to service_role;
grant execute on function public.create_import_draft(uuid, text, text, text, text) to authenticated, service_role;
grant execute on function public.save_import_draft_rows(uuid, jsonb) to authenticated, service_role;
grant execute on function public.commit_import_draft(uuid, jsonb) to authenticated, service_role;
grant execute on function public.cancel_import_draft(uuid) to authenticated, service_role;
grant execute on function app.payload_media_asset_ids(jsonb) to authenticated, service_role;
grant execute on function app.media_asset_in_use(uuid) to authenticated, service_role;
grant execute on function public.attempt_media_asset(uuid, uuid) to authenticated, service_role;
grant execute on function public.import_questions_batch(uuid, jsonb, text, text, text) to authenticated, service_role;
grant execute on function app.can_grade_schedule(uuid) to authenticated, service_role;
grant execute on function app.can_record_mark(uuid) to authenticated, service_role;
grant execute on function app.can_reconcile_mark(uuid) to authenticated, service_role;
grant execute on function public.pending_artifact_scans(integer) to service_role;
grant execute on function public.record_artifact_scan(uuid, text, text) to service_role;
grant execute on function public.resolve_capture_token(text) to service_role;
grant execute on function public.consume_capture_token(text) to service_role;
grant execute on function public.attempts_ready_for_result(integer) to service_role;
grant execute on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean, jsonb, integer) to service_role;
grant execute on function public.attach_answer_artifact(uuid, text, text, bigint, text, text, text, uuid) to authenticated, service_role;
grant execute on function public.detach_answer_artifact(uuid) to authenticated, service_role;
grant execute on function public.get_item_artifacts(uuid) to authenticated, service_role;
grant execute on function public.artifact_storage_key(uuid) to authenticated, service_role;
grant execute on function public.issue_capture_token(uuid, text, integer, integer) to authenticated, service_role;
grant execute on function public.get_question_rubric(uuid) to authenticated, service_role;
grant execute on function public.get_grading_item(uuid) to authenticated, service_role;
grant execute on function public.record_grader_mark(uuid, numeric, jsonb, text, boolean, numeric, text) to authenticated, service_role;
grant execute on function public.schedule_grading_progress(uuid) to authenticated, service_role;
grant execute on function app.can_view_captures(uuid) to authenticated, service_role;
grant execute on function app.attempt_proctoring(uuid) to authenticated, service_role;
grant execute on function app.attempt_identity_required(uuid) to authenticated, service_role;
grant execute on function app.identity_gate_satisfied(uuid) to authenticated, service_role;
grant execute on function public.purge_expired_captures(integer, integer) to service_role;
grant execute on function public.claim_storage_purge(integer) to service_role;
grant execute on function public.complete_storage_purge(bigint[], text) to service_role;
grant execute on function public.record_identity_consent(uuid, text, text) to authenticated, service_role;
grant execute on function public.attach_identity_capture(uuid, text, text, text, bigint, text, text) to authenticated, service_role;
grant execute on function public.record_proctor_snapshot(uuid, text, text, bigint, text, text, integer, integer, timestamptz, jsonb) to authenticated, service_role;
grant execute on function public.get_attempt_captures(uuid, integer, integer) to authenticated, service_role;
grant execute on function public.capture_storage_key(uuid) to authenticated, service_role;
grant execute on function public.schedule_delivery_policy(uuid) to authenticated, service_role;
grant execute on function public.verify_attempt_identity(uuid, text, text) to authenticated, service_role;
grant execute on function public.bypass_identity_check(uuid, text) to authenticated, service_role;
grant execute on function public.purge_attempt_captures(uuid, text) to authenticated, service_role;
grant execute on function app.attempt_mode(uuid) to authenticated, service_role;
grant execute on function app.needs_section_state(jsonb) to authenticated, service_role;
grant execute on function app.section_allowance_sec(integer, numeric) to authenticated, service_role;
grant execute on function app.response_is_answered(jsonb) to authenticated, service_role;
grant execute on function app.attempt_section_writable(uuid, uuid) to authenticated, service_role;
grant execute on function app.ensure_attempt_sections(uuid) to service_role;
grant execute on function app.close_expired_sections(uuid) to service_role;
grant execute on function public.get_attempt_sections(uuid) to authenticated, service_role;
grant execute on function public.enter_attempt_section(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.finish_attempt_section(uuid, uuid, text) to authenticated, service_role;
grant execute on function public.due_sections(uuid, integer) to service_role;
grant execute on function public.lock_due_sections(uuid, integer) to service_role;
grant execute on function app.exam_seb_key_count(uuid) to authenticated, service_role;
grant execute on function app.exam_requires_seb(uuid) to authenticated, service_role;
grant execute on function public.set_exam_seb_config(uuid, text, text[], text, text, text, boolean) to authenticated, service_role;
grant execute on function public.get_exam_seb_status(uuid) to authenticated, service_role;
grant execute on function public.attempt_seb_requirement(uuid) to authenticated, service_role;
grant execute on function public.record_seb_decision(uuid, boolean, text, jsonb, integer) to service_role;
grant execute on function public.sso_user_for_subject(text, text) to service_role;
grant execute on function public.provision_sso_identity(uuid, text, text, text, uuid, jsonb, jsonb) to service_role;
grant execute on function public.sso_role_mappings_for(uuid, text) to service_role;
grant execute on function public.set_sso_role_mapping(uuid, text, text, text, text, text, uuid, boolean) to authenticated, service_role;
grant execute on function public.grant_user_role(uuid, text, text, uuid, text) to authenticated, service_role;
grant execute on function public.revoke_user_role(uuid, text, text, uuid, text) to authenticated, service_role;
grant execute on function app.code_runs_in_window(uuid, integer) to authenticated, service_role;
grant execute on function app.last_code_run_at(uuid) to authenticated, service_role;
grant execute on function public.open_code_submission(uuid, text, text, text, text, jsonb, integer, integer, integer, text) to authenticated, service_role;
grant execute on function public.complete_code_submission(uuid, text, jsonb, text) to service_role;
grant execute on function public.get_code_run_results(uuid) to authenticated, service_role;

-- 2.3 — the one function whose authenticated grant 0018 deliberately removed.
--       Listed after the grants so re-running cannot resurrect it.
revoke all on function app.close_expired_sections(uuid) from authenticated;

commit;
