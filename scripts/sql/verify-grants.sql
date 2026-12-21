-- =============================================================================
-- verify-grants.sql — READ ONLY. Paste into the hosted Supabase SQL Editor.
-- =============================================================================
--
-- Five audits. None of them writes anything.
--
--   A.  `authenticated` DML grants, core tables        — the login failure
--   A2. anon reach + the profiles column grant
--   A3. `service_role` DML grants, EVERY public table  — the worker failure
--   B.  Function EXECUTE, quick rule-based sweep       — "did any grant land?"
--   C.  Function EXECUTE, exact diff vs the migrations — the thorough answer
--
-- Run A and A3 first. If A returns rows, run `restore-core-grants.sql` §1. If
-- A3 returns rows, run `restore-service-role-grants.sql`.
--
-- Run B and C before deciding anything about function grants: C embeds the
-- EXPECTED grant for all 142 functions the migrations grant, derived
-- mechanically from `supabase/migrations/*.sql`, so it answers the question
-- "which function grants are actually missing" rather than assuming an answer.
--
-- ## Why A3 exists, and why it is table-complete rather than a list
--
-- A was written for the login failure, so it covers the seven tables 0001
-- creates plus `exam_seb_configs`, on the finding that "0002 onward all grant
-- explicitly". That is true of `authenticated` and FALSE of `service_role`:
-- twelve migrations named `authenticated` and left `service_role` to Supabase's
-- `alter default privileges`, which does not apply to a hand-applied database.
-- Twenty-eight tables therefore came up with REFERENCES, TRIGGER and TRUNCATE
-- and no DML — invisible from the request path, which runs as `authenticated`,
-- and fatal to the worker, which is the only `service_role` client there is.
--
-- So A3 enumerates EVERY table in `public` and reports one that is absent from
-- its expectation list as UNDECLARED, rather than passing by not mentioning it.
-- A list that can only ever prove something about the rows in it is the mistake
-- the function audit already made once (see the note above section B).
--
-- A clean database returns ZERO ROWS from all five.
-- =============================================================================


