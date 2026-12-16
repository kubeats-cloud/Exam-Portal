-- =============================================================================
-- 0009_import_drafts.down.sql — rollback for 0009
--
-- Pass 6 adds only new objects: no existing function is replaced and no existing
-- table is altered, so this is a clean reverse. Tables first (their policies,
-- indexes and triggers go with them), then the functions those triggers and
-- policies depended on.
--
-- Two deliberate asymmetries, both the same principle as 0007's and 0008's:
--
--   1. The GRANT HARDENING is not undone. All of it dies with the functions
--      below — nothing in Passes 0-5 is touched — so there is nothing to
--      restore, but the principle is recorded here too: a rollback undoes a
--      change, it is not a reason to reinstate a defect.
--
--   2. The `import.draft_create` and `import.commit` rows in `audit_log` stay.
--      audit_log is append-only and a question paper having entered the system
--      is a fact; a rollback of the feature is not a reason to rewrite the
--      record of what happened while it was live. The questions those imports
--      created also stay, which is the point of them having gone through
--      `import_questions_batch()` in the first place: they are ordinary
--      versioned questions in the bank and owe nothing to this migration.
-- =============================================================================

-- 1. Tables. import_draft_files references import_drafts, so it goes first.
--    Dropping them takes the staged upload bytes with them, which is the
--    intended outcome: those bytes are transient by design and `complete_import_draft`
--    deletes them in normal operation anyway.
drop table if exists public.import_draft_files;
drop table if exists public.import_drafts;

-- 2. Functions introduced by 0009. app.set_updated_at belongs to 0001,
--    app.is_system_caller to 0007 and app.can_access_bank to 0002 — all three
--    must survive.
drop function if exists public.cancel_import_draft(uuid);
drop function if exists public.commit_import_draft(uuid, jsonb);
drop function if exists public.save_import_draft_rows(uuid, jsonb);
drop function if exists public.complete_import_draft(uuid, text, jsonb, jsonb, text);
drop function if exists public.read_import_draft_file(uuid);
drop function if exists public.claim_import_draft(uuid);
drop function if exists public.pending_import_drafts(integer);
drop function if exists public.create_import_draft(uuid, text, text, text, text);
drop function if exists app.guard_import_draft_update();
