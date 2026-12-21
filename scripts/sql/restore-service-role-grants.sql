-- =============================================================================
-- restore-service-role-grants.sql — paste into the hosted Supabase SQL Editor.
-- =============================================================================
--
-- Restores the `service_role` DML grants that migrations 0002–0015 intended and
-- never issued explicitly. It is `supabase/migrations/0021_explicit_service_role_grants.sql`
-- with a transaction around it and a verification tail, for a database that is
-- already past 0015 and is applied by hand.
--
-- IDEMPOTENT: GRANT and REVOKE are both "set to this state", not "add one more".
-- Running it twice changes nothing the second time. It creates nothing, drops
-- nothing, and touches no row of data.
--
-- NOTHING HERE IS BROADER THAN THE MIGRATIONS INTEND. `anon` and `authenticated`
-- are not named by a single GRANT in this file. Every deliberate withhold is
-- preserved and re-asserted (§3), and two privileges Supabase's default
-- privileges would have handed out are deliberately WITHDRAWN (§4).
--
-- ## Why it is needed
--
-- `restore-core-grants.sql` fixed this class for `authenticated` and for the
-- seven tables 0001 creates, on the finding that "0002 onward all grant
-- explicitly". That is true of `authenticated` and false of `service_role`:
-- twelve migrations granted `authenticated` by name and left `service_role` to
--
--     alter default privileges … grant all on tables
--       to postgres, anon, authenticated, service_role
--
-- which applies under `supabase db reset` and NOT to the role running these
-- files by hand in the SQL Editor. The result on a hand-applied database is
-- twenty-eight tables holding REFERENCES, TRIGGER and TRUNCATE and no DML, and
-- a worker that fails with `permission denied for table attempts` on pre-create
-- and auto-submit and `permission denied for table schedule_analytics` on the
-- analytics job. The request path is unaffected, because it runs as
-- `authenticated` — so the portal looks healthy while exam day has no
-- pre-created papers, no auto-submit and no analytics.
--
-- ## How to use it
--
--   1. Run `verify-grants.sql` section A3. If it returns rows, run this file.
--   2. Run `verify-grants.sql` again. All five audits should return zero rows.
--
-- The verification tail at the end of this file prints the same answer inline,
-- so a single paste is enough if you only want the one check.
-- =============================================================================

begin;

-- -----------------------------------------------------------------------------
-- §1. anon holds nothing on any of them.
--
--     Re-asserted FIRST so no intermediate state of this transaction is wider
--     than the final one. Every one of these already carries
--     `revoke all … from anon, authenticated` in its own migration; this is
--     belt-and-braces on the role that must never reach any of them.
-- -----------------------------------------------------------------------------
revoke all on public.question_banks      from anon;
revoke all on public.questions           from anon;
revoke all on public.question_versions   from anon;
revoke all on public.media_assets        from anon;
revoke all on public.exams               from anon;
revoke all on public.exam_versions       from anon;
revoke all on public.sections            from anon;
revoke all on public.section_rules       from anon;
revoke all on public.schedules           from anon;
revoke all on public.assignments         from anon;
revoke all on public.accommodations      from anon;
revoke all on public.attempts            from anon;
revoke all on public.attempt_items       from anon;
revoke all on public.responses           from anon;
revoke all on public.response_events     from anon;
revoke all on public.grades              from anon;
revoke all on public.results             from anon;
revoke all on public.result_deliveries   from anon;
revoke all on public.schedule_analytics  from anon;
revoke all on public.integrity_events    from anon;
revoke all on public.invigilator_actions from anon;
revoke all on public.login_attempts      from anon;
revoke all on public.import_drafts       from anon;
revoke all on public.import_draft_files  from anon;
revoke all on public.attempt_sections    from anon;
revoke all on public.exam_seb_configs    from anon;
revoke all on public.sso_identities      from anon;
revoke all on public.sso_role_mappings   from anon;
revoke all on public.code_submissions    from anon;
revoke all on public.code_test_results   from anon;


-- #############################################################################
-- §2. Full DML — the ordinary case for the trusted backend role
-- #############################################################################
-- `service_role` bypasses RLS and is the role the worker and every service-client
-- path runs as, so for most tables the intended grant is all four verbs. Each
-- group names the migration whose intent it restates.

-- -----------------------------------------------------------------------------
-- 2.1 Question bank (0002) — the import pipeline and the media write path.
--     `lib/services/imports/*` and the PDF/QTI parse jobs write all three.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.question_banks      to service_role;
grant select, insert, update, delete on public.questions           to service_role;
grant select, insert, update, delete on public.media_assets        to service_role;

-- -----------------------------------------------------------------------------
-- 2.2 Exam builder and scheduling (0004) — read by the pre-create and
--     auto-submit jobs to resolve a schedule's window, its frozen version, its
--     sections and rules, its assignments and a candidate's accommodations.
--     Publishing freezes a version by TRIGGER, not by a missing privilege, so
--     the grant is full DML and the triggers reject `service_role` too.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.exams               to service_role;
grant select, insert, update, delete on public.exam_versions       to service_role;
grant select, insert, update, delete on public.sections            to service_role;
grant select, insert, update, delete on public.section_rules       to service_role;
grant select, insert, update, delete on public.schedules           to service_role;
grant select, insert, update, delete on public.assignments         to service_role;
grant select, insert, update, delete on public.accommodations      to service_role;