-- -----------------------------------------------------------------------------
-- A. Table DML grants — every public table the identity layer depends on
-- -----------------------------------------------------------------------------
-- Reports a row for each (table, role, privilege) that DISAGREES with what the
-- migrations intend. `anon` is intended to hold nothing at all (see A2).
--
-- The six tables created by 0001 — cohort_members, cohorts, orgs, profiles,
-- roles, user_roles — are the ones that never carried an explicit grant; every
-- table from 0002 onward does.
-- -----------------------------------------------------------------------------
with expected (tbl, role_name, priv, want) as (
  values
    -- orgs: selectable in your own org, renamed by an org admin. Never inserted
    -- or deleted by a session (provisioned out of band).
    ('orgs',           'authenticated', 'SELECT', true ),
    ('orgs',           'authenticated', 'INSERT', false),
    ('orgs',           'authenticated', 'UPDATE', true ),
    ('orgs',           'authenticated', 'DELETE', false),
    -- profiles: read own + org admin. UPDATE is COLUMN-level (full_name,
    -- status) only, so table-level UPDATE is intended FALSE here; the column
    -- grant itself is checked in A2.
    ('profiles',       'authenticated', 'SELECT', true ),
    ('profiles',       'authenticated', 'INSERT', false),
    ('profiles',       'authenticated', 'UPDATE', false),
    ('profiles',       'authenticated', 'DELETE', false),
    -- roles: reference data. Readable by anyone signed in, written by nobody.
    ('roles',          'authenticated', 'SELECT', true ),
    ('roles',          'authenticated', 'INSERT', false),
    ('roles',          'authenticated', 'UPDATE', false),
    ('roles',          'authenticated', 'DELETE', false),
    -- user_roles: own grants + org-admin management. There is no UPDATE policy,
    -- so no UPDATE grant — a role change is a delete plus an insert.
    ('user_roles',     'authenticated', 'SELECT', true ),
    ('user_roles',     'authenticated', 'INSERT', true ),
    ('user_roles',     'authenticated', 'UPDATE', false),
    ('user_roles',     'authenticated', 'DELETE', true ),
    -- cohorts: org-wide read, staff write.
    ('cohorts',        'authenticated', 'SELECT', true ),
    ('cohorts',        'authenticated', 'INSERT', true ),
    ('cohorts',        'authenticated', 'UPDATE', true ),
    ('cohorts',        'authenticated', 'DELETE', true ),
    -- cohort_members: own membership + staff. There is no UPDATE policy.
    ('cohort_members', 'authenticated', 'SELECT', true ),
    ('cohort_members', 'authenticated', 'INSERT', true ),
    ('cohort_members', 'authenticated', 'UPDATE', false),
    ('cohort_members', 'authenticated', 'DELETE', true ),
    -- audit_log: append-only for everyone. SELECT is intended TRUE — a user
    -- reads their own trail and an org admin reads the org's (0001 §5), and
    -- tests/integration/security-posture.test.ts asserts exactly this row.
    ('audit_log',      'authenticated', 'SELECT', true ),
    ('audit_log',      'authenticated', 'INSERT', true ),
    ('audit_log',      'authenticated', 'UPDATE', false),
    ('audit_log',      'authenticated', 'DELETE', false),

    -- service_role bypasses RLS but still needs the grant.
    ('orgs',           'service_role',  'SELECT', true ),
    ('orgs',           'service_role',  'INSERT', true ),
    ('orgs',           'service_role',  'UPDATE', true ),
    ('orgs',           'service_role',  'DELETE', true ),
    ('profiles',       'service_role',  'SELECT', true ),
    ('profiles',       'service_role',  'INSERT', true ),
    ('profiles',       'service_role',  'UPDATE', true ),
    ('profiles',       'service_role',  'DELETE', true ),
    ('roles',          'service_role',  'SELECT', true ),
    ('roles',          'service_role',  'INSERT', false),
    ('roles',          'service_role',  'UPDATE', false),
    ('roles',          'service_role',  'DELETE', false),
    ('user_roles',     'service_role',  'SELECT', true ),
    ('user_roles',     'service_role',  'INSERT', true ),
    ('user_roles',     'service_role',  'UPDATE', true ),
    ('user_roles',     'service_role',  'DELETE', true ),
    ('cohorts',        'service_role',  'SELECT', true ),
    ('cohorts',        'service_role',  'INSERT', true ),
    ('cohorts',        'service_role',  'UPDATE', true ),
    ('cohorts',        'service_role',  'DELETE', true ),
    ('cohort_members', 'service_role',  'SELECT', true ),
    ('cohort_members', 'service_role',  'INSERT', true ),
    ('cohort_members', 'service_role',  'UPDATE', true ),
    ('cohort_members', 'service_role',  'DELETE', true ),
    ('audit_log',      'service_role',  'SELECT', true ),
    ('audit_log',      'service_role',  'INSERT', true ),
    ('audit_log',      'service_role',  'UPDATE', false),
    ('audit_log',      'service_role',  'DELETE', false)
)
select
  e.tbl                                                        as table_name,
  e.role_name,
  e.priv                                                       as privilege,
  e.want                                                       as expected,
  has_table_privilege(e.role_name, 'public.' || e.tbl, e.priv)  as actual,
  case
    when e.want then 'MISSING GRANT'
    else 'EXTRA GRANT'
  end                                                          as verdict
from expected e
where has_table_privilege(e.role_name, 'public.' || e.tbl, e.priv) <> e.want
order by verdict, e.tbl, e.role_name, e.priv;


-- -----------------------------------------------------------------------------
-- A2. anon must hold NOTHING on any public table, and `profiles` must carry a
--     two-column UPDATE grant rather than a table-level one.
-- -----------------------------------------------------------------------------
select 'anon reaches a table' as finding, c.relname::text as detail
from pg_class c
join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relkind in ('r', 'p')
  and (has_table_privilege('anon', c.oid, 'select')
    or has_table_privilege('anon', c.oid, 'insert')
    or has_table_privilege('anon', c.oid, 'update')
    or has_table_privilege('anon', c.oid, 'delete'))

union all
select 'profiles column UPDATE missing', v.col
from (values ('full_name'), ('status')) as v(col)
where not has_column_privilege('authenticated', 'public.profiles', v.col, 'update')

union all
select 'profiles column UPDATE too broad', a.attname::text
from pg_attribute a
where a.attrelid = 'public.profiles'::regclass
  and a.attnum > 0 and not a.attisdropped
  and a.attname not in ('full_name', 'status')
  and has_column_privilege('authenticated', 'public.profiles', a.attname, 'update')

order by 1, 2;


