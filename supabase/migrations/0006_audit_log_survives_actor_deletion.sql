-- =============================================================================
-- 0006_audit_log_survives_actor_deletion.sql
--
-- Fixes a direct conflict between two decisions, wherever it occurs:
--
--   * some tables are APPEND-ONLY, enforced by triggers that reject UPDATE
--     (audit_log from 0001, question_versions from 0002).
--   * those tables carried `references profiles (id) on delete set null`.
--
-- A foreign key's SET NULL is an UPDATE. So deleting any user who had ever done
-- anything audited — logging in counts — failed with:
--
--   ERROR: audit_log is append-only (UPDATE rejected)
--   CONTEXT: SQL statement "UPDATE ONLY public.audit_log SET actor_id = NULL …"
--
-- That made accounts undeletable in practice: `profiles.id` cascades from
-- auth.users, so `auth.admin.deleteUser()` hit the same wall and returned only
-- "Database error deleting user". It would have blocked any right-to-erasure
-- request and any clean-up of a mis-created account. Found while tearing down
-- 1,200 load-test candidates.
--
-- The resolution: an audit record must not be MUTATED by the account lifecycle,
-- and it must not be weakened to allow one. `actor_id` and `org_id` become plain
-- uuid columns — the historical fact of who acted survives the actor's deletion,
-- which is the point of an audit trail. Referential convenience is the lesser
-- concern here; readers already treat a missing actor as "account removed".
--
-- Rollback: supabase/migrations/rollback/0006_audit_log_survives_actor_deletion.down.sql
-- =============================================================================

alter table public.audit_log
  drop constraint if exists audit_log_actor_id_fkey;

alter table public.audit_log
  drop constraint if exists audit_log_org_id_fkey;

comment on column public.audit_log.actor_id is
  'The acting user, as a bare uuid. Deliberately NOT a foreign key: audit_log is '
  'append-only, so an ON DELETE SET NULL would be an UPDATE the triggers reject, '
  'and deleting the account must not rewrite history. Join to profiles when the '
  'account still exists; treat a missing row as "account removed".';

comment on column public.audit_log.org_id is
  'The acting org, as a bare uuid. Not a foreign key, for the same reason as actor_id.';

-- The indexes on (actor_id, ts) and (org_id, ts) are untouched: lookups by actor
-- or org stay fast, they simply no longer enforce existence.

-- -----------------------------------------------------------------------------
-- The same conflict in question_versions, for the same reason: versions are
-- immutable, so the FK's SET NULL is an UPDATE the triggers reject. Authorship
-- of a question must survive the author's account being closed.
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_created_by_fkey;

comment on column public.question_versions.created_by is
  'The authoring user, as a bare uuid. Deliberately NOT a foreign key: '
  'question_versions is immutable, so an ON DELETE SET NULL would be an UPDATE '
  'the triggers reject. Authorship survives the account.';

-- -----------------------------------------------------------------------------
-- KNOWN CONSEQUENCE, left in place deliberately.
--
-- responses and response_events cascade from attempts, and
-- app.reject_write_after_finalize() rejects DELETE once an attempt is finalised.
-- So a SUBMITTED or AUTO_SUBMITTED attempt — and therefore the schedule and exam
-- above it — cannot be deleted at all. That is the right default for exam
-- evidence, but it means retention and erasure need a deliberate, audited path
-- rather than a plain DELETE. That belongs with the backup/retention work, not
-- here; recorded so it is a known property rather than a surprise.
-- -----------------------------------------------------------------------------
