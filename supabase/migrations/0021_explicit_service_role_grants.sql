-- =============================================================================
-- 0021 — explicit DML grants on every public table, for `service_role`
-- =============================================================================
--
-- Grants only. No table, no column, no function, no policy, no data.
--
-- ## The defect — 0019's own lesson, one role further on
--
-- 0019 fixed exactly this class for `authenticated` and for the seven tables
-- 0001 creates. Its header states the mechanism:
--
--     alter default privileges … grant all on tables
--       to postgres, anon, authenticated, service_role
--
-- applies under `supabase db reset`, because the statements run as the role that
-- configuration names. Applied BY HAND in the hosted SQL Editor it does not
-- apply to the role running them, so whatever a migration does not grant
-- explicitly is simply not granted.
--
-- 0019 then said the blast radius was "exactly the seven tables 0001 creates and
-- nothing else", because "0002 onward all grant explicitly". That is true of
-- `authenticated` and FALSE of `service_role`. From 0002 to 0015 the pattern is:
--
--     revoke all on public.<table> from anon, authenticated;   -- explicit
--     grant  … on public.<table>   to authenticated;           -- explicit
--                                                              -- service_role:
--                                                              -- left to the
--                                                              -- default
--
-- Twelve migrations, twenty-eight tables. On a hand-applied database those
-- twenty-eight come up with REFERENCES, TRIGGER and TRUNCATE and no DML at all,
-- and the worker — which is the only `service_role` client there is — fails with
-- "permission denied for table attempts" on pre-create, auto-submit and the
-- heartbeat sweeps, and "permission denied for table schedule_analytics" on the
-- analytics job. Nothing in the request path notices, because the request path
-- runs as `authenticated`: the portal looks healthy while exam day quietly has
-- no pre-created papers, no auto-submit and no analytics.
--
-- ## What this migration does
--
-- States, per table and in one place, the `service_role` privileges the
-- migrations intend — including every deliberate narrowing they specify. On a
-- database where the default privileges DID land it is a no-op except for the
-- two withdrawals in section 4; on one where they did not, it is the fix.
--
-- 0002, 0004, 0005, 0007, 0008, 0009, 0013 and 0015 have been corrected in
-- place as well, so a fresh manual apply does not reproduce this. That makes
-- 0021 redundant for a brand-new database and necessary for every database
-- already past those migrations — the same shape, and the same reason, as 0019.
--
-- ## The narrowings, which are the point of writing this out by hand
--
-- `service_role` is the trusted backend role and bypasses RLS, so most of these
-- are full DML. The exceptions are not oversights and are NOT widened here:
--
--   * append-only, enforced for `service_role` too, by statement triggers as
--     well as by the missing privilege —
--       question_versions     (0002: revoke update, delete, truncate)
--       integrity_events      (0008: revoke update, delete, truncate)
--       invigilator_actions   (0008: revoke update, delete, truncate)
--       audit_log             (0001/0019, already explicit)
--   * no DELETE, because a submitted paper's answers and a candidate's marks are
--     corrected by re-marking, never removed —
--       responses             (0005: revoke delete)
--       grades                (0007: revoke delete)
--       results               (0007: revoke delete)
--   * no UPDATE and no DELETE — an event log of what the browser reported —
--       response_events       (0005: revoke delete, update)
--
-- ## Safety
--
-- * NO new session-reachable surface. `anon` and `authenticated` are not named
--   by a single GRANT in this file; the `revoke all … from anon` in section 1 is
--   re-asserted first so no intermediate state is wider than the final one.
-- * Idempotent: GRANT and REVOKE set a state rather than accumulating one.
-- * Rollback restores the two privileges section 4 withdraws and leaves the
--   rest, for the reason 0019's rollback gives: re-granting what a migration
--   intended cannot be "undone" without breaking the application.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. anon holds nothing on any of them — asserted first.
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

-- -----------------------------------------------------------------------------
-- 2. Full DML — the ordinary case for the trusted backend role
-- -----------------------------------------------------------------------------
-- Each line restates what the named migration intended and left to the default.
-- The worker path that needs it is noted where it is not obvious from the name.

-- 0002 — question bank. The import pipeline and the media write path.
grant select, insert, update, delete on public.question_banks      to service_role;
grant select, insert, update, delete on public.questions           to service_role;
grant select, insert, update, delete on public.media_assets        to service_role;

-- 0004 — exam builder and scheduling. Read by the pre-create and auto-submit
-- jobs to resolve a schedule's window, its frozen version and its assignments.
grant select, insert, update, delete on public.exams               to service_role;
grant select, insert, update, delete on public.exam_versions       to service_role;
grant select, insert, update, delete on public.sections            to service_role;
grant select, insert, update, delete on public.section_rules       to service_role;
grant select, insert, update, delete on public.schedules           to service_role;
grant select, insert, update, delete on public.assignments         to service_role;
grant select, insert, update, delete on public.accommodations      to service_role;