-- -----------------------------------------------------------------------------
-- A3. `service_role` DML grants — EVERY table in the public schema
-- -----------------------------------------------------------------------------
-- Reports a row for each (table, privilege) where what Postgres actually grants
-- `service_role` disagrees with what the migrations intend, plus a row for any
-- public table this audit does not yet know about.
--
-- `service_role` bypasses RLS but STILL NEEDS THE GRANT, so for most tables the
-- intended state is all four verbs. The FALSE entries are the deliberate
-- narrowings the migrations specify, and they are the reason this is a written
-- matrix rather than `grant all on all tables in schema public`:
--
--   append-only (statement triggers reject `service_role` too)
--     audit_log · question_versions · integrity_events · invigilator_actions
--   no DELETE — a mark or an answer is corrected by re-marking, never erased
--     responses · grades · results
--   no UPDATE and no DELETE — an event log of what the browser reported
--     response_events
--   reference data, written by nobody
--     roles
--   the verb happens inside a SECURITY DEFINER function as the table OWNER
--     login_attempts (no DELETE) · import_draft_files (no UPDATE)
--
-- Verdicts:
--   MISSING GRANT    — the worker cannot do something it must. Fix with
--                      `restore-service-role-grants.sql`.
--   EXTRA GRANT      — a privilege the migrations withhold. Same file: its
--                      §3 and §4 re-assert every revoke.
--   UNDECLARED TABLE — a table exists that this audit has no expectation for.
--                      Add it here and to
--                      `tests/integration/security-posture.test.ts`.
-- -----------------------------------------------------------------------------
with expected (tbl, s, i, u, d) as (
  values
    -- 0001 / 0019 — the core identity tables (already explicit).
    ('orgs',                true, true,  true,  true ),
    ('profiles',            true, true,  true,  true ),
    ('roles',               true, false, false, false),
    ('user_roles',          true, true,  true,  true ),
    ('cohorts',             true, true,  true,  true ),
    ('cohort_members',      true, true,  true,  true ),
    ('audit_log',           true, true,  false, false),
    -- 0002 — question bank.
    ('question_banks',      true, true,  true,  true ),
    ('questions',           true, true,  true,  true ),
    ('question_versions',   true, true,  false, false),
    ('media_assets',        true, true,  true,  true ),
    -- 0004 — exam builder and scheduling.
    ('exams',               true, true,  true,  true ),
    ('exam_versions',       true, true,  true,  true ),
    ('sections',            true, true,  true,  true ),
    ('section_rules',       true, true,  true,  true ),
    ('schedules',           true, true,  true,  true ),
    ('assignments',         true, true,  true,  true ),
    ('accommodations',      true, true,  true,  true ),
    -- 0005 — delivery core.
    ('attempts',            true, true,  true,  true ),
    ('attempt_items',       true, true,  true,  true ),
    ('responses',           true, true,  true,  false),
    ('response_events',     true, true,  false, false),
    -- 0007 — grading and results.
    ('grades',              true, true,  true,  false),
    ('results',             true, true,  true,  false),
    ('result_deliveries',   true, true,  true,  true ),
    ('schedule_analytics',  true, true,  true,  true ),
    -- 0008 — integrity and invigilation.
    ('integrity_events',    true, true,  false, false),
    ('invigilator_actions', true, true,  false, false),
    ('login_attempts',      true, true,  true,  false),
    -- 0009 — import drafts.
    ('import_drafts',       true, true,  true,  true ),
    ('import_draft_files',  true, true,  false, true ),
    -- 0011 — manual grading.
    ('answer_artifacts',    true, true,  true,  true ),
    ('grading_tasks',       true, true,  true,  true ),
    ('grader_marks',        true, true,  true,  true ),
    ('capture_tokens',      true, true,  true,  true ),
    -- 0012 — proctoring and identity.
    ('attempt_identity',    true, true,  true,  true ),
    ('storage_purge_queue', true, true,  true,  true ),
    -- 0013 — navigation and timing.
    ('attempt_sections',    true, true,  true,  true ),
    -- 0014 — SEB and SSO.
    ('exam_seb_configs',    true, true,  true,  true ),
    ('sso_identities',      true, true,  true,  true ),
    ('sso_role_mappings',   true, true,  true,  true ),
    -- 0015 — coding questions.
    ('code_submissions',    true, true,  true,  true ),
    ('code_test_results',   true, true,  true,  true )
),
live as (
  select c.relname::text as tbl
  from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p')
),
flat as (
  select e.tbl, v.priv, v.want
  from expected e
  cross join lateral (values
    ('select', e.s), ('insert', e.i), ('update', e.u), ('delete', e.d)
  ) as v(priv, want)
)
select
  f.tbl                                                          as table_name,
  f.priv                                                         as privilege,
  f.want                                                         as expected,
  has_table_privilege('service_role', 'public.' || f.tbl, f.priv) as actual,
  case when f.want then 'MISSING GRANT' else 'EXTRA GRANT' end    as verdict