-- -----------------------------------------------------------------------------
-- 2.3 Delivery core (0005) — `attempts` is the table the worker touches most:
--     the pre-create job inserts, the sweeper reads `due_attempts()` and the
--     auto-submit job finalises. THIS is the grant whose absence reads as
--     "permission denied for table attempts".
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.attempts            to service_role;
grant select, insert, update, delete on public.attempt_items       to service_role;

-- -----------------------------------------------------------------------------
-- 2.4 Results plumbing (0007) — `schedule_analytics` is written by
--     `worker/processors/analytics.ts` (the second error reported), and
--     `result_deliveries` is the email idempotency claim: claimed with
--     `on conflict do nothing` BEFORE a send, which is the whole guarantee that
--     a candidate gets one email however many times release is run.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.result_deliveries   to service_role;
grant select, insert, update, delete on public.schedule_analytics  to service_role;

-- -----------------------------------------------------------------------------
-- 2.5 Import drafts (0009) — the parse job claims a draft, reads its staged
--     bytes and completes it. `import_draft_files` is §4, not here.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.import_drafts       to service_role;

-- -----------------------------------------------------------------------------
-- 2.6 Section clocks (0013) — `lock_due_sections()` and the per-section sweeper.
--     A section must lock on time with the client idle or offline, which is only
--     true if the worker can write these rows.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.attempt_sections    to service_role;

-- -----------------------------------------------------------------------------
-- 2.7 SEB keys and SSO (0014).
--
--     `exam_seb_configs` is granted by 0014 itself and is re-stated here because
--     a database that applied 0014 before that correction does not have it. Its
--     absence is SILENT: `lib/services/seb/index.ts` reads `config_key` with the
--     service client on every SEB-gated request and ignores the error, falling
--     back to `configKey: null` — so the most expensive control in the portal
--     reads as "no Browser Exam Key configured" because of a missing grant.
--
--     `sso_identities` / `sso_role_mappings` are read and written by the OIDC
--     callback with the service client, before any session exists.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.exam_seb_configs    to service_role;
grant select, insert, update, delete on public.sso_identities      to service_role;
grant select, insert, update, delete on public.sso_role_mappings   to service_role;

-- -----------------------------------------------------------------------------
-- 2.8 Coding submissions (0015) — the grading run opens a submission and
--     Judge0's per-test verdicts are written back by
--     `complete_code_submission()`.
-- -----------------------------------------------------------------------------
grant select, insert, update, delete on public.code_submissions    to service_role;
grant select, insert, update, delete on public.code_test_results   to service_role;


-- #############################################################################
-- §3. The narrowed tables — grant the verbs, then re-assert the withholds
-- #############################################################################
-- The REVOKEs here are NOT redundant. On a hand-applied database these tables
-- were reported to hold TRUNCATE; on a database where the default privileges DID
-- land they hold UPDATE and DELETE as well. The migrations' revokes name
-- `authenticated, service_role` together and are restated for the one role, so
-- running this file alone brings either database to the intended state.
--
-- In every case a second layer enforces the same rule — a statement trigger, a
-- finalise guard or a one-way release trigger, all of which reject `service_role`
-- as well. The missing privilege is the cheap half; the trigger is the real one.

-- -----------------------------------------------------------------------------
-- 3.1 question_versions (0002) — append-only, by grant AND by three statement
--     triggers. Author a new version; never edit one.
--
--     SELECT is TABLE-level here and therefore includes `answer_key_jsonb`. That
--     is correct and deliberate: the column-level SELECT that omits the key is
--     `authenticated`'s, so `select=*` from a SESSION is refused by Postgres,
--     and grading is server-side by design.
-- -----------------------------------------------------------------------------
grant  select, insert           on public.question_versions   to service_role;
revoke update, delete, truncate on public.question_versions   from service_role;

-- -----------------------------------------------------------------------------
-- 3.2 responses (0005) — an answer is superseded by a newer one, never deleted.
--     `app.reject_write_after_finalize()` rejects a write to a submitted
--     attempt for `service_role` too, so tampering is refused twice.
-- -----------------------------------------------------------------------------
grant  select, insert, update   on public.responses           to service_role;
revoke delete                   on public.responses           from service_role;

-- -----------------------------------------------------------------------------
-- 3.3 response_events (0005) — what the browser reported, and when.
-- -----------------------------------------------------------------------------
grant  select, insert           on public.response_events     to service_role;
revoke update, delete           on public.response_events     from service_role;

-- -----------------------------------------------------------------------------
-- 3.4 grades (0007) — `apply_attempt_grade()` upserts by primary key, which is
--     what makes the job, the sweeper and a deliberate re-grade all safe over
--     the same attempt. A re-grade is an UPDATE; it is never a DELETE.
-- -----------------------------------------------------------------------------
grant  select, insert, update   on public.grades              to service_role;
revoke delete                   on public.grades              from service_role;