-- 0005 — delivery core. `attempts` is the table the worker touches most: the
-- pre-create job inserts, the sweeper reads `due_attempts()` and the auto-submit
-- job finalises. This is the grant whose absence reads as
-- "permission denied for table attempts".
grant select, insert, update, delete on public.attempts            to service_role;
grant select, insert, update, delete on public.attempt_items       to service_role;

-- 0007 — the email delivery ledger and the analytics cache.
-- `schedule_analytics` is written by worker/processors/analytics.ts;
-- `result_deliveries` is the email idempotency claim and is read directly with
-- the service client by the E2E and integration suites.
grant select, insert, update, delete on public.result_deliveries   to service_role;
grant select, insert, update, delete on public.schedule_analytics  to service_role;

-- 0009 — import drafts. The parse job claims, reads and completes a draft.
grant select, insert, update, delete on public.import_drafts       to service_role;

-- 0013 — section clocks. `lock_due_sections()` and the sweeper write these.
grant select, insert, update, delete on public.attempt_sections    to service_role;

-- 0014 — SEB keys and SSO. `exam_seb_configs` is granted explicitly by 0014
-- itself (corrected under 0019); it is re-stated here because a database that
-- applied 0014 before that correction does not have it, and because this file
-- is meant to be the complete statement for the role.
grant select, insert, update, delete on public.exam_seb_configs    to service_role;
grant select, insert, update, delete on public.sso_identities      to service_role;
grant select, insert, update, delete on public.sso_role_mappings   to service_role;

-- 0015 — coding submissions. The grading run opens a submission and Judge0's
-- per-test verdicts are written back by `complete_code_submission()`.
grant select, insert, update, delete on public.code_submissions    to service_role;
grant select, insert, update, delete on public.code_test_results   to service_role;

-- -----------------------------------------------------------------------------
-- 3. The narrowed tables — grant the verbs, then re-assert the withholds
-- -----------------------------------------------------------------------------
-- The REVOKEs below are not redundant. A hand-applied database was reported to
-- hold TRUNCATE on these tables, and a database where the default privileges DID
-- land holds UPDATE and DELETE as well; the migrations' revokes name
-- `authenticated, service_role` together and are restated here for the one role,
-- so that running this file alone brings either database to the intended state.

-- question_versions (0002) — append-only. SELECT is table-level for
-- `service_role` and therefore includes `answer_key_jsonb`: the column-level
-- grant that hides the key is `authenticated`'s, and grading is server-side by
-- design.
grant  select, insert           on public.question_versions   to service_role;
revoke update, delete, truncate on public.question_versions   from service_role;

-- responses (0005) — an answer is superseded, never deleted. The finalise guard
-- rejects a write to a submitted attempt for `service_role` too.
grant  select, insert, update   on public.responses           to service_role;
revoke delete                   on public.responses           from service_role;

-- response_events (0005) — what the browser reported, and when. Append-only.
grant  select, insert           on public.response_events     to service_role;
revoke update, delete           on public.response_events     from service_role;

-- grades (0007) — recomputed in place by `apply_attempt_grade()`, which upserts
-- by primary key. A re-grade is an UPDATE; it is never a DELETE.
grant  select, insert, update   on public.grades              to service_role;
revoke delete                   on public.grades              from service_role;

-- results (0007) — release is one-way (a trigger rejects clearing `released_at`,
-- for `service_role` too) and a correction is a re-mark, not a retraction.
grant  select, insert, update   on public.results             to service_role;
revoke delete                   on public.results             from service_role;

-- integrity_events (0008) — the count the suspend decision is taken from.
-- Append-only, so a signal cannot be edited away after the fact.
grant  select, insert           on public.integrity_events    to service_role;
revoke update, delete, truncate on public.integrity_events    from service_role;

-- invigilator_actions (0008) — the record of what a human did to a sitting.
grant  select, insert           on public.invigilator_actions to service_role;
revoke update, delete, truncate on public.invigilator_actions from service_role;

-- -----------------------------------------------------------------------------
-- 4. Two privileges the default handed out that the migrations do not ask for
-- -----------------------------------------------------------------------------
-- The mirror of 0019's "one deliberate narrowing". Both tables already carry an
-- explicit `service_role` grant, and in both cases the verb omitted from that
-- grant was omitted on purpose: the operation exists, but it happens inside a
-- SECURITY DEFINER function running as the table OWNER, never as `service_role`.
-- Supabase's default privileges handed the verb out anyway, where nothing can
-- use it. This withdraws it, so the live grant matches the written one.
--
--   login_attempts     (0008: `grant select, insert, update`). The counter is
--                      cleared by `login_throttle_reset()`, a DEFINER function
--                      gated on `app.is_system_caller()`.
--   import_draft_files (0009: `grant select, insert, delete`). Staged bytes are
--                      written once and removed once parsed; rewriting an
--                      uploaded document in place is not an operation this
--                      pipeline has.
--
-- Nothing in `app/`, `lib/`, `worker/` or `tests/` performs either one.
revoke delete on public.login_attempts     from service_role;
revoke update on public.import_draft_files from service_role;
