-- =============================================================================
-- 0016_qti_import.down.sql — reverses Pass 13
--
-- Narrows `import_drafts.source_kind` back to ('pdf', 'text') and restores the
-- 0009 body of `create_import_draft()`, which is the only function this pass
-- re-emitted.
--
-- ## What rolling back MEANS
--
--   * **QTI uploads stop being accepted.** The reader lives in the application,
--     so a rolled-back database under a rolled-back application simply has no
--     QTI path. Under an application that still offers one, the upload is
--     refused by the function with "unknown document kind", which is the right
--     failure: nothing is staged that nothing can parse.
--   * **Nothing that was already imported is affected.** A QTI import becomes
--     ordinary `questions` and `question_versions` rows through the same RPC the
--     spreadsheet uses; by the time a draft is committed there is no trace of
--     the format it came from except in `audit_log` and in the draft row.
--
-- A draft still staged as 'qti' when this runs would violate the narrowed CHECK,
-- so the pre-flight below refuses while any exists rather than destroying
-- somebody's half-reviewed import. Cancel or commit them first — both are
-- ordinary actions on the review screen.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_drafts integer;
  v_open    integer;
begin
  select count(*) into v_drafts
  from public.import_drafts d
  where d.source_kind = 'qti';

  select count(*) into v_open
  from public.import_drafts d
  where d.source_kind = 'qti'
    and d.status in ('queued', 'parsing', 'ready');

  if v_drafts > 0 then
    raise notice 'rollback 0016: % QTI import draft(s) exist, % still open', v_drafts, v_open;
  end if;

  if v_open > 0 then
    raise exception
      'rollback 0016 refused: % QTI import draft(s) are still awaiting review. '
      'Commit or discard them on the review screen first — rolling back now would '
      'leave rows the narrowed CHECK constraint forbids.', v_open
      using errcode = '23514';
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. Finished QTI drafts become 'text'
-- -----------------------------------------------------------------------------
-- A committed or cancelled draft is a historical record and its source kind is
-- the least important thing about it; the questions it produced, its fingerprint
-- and its audit row are all unaffected. Qualified, as every statement here must
-- be (BUILD-SPEC §13).
update public.import_drafts
   set source_kind = 'text'
 where source_kind = 'qti';

-- -----------------------------------------------------------------------------
-- 3. The constraint
-- -----------------------------------------------------------------------------
alter table public.import_drafts
  drop constraint if exists import_drafts_source_kind_check;

alter table public.import_drafts
  add constraint import_drafts_source_kind_check
  check (source_kind in ('pdf', 'text'));

comment on column public.import_drafts.source_kind is null;

-- -----------------------------------------------------------------------------
-- 4. The 0009 body of create_import_draft()
-- -----------------------------------------------------------------------------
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

  if p_kind not in ('pdf', 'text') then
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

revoke all on function public.create_import_draft(uuid, text, text, text, text) from public, anon;
grant execute on function public.create_import_draft(uuid, text, text, text, text)
  to authenticated, service_role;