-- -----------------------------------------------------------------------------
-- 3.5 results (0007) — release is one-way (a trigger rejects clearing
--     `released_at`, for `service_role` too) and a correction is a re-mark.
-- -----------------------------------------------------------------------------
grant  select, insert, update   on public.results             to service_role;
revoke delete                   on public.results             from service_role;

-- -----------------------------------------------------------------------------
-- 3.6 integrity_events (0008) — the count the suspend decision is taken from is
--     `count(*)` over this table in the inserting transaction. Append-only, so a
--     signal cannot be edited away after a paper has been ended by it.
-- -----------------------------------------------------------------------------
grant  select, insert           on public.integrity_events    to service_role;
revoke update, delete, truncate on public.integrity_events    from service_role;

-- -----------------------------------------------------------------------------
-- 3.7 invigilator_actions (0008) — the record of what a human did to a sitting.
-- -----------------------------------------------------------------------------
grant  select, insert           on public.invigilator_actions to service_role;
revoke update, delete, truncate on public.invigilator_actions from service_role;


-- #############################################################################
-- §4. Two privileges the default handed out that the migrations do not ask for
-- #############################################################################
-- The mirror of `restore-core-grants.sql`'s withdrawal of UPDATE on
-- `user_roles` / `cohort_members`. Both tables below already carry an explicit
-- `service_role` grant, and in both cases the verb missing from that grant was
-- missing on purpose: the operation exists, but it happens inside a SECURITY
-- DEFINER function running as the table OWNER, never as `service_role`.
--
--   login_attempts     (0008: `grant select, insert, update`). The counter is
--                      cleared by `login_throttle_reset()`, gated on
--                      `app.is_system_caller()`.
--   import_draft_files (0009: `grant select, insert, delete`). Staged bytes are
--                      written once and removed once parsed; rewriting an
--                      uploaded document in place is not an operation this
--                      pipeline has.
--
-- Nothing in `app/`, `lib/`, `worker/` or `tests/` performs either one. On a
-- hand-applied database these two lines are no-ops — the privilege was never
-- there to withdraw. They are here so that this file describes ONE state rather
-- than two.
revoke delete on public.login_attempts     from service_role;
revoke update on public.import_draft_files from service_role;

commit;


-- #############################################################################
-- §5. Verification — read only, safe to run on its own
-- #############################################################################
-- Returns ZERO ROWS when every `service_role` privilege in the public schema
-- agrees with the migrations. Identical to section A3 of `verify-grants.sql`;
-- repeated here so one paste both fixes and proves.
--
-- A table that exists in `public` and is absent from the list below is reported
-- as UNDECLARED rather than ignored, so the next table added to the schema
-- cannot slip past this audit by not being mentioned in it.
-- #############################################################################
with expected (tbl, s, i, u, d) as (
  values
    -- 0001 / 0019 — the core identity tables (already explicit).
    ('orgs',                true, true,  true,  true ),
    ('profiles',            true, true,  true,  true ),
    ('roles',               true, false, false, false),  -- reference data
    ('user_roles',          true, true,  true,  true ),
    ('cohorts',             true, true,  true,  true ),
    ('cohort_members',      true, true,  true,  true ),
    ('audit_log',           true, true,  false, false),  -- append-only
    -- 0002 — question bank.
    ('question_banks',      true, true,  true,  true ),
    ('questions',           true, true,  true,  true ),
    ('question_versions',   true, true,  false, false),  -- append-only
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
    ('responses',           true, true,  true,  false), -- no delete
    ('response_events',     true, true,  false, false), -- append-only
    -- 0007 — grading and results.
    ('grades',              true, true,  true,  false), -- no delete
    ('results',             true, true,  true,  false), -- no delete
    ('result_deliveries',   true, true,  true,  true ),
    ('schedule_analytics',  true, true,  true,  true ),
    -- 0008 — integrity and invigilation.
    ('integrity_events',    true, true,  false, false), -- append-only
    ('invigilator_actions', true, true,  false, false), -- append-only
    ('login_attempts',      true, true,  true,  false), -- cleared by a DEFINER fn
    -- 0009 — import drafts.
    ('import_drafts',       true, true,  true,  true ),
    ('import_draft_files',  true, true,  false, true ), -- write once, then remove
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
  f.tbl                                                            as table_name,
  f.priv                                                           as privilege,
  f.want                                                           as expected,
  has_table_privilege('service_role', 'public.' || f.tbl, f.priv)   as actual,
  case when f.want then 'MISSING GRANT' else 'EXTRA GRANT' end      as verdict
from flat f
join live l on l.tbl = f.tbl
where has_table_privilege('service_role', 'public.' || f.tbl, f.priv) <> f.want

union all
select l.tbl, '(all)', null, null, 'UNDECLARED TABLE — add it to this audit'
from live l
where l.tbl not in (select tbl from expected)

order by verdict, table_name, privilege;
