-- =============================================================================
-- 0016_qti_import.sql — Pass 13 (QTI 2.1 import / export)
--
-- The smallest migration in this repository, and deliberately so.
--
-- A QTI content package is a THIRD SOURCE for the import pipeline Pass 6 built,
-- not a third pipeline. It is staged in `import_drafts`, parsed by the worker,
-- reviewed on the same mandatory review screen and committed through the same
-- `commit_import_draft()` → `import_questions_batch()` transaction as a
-- spreadsheet and a PDF. So the database needs exactly two things: permission
-- for the new source kind to exist, and the same permission inside the function
-- that creates one.
--
-- Everything else this pass does — reading the zip, refusing a hostile XML
-- document, mapping QTI interactions to portal types, writing a package back
-- out — is pure code with unit tests, and none of it belongs in Postgres.
--
-- ## The EXPORT needs no schema at all
--
-- It reads questions the caller may already read (RLS decides), reads their
-- answer keys through `public.get_answer_key()` — the Pass 1 SECURITY DEFINER
-- function that checks an authoring role AND bank access, and the only path to
-- that column that exists — and writes an `audit_log` row through
-- `record_audit_event()`. A new table or function would have been a new
-- surface to secure for no gain.
--
-- PASS 3-12 SECURITY PATTERNS CARRIED FORWARD:
--   * no `current_user` anywhere; system guards are `app.is_system_caller()`;
--   * `create_import_draft` is re-emitted with its EXACT argument list, so it is
--     the same function and not a second one (the Pass 8 trap: `create or
--     replace` matches on the argument list, and a changed list is a NEW
--     function that Supabase's default privileges promptly make anon-callable).
--     Its revokes and grants are restated below regardless — restating them is
--     free and the live anon probe is what proves it;
--   * NO new anonymous-callable surface. This migration adds no function.
--   * no unqualified DML.
--
-- Rollback: supabase/migrations/rollback/0016_qti_import.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The source kind
-- -----------------------------------------------------------------------------
alter table public.import_drafts
  drop constraint if exists import_drafts_source_kind_check;

alter table public.import_drafts
  add constraint import_drafts_source_kind_check
  check (source_kind in ('pdf', 'text', 'qti'));

comment on column public.import_drafts.source_kind is
  'How the staged bytes should be read: pdf, text, or qti (a QTI 2.1 content package — '
  'a zip of assessmentItem XML, or a single item file). Every kind produces the same '
  'draft rows and commits through the same atomic RPC.';

-- -----------------------------------------------------------------------------
-- 2. The upload function learns the kind
-- -----------------------------------------------------------------------------

/**
 * Identical to the 0009 definition except for the accepted kinds.
 *
 * Re-emitted in full rather than patched, because `create or replace function`
 * replaces a BODY and this file should read as the current truth about what the
 * function does. The argument list is unchanged — that is what keeps it one
 * function with its existing grants rather than two.
 */
create or replace function public.create_import_draft(
  p_bank_id      uuid,
  p_filename     text,
  p_kind         text,
  p_fingerprint  text,
  p_data_base64  text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_org      uuid;
  v_data     bytea;
  v_bytes    integer;
  v_draft_id uuid;
begin
  if v_actor is null then
    raise exception 'create_import_draft requires an authenticated session'
      using errcode = '42501';
  end if;

  if p_kind not in ('pdf', 'text', 'qti') then
    raise exception 'unknown document kind "%"', p_kind using errcode = '22023';
  end if;

  if p_fingerprint !~ '^[a-f0-9]{64}$' then
    raise exception 'fingerprint must be a sha256 hex digest' using errcode = '22023';
  end if;

  if coalesce(btrim(p_filename), '') = '' then
    raise exception 'a filename is required' using errcode = '22023';
  end if;

  if not app.can_access_bank(p_bank_id) or not app.is_authoring_role() then
    raise exception 'your roles do not permit importing into this question bank'
      using errcode = '42501';
  end if;

  select b.org_id into v_org
  from public.question_banks b
  where b.id = p_bank_id and b.status = 'active';

  if v_org is null then
    raise exception 'question bank not found or not active' using errcode = 'P0002';
  end if;

  begin
    v_data := decode(p_data_base64, 'base64');
  exception when others then
    raise exception 'the uploaded document could not be decoded' using errcode = '22023';
  end;

  v_bytes := length(v_data);

  if v_bytes = 0 then
    raise exception 'the uploaded document is empty' using errcode = '22023';
  end if;

  if v_bytes > 10485760 then
    raise exception 'the uploaded document is % bytes; the limit is 10485760', v_bytes
      using errcode = '22023';
  end if;

  insert into public.import_drafts (
    bank_id, org_id, uploader_id, source_filename, source_kind, source_bytes, fingerprint, status
  )
  values (
    p_bank_id, v_org, v_actor, btrim(p_filename), p_kind, v_bytes, p_fingerprint, 'queued'
  )
  returning id into v_draft_id;

  insert into public.import_draft_files (draft_id, data)
  values (v_draft_id, v_data);

  -- Audited as a distinct act from the commit: an upload that is never
  -- confirmed still happened, and a question paper entering the system is worth
  -- a line either way.
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_org, 'import.draft_create', 'import_draft', v_draft_id,
    jsonb_build_object(
      'bankId', p_bank_id, 'fileName', btrim(p_filename),
      'kind', p_kind, 'bytes', v_bytes, 'fingerprint', p_fingerprint
    )
  );

  return jsonb_build_object(
    'draftId', v_draft_id, 'status', 'queued', 'bytes', v_bytes, 'serverNow', now()
  );
end;
$fn$;

-- =============================================================================
-- 3. GRANTS
--
-- The function's argument list did not change, so its existing grants are
-- intact. They are restated anyway — both revokes and then the narrow grant —
-- because that is the shape every function in this repository is kept in, and
-- because the one thing that must never be true is that `anon` can reach it.
--
-- NO NEW ANONYMOUS-CALLABLE SURFACE. This migration creates no new function.
-- =============================================================================
revoke all on function public.create_import_draft(uuid, text, text, text, text) from public, anon;
grant execute on function public.create_import_draft(uuid, text, text, text, text)
  to authenticated, service_role;
