-- =============================================================================
-- 0020_cohort_status.sql — cohort management (parity backlog §E #2)
--
-- The whole of this migration is ONE column. `cohorts` and `cohort_members`
-- have carried full grants and four policies each since 0001 (re-stated
-- explicitly in 0019); what they never had was an endpoint or a screen, so a
-- cohort could only be created in SQL. Building that console surface needs no
-- new authority — every write below goes through `cohorts_insert_staff`,
-- `cohorts_update_staff`, `cohort_members_insert_staff` and
-- `cohort_members_delete_staff`, unchanged.
--
-- It needs one FACT the table cannot currently hold: whether a cohort is still
-- in use.
--
-- ## Why archive and not delete
--
-- `cohorts_delete_admin` exists and an org admin can use it, so a DELETE
-- endpoint was possible. It is deliberately not built, because
-- `assignments.cohort_id` is `ON DELETE CASCADE` (0004): deleting "BTech CSE
-- 2026 — Section A" silently removes that cohort's assignment from every
-- scheduled sitting, including one that opens tomorrow, and leaves any attempt
-- already pre-created behind with nothing explaining why its candidates are no
-- longer assigned. Un-assigning a sitting is a decision about an EXAM and
-- belongs on the schedule, where `assignment.delete` audits it.
--
-- Retiring a cohort is the operation people actually want, and it has to be
-- reversible: last year's Section A still names who sat last year's paper.
--
-- ## Why a column and not a new table
--
-- A `status` is one word about one row. A `cohort_status` lookup table, or an
-- `archived_at` plus a derived predicate, would both need their own grants,
-- their own policy and their own place to be forgotten. `question_banks.status`
-- (0002) is the precedent in this schema and reads the same way.
--
-- PASS 3-15 SECURITY PATTERNS CARRIED FORWARD:
--   * NO policy is created, altered or dropped here. The four `cohorts_*` and
--     four `cohort_members_*` policies from 0001 decide every write.
--   * NO grant is issued. 0001 and 0019 grant `select, insert, update, delete`
--     on `public.cohorts` at TABLE level, so a new column is covered by the
--     existing grant — verified against the live catalog rather than assumed
--     (`information_schema.table_privileges`), and asserted by
--     tests/integration/security-posture.test.ts.
--   * NO function is created, so there is no new EXECUTE surface and the Pass 5
--     "two revokes" trap has nothing to catch.
--   * No `current_user`, no unqualified UPDATE/DELETE.
--
-- Rollback: supabase/migrations/rollback/0020_cohort_status.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The column
-- -----------------------------------------------------------------------------
alter table public.cohorts
  add column if not exists status text not null default 'active';

alter table public.cohorts
  drop constraint if exists cohorts_status_check;

alter table public.cohorts
  add constraint cohorts_status_check check (status in ('active', 'archived'));

comment on column public.cohorts.status is
  'active | archived. Archiving retires a cohort from the pickers without destroying '
  'the record of who sat which paper. There is deliberately no DELETE endpoint: '
  'assignments.cohort_id is ON DELETE CASCADE, so deleting a cohort would silently '
  'un-assign every sitting it is on. Enforced by a CHECK; written only through '
  'cohorts_update_staff, which is unchanged by this migration.';
