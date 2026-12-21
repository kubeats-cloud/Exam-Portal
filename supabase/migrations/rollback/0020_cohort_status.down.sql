-- =============================================================================
-- 0020_cohort_status.down.sql — reverses the cohort-status column
--
-- Drops the column and its CHECK. Nothing else to undo: 0020 created no table,
-- no index, no function and no policy, and issued no grant.
--
-- ## What rolling back MEANS
--
-- The archive control ships with the application code, not with this migration.
-- A database rolled back under an application that still knows about `status`
-- gets a PostgREST error naming the missing column on the cohorts screen — the
-- loud failure, which is the right one here: the alternative would be a screen
-- reporting every cohort as active.
--
-- ## Archived cohorts become active again, and that is the honest outcome
--
-- There is nowhere else to put the fact. It is recorded here rather than
-- discovered: an archived cohort reappears in the schedule picker after a
-- rollback, so re-apply 0020 and re-archive rather than assuming the state
-- survived. The `cohort.update` audit rows naming each archival DO survive —
-- audit_log is append-only — so which cohorts were archived, by whom and when
-- is still answerable from the trail.
--
-- No pre-flight refusal: dropping a column cannot fail against existing rows
-- the way 0017's narrowed CHECK could, and nothing references it.
-- =============================================================================

alter table public.cohorts
  drop constraint if exists cohorts_status_check;

alter table public.cohorts
  drop column if exists status;

comment on column public.cohorts.name is
  'Display name, unique within the organisation.';