from flat f
join live l on l.tbl = f.tbl
where has_table_privilege('service_role', 'public.' || f.tbl, f.priv) <> f.want

union all
-- A table the migrations grant that does not exist would be a stranger problem
-- than a missing grant, so it is reported rather than skipped by the join.
select e.tbl, '(all)', null, null, 'TABLE NOT PRESENT'
from expected e
where e.tbl not in (select tbl from live)

union all
select l.tbl, '(all)', null, null, 'UNDECLARED TABLE — add it to this audit'
from live l
where l.tbl not in (select tbl from expected)

order by verdict, table_name, privilege;


-- -----------------------------------------------------------------------------
-- B. Function EXECUTE — quick rule-based sweep
-- -----------------------------------------------------------------------------
-- The rule every migration follows: a function that is CALLED (rather than
-- fired by a trigger, or called only from inside another SECURITY DEFINER
-- function) is granted to `service_role`, and most are also granted to
-- `authenticated`. So a function returning something other than `trigger` that
-- is executable by NEITHER session role is a grant that did not land.
--
-- Two internal helpers are excluded by name: `app.lock_attempt_section` and
-- `app.open_attempt_section` are deliberately ungranted (0013), reachable only
-- from inside the SECURITY DEFINER functions that call them.
--
-- Also re-asserts the hardening pass's headline: anon and PUBLIC execute
-- nothing, in either schema.
-- -----------------------------------------------------------------------------
select
  n.nspname || '.' || p.proname || '(' ||
    pg_get_function_identity_arguments(p.oid) || ')'    as fn,
  case
    when has_function_privilege('anon', p.oid, 'execute')    then 'ANON CAN EXECUTE'
    when has_function_privilege('public', p.oid, 'execute')  then 'PUBLIC CAN EXECUTE'
    else 'NO SESSION-ROLE GRANT'
  end                                                   as finding
from pg_proc p
join pg_namespace n on n.oid = p.pronamespace
where n.nspname in ('public', 'app')
  and (
    has_function_privilege('anon',   p.oid, 'execute')
    or has_function_privilege('public', p.oid, 'execute')
    or (
      p.prorettype <> 'trigger'::regtype
      and not has_function_privilege('authenticated', p.oid, 'execute')
      and not has_function_privilege('service_role',  p.oid, 'execute')
      and not (n.nspname = 'app' and p.proname in (
        'lock_attempt_section', 'open_attempt_section'
      ))
    )
  )
order by finding, fn;


