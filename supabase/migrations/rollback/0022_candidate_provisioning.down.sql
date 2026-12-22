-- =============================================================================
-- 0022_candidate_provisioning.down.sql — reverses candidate provisioning
--
-- Drops the three functions and the `phone` column, and restores 0001's column
-- grant on `profiles` exactly as it was.
--
-- ## What rolling back MEANS
--
-- The authority goes; the CANDIDATES do not. Every account created while 0022
-- was applied is an `auth.users` row with a `profiles` row and a `student`
-- grant in `user_roles`, and none of those are touched here — they are
-- ordinary candidates, indistinguishable from one provisioned by the directory,
-- and deleting them would be deleting people who may have sat a paper. What is
-- removed is the ability to make MORE of them from the console.
--
-- Their telephone numbers DO go, with the column. That is recorded here rather
-- than discovered: re-applying 0022 brings the column back empty, and the
-- numbers have to be re-entered. The `candidate.provision` audit rows survive
-- — `audit_log` is append-only — so who was provisioned, by whom and when is
-- still answerable from the trail, and each row records whether a number was
-- supplied (`hasPhone`), though never the number itself.
--
-- ## The order matters
--
-- The grant is restored BEFORE the column is dropped. Dropping a column that
-- appears in a column-level grant silently drops that privilege with it, so
-- re-stating `update (full_name, status)` afterwards would be restoring it from
-- nothing rather than narrowing it — the same either way here, but the explicit
-- order is what makes that true rather than lucky.
--
-- ## Pre-flight
--
-- None needed. Dropping a function cannot fail against existing rows, and
-- nothing in the schema references `profiles.phone`: no index, no constraint
-- beyond its own CHECK, no policy, no view and no other function reads it.
-- Verified by running this file and re-applying 0022.
-- =============================================================================

-- 1. The functions, with their exact signatures.
drop function if exists public.provision_candidate(uuid, text, text, text);
drop function if exists public.candidate_emails_in_use(text[]);
drop function if exists public.candidate_provisioning_scope();

-- 2. 0001's column grant, restored verbatim.
revoke update on public.profiles from authenticated;
grant  update (full_name, status) on public.profiles to authenticated;

-- 3. The column.
alter table public.profiles
  drop constraint if exists profiles_phone_check;

alter table public.profiles
  drop column if exists phone;
