-- =============================================================================
-- 0006_audit_log_survives_actor_deletion.down.sql — rollback for 0006
--
-- Restores the foreign keys 0001 created. Note that this reinstates the bug:
-- with these constraints in place, deleting a user who has ever been audited
-- fails, because the FK's SET NULL is an UPDATE and audit_log rejects UPDATEs.
-- The rollback exists for completeness, not because reverting is advisable.
--
-- Rows whose actor or org no longer exists would block the constraint, so each
-- is added NOT VALID: existing history is accepted as-is and only new rows are
-- checked. Without this, a rollback after any account deletion would fail.
-- =============================================================================

-- Idempotent: a partially-applied rollback must be re-runnable.
alter table public.audit_log drop constraint if exists audit_log_actor_id_fkey;
alter table public.audit_log drop constraint if exists audit_log_org_id_fkey;
alter table public.question_versions drop constraint if exists question_versions_created_by_fkey;

alter table public.audit_log
  add constraint audit_log_actor_id_fkey
  foreign key (actor_id) references public.profiles (id) on delete set null
  not valid;

alter table public.audit_log
  add constraint audit_log_org_id_fkey
  foreign key (org_id) references public.orgs (id) on delete set null
  not valid;

alter table public.question_versions
  add constraint question_versions_created_by_fkey
  foreign key (created_by) references public.profiles (id) on delete set null
  not valid;

comment on column public.audit_log.actor_id is null;
comment on column public.audit_log.org_id is null;
comment on column public.question_versions.created_by is null;