-- -----------------------------------------------------------------------------
-- C. Function EXECUTE — exact diff against the migrations
-- -----------------------------------------------------------------------------
-- The 142 rows below are EVERY function `supabase/migrations/*.sql` grants, with
-- the grant that survives to the final migration. Generated mechanically by
-- replaying every `grant execute` / `revoke … on function` statement in
-- migration order, so `app.close_expired_sections` correctly shows
-- service_role-only (0013 granted it to both, 0018 revoked `authenticated`).
--
-- Matched on (schema.name, argument COUNT) rather than the exact signature text,
-- because `pg_get_function_identity_arguments` spells types differently from the
-- migrations (`timestamptz` prints as `timestamp with time zone`). Argument
-- count is enough to separate the three live overload pairs.
--
-- Verdicts:
--   MISSING GRANT  — the function exists and the grant is absent. Fix with §2
--                    of restore-core-grants.sql.
--   EXTRA GRANT    — a grant the migrations do not ask for. Review by hand.
--   NOT PRESENT    — the migrations granted it but no such function exists.
--                    Should return nothing: the three dropped overloads are
--                    already excluded from the list.
-- -----------------------------------------------------------------------------
with expected (fn, nargs, exp_authenticated, exp_service_role) as (
  values
  ('app.attempt_identity_required',                     1, true, true),
  ('app.attempt_is_live',                               1, true, true),
  ('app.attempt_mode',                                  1, true, true),
  ('app.attempt_proctoring',                            1, true, true),
  ('app.attempt_section_writable',                      2, true, true),
  ('app.can_access_bank',                               1, true, true),
  ('app.can_access_exam_version',                       1, true, true),
  ('app.can_access_exam',                               1, true, true),
  ('app.can_access_question',                           1, true, true),
  ('app.can_access_section',                            1, true, true),
  ('app.can_grade_schedule',                            1, true, true),
  ('app.can_invigilate_attempt',                        1, true, true),
  ('app.can_invigilate_schedule',                       1, true, true),
  ('app.can_read_bank',                                 1, true, true),
  ('app.can_read_exam_version',                         1, true, true),
  ('app.can_read_exam',                                 1, true, true),
  ('app.can_read_grades',                               1, true, true),
  ('app.can_read_question',                             1, true, true),
  ('app.can_read_section',                              1, true, true),
  ('app.can_reconcile_mark',                            1, true, true),
  ('app.can_record_mark',                               1, true, true),
  ('app.can_release_results',                           1, true, true),
  ('app.can_unlock_account',                            1, true, true),
  ('app.can_view_captures',                             1, true, true),
  ('app.can_watch_attempt',                             1, true, true),
  ('app.close_expired_sections',                        1, false, true),
  ('app.code_runs_in_window',                           2, true, true),
  ('app.current_org_id',                                0, true, true),
  ('app.ensure_attempt_sections',                       1, false, true),
  ('app.exam_requires_seb',                             1, true, true),
  ('app.exam_seb_key_count',                            1, true, true),
  ('app.has_role',                                      3, true, true),
  ('app.identity_gate_satisfied',                       1, true, true),
  ('app.is_answer_key_role',                            0, true, true),
  ('app.is_assigned_to_schedule',                       1, true, true),
  ('app.is_authoring_role',                             0, true, true),
  ('app.is_delivery_staff',                             0, true, true),
  ('app.is_org_admin',                                  1, true, true),
  ('app.is_results_staff',                              0, true, true),
  ('app.is_staff',                                      0, true, true),
  ('app.is_system_caller',                              0, true, true),
  ('app.last_code_run_at',                              1, true, true),
  ('app.live_attempts_on_schedule',                     1, true, true),
  ('app.media_asset_in_use',                            1, true, true),
  ('app.needs_section_state',                           1, true, true),
  ('app.owns_attempt',                                  1, true, true),
  ('app.payload_media_asset_ids',                       1, true, true),
  ('app.response_is_answered',                          1, true, true),
  ('app.result_is_released',                            1, true, true),
  ('app.section_allowance_sec',                         2, true, true),
  ('public.apply_attempt_grade',                        7, false, true),
  ('public.artifact_storage_key',                       1, true, true),
  ('public.attach_answer_artifact',                     8, true, true),
  ('public.attach_identity_capture',                    7, true, true),
  ('public.attempt_heartbeat',                          2, true, true),
  ('public.attempt_media_asset',                        2, true, true),
  ('public.attempt_seb_requirement',                    1, true, true),
  ('public.attempts_ready_for_result',                  1, false, true),
  ('public.bypass_identity_check',                      2, true, true),
  ('public.cancel_import_draft',                        1, true, true),
  ('public.capture_storage_key',                        1, true, true),
  ('public.claim_exam_session',                         2, true, true),
  ('public.claim_import_draft',                         1, false, true),
  ('public.claim_result_email',                         2, false, true),
  ('public.claim_storage_purge',                        1, false, true),
  ('public.commit_import_draft',                        2, true, true),
  ('public.complete_code_submission',                   4, false, true),
  ('public.complete_import_draft',                      5, false, true),
  ('public.complete_storage_purge',                     2, false, true),
  ('public.consume_capture_token',                      1, false, true),
  ('public.create_import_draft',                        5, true, true),
  ('public.detach_answer_artifact',                     1, true, true),
  ('public.due_attempts',                               1, false, true),
  ('public.due_result_releases',                        1, false, true),
  ('public.due_sections',                               2, false, true),
  ('public.enter_attempt_section',                      3, true, true),
  ('public.extend_attempt',                             3, true, true),
  ('public.finalize_attempt',                           2, true, true),
  ('public.finish_attempt_section',                     3, true, true),
  ('public.get_answer_key',                             1, true, true),
  ('public.get_attempt_captures',                       3, true, true),
  ('public.get_attempt_grading_inputs',                 1, false, true),
  ('public.get_attempt_integrity',                      2, true, true),
  ('public.get_attempt_questions',                      1, true, true),
  ('public.get_attempt_result_summary',                 1, true, true),
  ('public.get_attempt_review',                         1, true, true),
  ('public.get_attempt_sections',                       1, true, true),
  ('public.get_code_run_results',                       1, true, true),
  ('public.get_exam_seb_status',                        1, true, true),
  ('public.get_grading_item',                           1, true, true),
  ('public.get_item_artifacts',                         1, true, true),
  ('public.get_my_results',                             0, true, true),
  ('public.get_question_rubric',                        1, true, true),
  ('public.grant_user_role',                            5, true, true),
  ('public.import_questions_batch',                     5, true, true),
  ('public.issue_capture_token',                        4, true, true),
  ('public.lock_due_sections',                          2, false, true),
  ('public.login_throttle_fail',                        4, false, true),
  ('public.login_throttle_reset',                       2, false, true),
  ('public.login_throttle_state',                       2, false, true),
  ('public.mark_result_email',                          5, false, true),
  ('public.open_code_submission',                       10, true, true),
  ('public.pause_attempt',                              2, true, true),
  ('public.pending_artifact_scans',                     1, false, true),
  ('public.pending_import_drafts',                      1, false, true),
  ('public.pending_result_emails',                      1, false, true),
  ('public.provision_sso_identity',                     7, false, true),
  ('public.publish_exam_version',                       2, true, true),
  ('public.publish_question_version',                   2, true, true),
  ('public.purge_attempt_captures',                     2, true, true),
  ('public.purge_expired_captures',                     2, false, true),
  ('public.read_import_draft_file',                     1, false, true),
  ('public.record_artifact_scan',                       3, false, true),
  ('public.record_audit_event',                         7, true, true),
  ('public.record_grader_mark',                         7, true, true),
  ('public.record_identity_consent',                    3, true, true),
  ('public.record_integrity_event',                     9, true, true),
  ('public.record_login_lock',                          3, false, true),
  ('public.record_proctor_snapshot',                    10, true, true),
  ('public.record_seb_decision',                        5, false, true),
  ('public.release_failed_result_email',                1, false, true),
  ('public.release_schedule_results',                   2, true, true),
  ('public.reopen_attempt',                             3, true, true),
  ('public.request_schedule_analytics',                 1, true, true),
  ('public.resolve_capture_token',                      1, false, true),
  ('public.resume_attempt',                             2, true, true),
  ('public.revoke_user_role',                           5, true, true),
  ('public.save_import_draft_rows',                     2, true, true),
  ('public.save_response',                              8, true, true),
  ('public.schedule_delivery_policy',                   1, true, true),
  ('public.schedule_delivery_stats',                    1, true, true),
  ('public.schedule_grading_progress',                  1, true, true),
  ('public.schedule_live_view',                         1, true, true),
  ('public.set_exam_seb_config',                        7, true, true),
  ('public.set_sso_role_mapping',                       8, true, true),
  ('public.sso_role_mappings_for',                      2, false, true),
  ('public.sso_user_for_subject',                       2, false, true),
  ('public.start_attempt',                              2, true, true),
  ('public.suspend_attempt',                            2, false, true),
  ('public.unlock_login',                               3, true, true),
  ('public.upsert_schedule_analytics',                  6, false, true),
  ('public.verify_attempt_identity',                    3, true, true)
),
live as (
  select
    n.nspname || '.' || p.proname as fn,
    p.pronargs                    as nargs,
    has_function_privilege('authenticated', p.oid, 'execute') as authenticated,
    has_function_privilege('service_role',  p.oid, 'execute') as service_role
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname in ('public', 'app')
)
select
  e.fn || '/' || e.nargs                     as fn_and_argcount,
  r.role_name,
  r.expected,
  r.actual,
  case
    when l.fn is null then 'NOT PRESENT'
    when r.expected   then 'MISSING GRANT'
    else 'EXTRA GRANT'
  end                                        as verdict
from expected e
left join live l on l.fn = e.fn and l.nargs = e.nargs
cross join lateral (values
  ('authenticated', e.exp_authenticated, coalesce(l.authenticated, false)),
  ('service_role',  e.exp_service_role,  coalesce(l.service_role,  false))
) as r(role_name, expected, actual)
where (l.fn is null and r.role_name = 'authenticated')   -- one row per absent fn
   or (l.fn is not null and r.actual <> r.expected)
order by verdict, e.fn, e.nargs, r.role_name;
