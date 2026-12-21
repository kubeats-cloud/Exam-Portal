-- =============================================================================
-- 0009_import_drafts.sql — Pass 6 (PDF-assisted question import)
--
-- import_drafts, import_draft_files, and the RPCs behind upload → parse →
-- review → commit.
--
-- The governing idea (docs/BUILD-SPEC.md §8 path 2): **nothing auto-publishes**.
-- A draft is a staging record, not a question. It becomes questions only when a
-- human has read every row and pressed confirm, and only through
-- `public.import_questions_batch()` — the SAME atomic RPC the XLSX path has used
-- since Pass 1. Two import paths, one commit, one guarantee.
--
-- Two structural decisions are load-bearing here:
--
--   1. **`commit_import_draft()` is SECURITY INVOKER.** It has to be. A DEFINER
--      wrapper would run `import_questions_batch()` as the function's owner
--      (`postgres`), who is the table owner and therefore BYPASSES RLS — so the
--      "the XLSX path and the PDF path are subject to the same policies" claim
--      would be false while looking true. The price is that `authenticated`
--      needs an UPDATE grant on `import_drafts`, which is why there is a trigger
--      (§3) deciding which updates are legal rather than a grant deciding it.
--
--   2. **The uploaded bytes live in their own table, with no grant to
--      `authenticated` at all**, and are DELETED the moment parsing finishes.
--      An unreleased question paper is one of the most sensitive objects this
--      system handles; keeping a copy of every one of them forever, readable
--      through PostgREST, would be a confidentiality surface with no purpose.
--
-- PASS 3/4/5 SECURITY PATTERNS CARRIED FORWARD:
--   * no `current_user` anywhere — system guards use `app.is_system_caller()`,
--     user guards use the `app.can_*` / `app.is_*_role` predicates;
--   * every new function in `public` has BOTH the SQL-standard PUBLIC grant and
--     Supabase's named anon/authenticated grants revoked, then is granted only
--     to the roles that need it (§9 below). The Pass 5 guards —
--     tests/unit/sql-security-guards.test.ts and the live
--     has_function_privilege('anon', …) check — cover every function below;
--   * no new anonymous-callable surface;
--   * no unqualified DML;
--   * the import's audit row is written by `import_questions_batch()` inside the
--     same transaction as the questions, unchanged.
--
-- Rollback: supabase/migrations/rollback/0009_import_drafts.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------

create table public.import_drafts (
  id                  uuid primary key default gen_random_uuid(),
  bank_id             uuid not null references public.question_banks (id) on delete cascade,
  -- Denormalised so RLS needs one lookup rather than a join to the bank.
  org_id              uuid not null references public.orgs (id) on delete cascade,
  uploader_id         uuid not null references public.profiles (id) on delete cascade,
  source_filename     text not null check (length(btrim(source_filename)) between 1 and 300),
  source_kind         text not null check (source_kind in ('pdf', 'text')),
  source_bytes        integer not null check (source_bytes > 0 and source_bytes <= 10485760),
  -- sha256 of the uploaded bytes. The commit must quote it, exactly as the XLSX
  -- commit must quote the previewed file's, so a confirm cannot be pointed at a
  -- different document than the one that was reviewed.
  fingerprint         text not null check (fingerprint ~ '^[a-f0-9]{64}$'),
  status              text not null default 'queued'
                        check (status in ('queued', 'parsing', 'ready', 'unparseable',
                                          'failed', 'committed', 'cancelled')),
  -- The parsed draft questions, in lib/contracts' DraftQuestionRow shape, as
  -- edited by the reviewer. Text-shaped on purpose: the conversion into a
  -- validated question definition happens in exactly one place, the shared
  -- mapRow() pipeline, and a draft carrying a parsed answer key would be a
  -- second definition of "what a valid question is".
  rows_jsonb          jsonb not null default '[]'::jsonb
                        check (jsonb_typeof(rows_jsonb) = 'array'),
  -- What the parser noticed about the document as a whole: page count, pages
  -- carrying a figure, whether it looks like a scan, where the answers came from.
  notes_jsonb         jsonb not null default '{}'::jsonb,
  total_rows          integer not null default 0 check (total_rows >= 0),
  flagged_rows        integer not null default 0 check (flagged_rows >= 0),
  -- Set on 'unparseable' and 'failed'. The message the reviewer is shown.
  error               text check (error is null or length(error) <= 2000),
  committed_at        timestamptz,
  committed_questions integer check (committed_questions is null or committed_questions >= 0),
  audit_event_id      bigint,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  -- A committed draft must say what it produced.
  constraint import_drafts_committed_shape check (
    (status = 'committed' and committed_at is not null and committed_questions is not null)
    or (status <> 'committed' and committed_at is null)
  )
);
comment on table public.import_drafts is
  'Per-upload staging of parsed draft questions pending review (BUILD-SPEC §8 path 2). '
  'Never auto-published: becomes questions only through commit_import_draft(), which calls '
  'the same import_questions_batch() RPC the XLSX import uses.';

/**
 * The uploaded bytes, waiting for the worker.
 *
 * A separate table so it can carry NO grant for `authenticated` whatsoever —
 * the Pass 1 `answer_key_jsonb` problem taught that a protected COLUMN makes
 * `select('*')` fail at runtime and needs a mechanical guard to keep it out of
 * the app; a protected TABLE simply is not reachable.
 *
 * Deliberately not Supabase Storage. Storage is the right home for media that
 * outlives a request (§2 lists it, and `media_assets` exists for exactly that),
 * but these bytes live for seconds: they are written by one RPC, read once by
 * the worker, and deleted when parsing ends. A bucket, its policies and a signed
 * URL would be more moving parts than a row that is already in the same
 * transaction as the draft it belongs to. If uploads ever stop being a handful a
 * day, this is the thing to move.
 */
create table public.import_draft_files (
  draft_id   uuid primary key references public.import_drafts (id) on delete cascade,
  data       bytea not null,
  created_at timestamptz not null default now()
);
comment on table public.import_draft_files is
  'Transient upload bytes for an import draft. No grant for authenticated; written by '
  'create_import_draft(), read once by the worker, deleted when parsing finishes.';

-- -----------------------------------------------------------------------------
-- 2. Indexes
-- -----------------------------------------------------------------------------
-- The reviewer's list: their own drafts, newest first.
create index import_drafts_uploader_idx on public.import_drafts (uploader_id, created_at desc);
create index import_drafts_bank_idx     on public.import_drafts (bank_id, created_at desc);
-- The worker's sweeper looks for exactly this.
create index import_drafts_queued_idx   on public.import_drafts (created_at)
  where status in ('queued', 'parsing');

-- -----------------------------------------------------------------------------
-- 3. Triggers
-- -----------------------------------------------------------------------------
create trigger import_drafts_set_updated_at
  before update on public.import_drafts
  for each row execute function app.set_updated_at();

/**
 * Which updates to a draft are legal.
 *
 * `authenticated` needs an UPDATE grant here — see the header note on why
 * `commit_import_draft()` cannot be a DEFINER — so the GRANT cannot be what
 * decides this. The trigger is. It fires for `service_role` too.
 *
 * Two things are enforced:
 *
 *   * the IDENTITY of a draft is immutable. Re-pointing a reviewed draft at
 *     another bank, or at another uploader, or re-stamping its fingerprint,
 *     would let a confirm land somewhere nobody reviewed.
 *   * the STATUS graph. A reviewer may only cancel, or commit a draft that is
 *     ready; the parsing transitions belong to the worker.
 */
create or replace function app.guard_import_draft_update()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_system boolean := app.is_system_caller();
begin
  if new.id <> old.id
     or new.bank_id <> old.bank_id
     or new.org_id <> old.org_id
     or new.uploader_id <> old.uploader_id
     or new.fingerprint <> old.fingerprint
     or new.source_filename <> old.source_filename
     or new.source_bytes <> old.source_bytes
     or new.created_at <> old.created_at then
    raise exception
      'an import draft''s identity cannot be changed (bank, uploader, file or fingerprint)'
      using errcode = '42501';
  end if;

  if new.status <> old.status then
    -- The parsing edges are the worker's.
    if new.status in ('parsing', 'ready', 'unparseable', 'failed') and not v_system then
      raise exception 'only the import worker may move a draft to "%"', new.status
        using errcode = '42501';
    end if;

    if new.status = 'committed' and old.status <> 'ready' then
      raise exception 'only a reviewed draft can be committed (this one is "%")', old.status
        using errcode = '42501';
    end if;

    if old.status in ('committed', 'cancelled') then
      raise exception 'this import draft is already "%" and cannot change', old.status
        using errcode = '42501';
    end if;

    if new.status = 'cancelled' and old.status not in ('queued', 'parsing', 'ready',
                                                      'unparseable', 'failed') then
      raise exception 'a draft in "%" cannot be cancelled', old.status using errcode = '42501';
    end if;
  end if;

  -- Rows may only be edited while the draft is awaiting review. After a commit
  -- they are the record of what was confirmed.
  if new.rows_jsonb is distinct from old.rows_jsonb
     and old.status not in ('ready', 'queued', 'parsing')
     and not v_system then
    raise exception 'the questions of a "%" draft can no longer be edited', old.status
      using errcode = '42501';
  end if;

  return new;
end;
$fn$;

create trigger import_drafts_guard_update
  before update on public.import_drafts
  for each row execute function app.guard_import_draft_update();

-- -----------------------------------------------------------------------------
-- 4. Grants
-- -----------------------------------------------------------------------------
revoke all on public.import_drafts      from anon, authenticated;
revoke all on public.import_draft_files from anon, authenticated;

-- SELECT for the review screen; UPDATE because commit_import_draft() is an
-- INVOKER function and the trigger above is what actually decides the write.
-- No INSERT (creation goes through create_import_draft, which also stores the
-- bytes) and no DELETE (a draft is the record of an import that happened).
grant select, update on public.import_drafts to authenticated;
revoke insert, delete, truncate on public.import_drafts from authenticated;

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. The parse job
-- claims, reads and completes a draft. See migration 0021.
grant select, insert, update, delete on public.import_drafts to service_role;

-- The bytes are never reachable from a session. Not by policy — by grant.
--
-- No UPDATE: staged bytes are written once and removed once parsed; rewriting an
-- uploaded document in place is not an operation this pipeline has. The revoke
-- is explicit because Supabase's default privileges hand UPDATE out where
-- nothing can use it (0021 section 4).
grant  select, insert, delete on public.import_draft_files to service_role;
revoke update                 on public.import_draft_files from service_role;

-- -----------------------------------------------------------------------------
-- 5. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.import_drafts      enable row level security;
alter table public.import_draft_files enable row level security;

/**
 * Who may see and work on a draft: the UPLOADER, or an org admin.
 *
 * Deliberately NARROWER than `app.can_read_bank()`, which Pass 1 widened to
 * include a reviewer org-wide. A reviewer may read the bank's published
 * questions and even their answer keys; a draft is somebody else's
 * half-finished parse of a document they have not checked yet, and reading it
 * over their shoulder is a different thing. Access to the BANK is required too,
 * so losing bank access loses its drafts with it.
 *
 * The predicate is INLINED rather than put in an `app.can_access_import_draft()`
 * helper, and that is the Pass 2 lesson: an RLS policy must never re-query its
 * own table through a STABLE function, because the snapshot such a function sees
 * is the one at statement start. `app.can_read_bank()` is the right shape for
 * policies on OTHER tables; a predicate over `import_drafts` used by
 * `import_drafts`' own policies is not.
 */
create policy import_drafts_select_own on public.import_drafts
  for select to authenticated
  using (
    org_id = app.current_org_id()
    and (uploader_id = (select auth.uid()) or app.is_org_admin(org_id))
    and app.can_access_bank(bank_id)
  );

create policy import_drafts_update_own on public.import_drafts
  for update to authenticated
  using (
    org_id = app.current_org_id()
    and (uploader_id = (select auth.uid()) or app.is_org_admin(org_id))
    and app.can_access_bank(bank_id)
  )
  with check (
    org_id = app.current_org_id()
    and (uploader_id = (select auth.uid()) or app.is_org_admin(org_id))
    and app.can_access_bank(bank_id)
  );

-- import_draft_files carries NO policy at all: with RLS on and nothing
-- permitting a row, a session sees nothing even if a grant were added by mistake.

-- -----------------------------------------------------------------------------
-- 6. Upload — the only way a draft is created
-- -----------------------------------------------------------------------------

/**
 * Stores an uploaded document and queues it for parsing.
 *
 * SECURITY DEFINER, because it writes `import_draft_files`, which `authenticated`
 * has no grant on at all. It therefore authorises explicitly, and with the
 * predicates rather than with `current_user`:
 *
 *   * a session must exist;
 *   * `app.can_access_bank()` — the WRITE predicate, not `can_read_bank()`. A
 *     reviewer can read a bank and can never author in it, so letting them start
 *     an import would be offering work that cannot be finished;
 *   * `app.is_authoring_role()` — the same role set the question INSERT policies
 *     use, so the authority to start an import is the authority to complete it.
 *
 * The bytes arrive base64-encoded because PostgREST passes a JSON string: base64
 * is a third smaller than the `\x` hex form a bytea parameter would otherwise
 * need, and on a 10 MB upload that is 3 MB of request body.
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

-- -----------------------------------------------------------------------------
-- 7. The worker's side
-- -----------------------------------------------------------------------------

/** Drafts waiting to be parsed. The sweeper beside the queue, as everywhere else. */
create or replace function public.pending_import_drafts(p_limit integer default 20)
returns table (draft_id uuid, status text, created_at timestamptz)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'parsing an import draft is a server-side concern' using errcode = '42501';
  end if;

  return query
  select d.id, d.status, d.created_at
  from public.import_drafts d
  where d.status = 'queued'
     -- A draft stuck in 'parsing' is a worker that died mid-job. Picking it up
     -- again after a few minutes is the same safety net the auto-submit sweeper
     -- is: parsing is idempotent, because it writes the whole row set at once.
     or (d.status = 'parsing' and d.updated_at < now() - interval '5 minutes')
  order by d.created_at
  limit least(greatest(p_limit, 1), 200);
end;
$fn$;

/** queued → parsing. Idempotent, so a retried job does not fail on its own claim. */
create or replace function public.claim_import_draft(p_draft_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_draft public.import_drafts%rowtype;
begin
  if not app.is_system_caller() then
    raise exception 'parsing an import draft is a server-side concern' using errcode = '42501';
  end if;

  select * into v_draft from public.import_drafts d where d.id = p_draft_id;
  if v_draft.id is null then
    raise exception 'import draft not found' using errcode = 'P0002';
  end if;

  if v_draft.status not in ('queued', 'parsing') then
    return jsonb_build_object(
      'draftId', p_draft_id, 'claimed', false, 'status', v_draft.status
    );
  end if;

  update public.import_drafts set status = 'parsing' where id = p_draft_id;

  return jsonb_build_object(
    'draftId',    p_draft_id,
    'claimed',    true,
    'status',     'parsing',
    'bankId',     v_draft.bank_id,
    'fileName',   v_draft.source_filename,
    'kind',       v_draft.source_kind,
    'bytes',      v_draft.source_bytes,
    'fingerprint', v_draft.fingerprint
  );
end;
$fn$;

/** The uploaded bytes, base64-encoded. Worker only, and only while unparsed. */
create or replace function public.read_import_draft_file(p_draft_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_data bytea;
begin
  if not app.is_system_caller() then
    raise exception 'the uploaded document is not readable from a session'
      using errcode = '42501';
  end if;

  select f.data into v_data from public.import_draft_files f where f.draft_id = p_draft_id;

  if v_data is null then
    raise exception 'the uploaded document is no longer stored for this draft'
      using errcode = 'P0002';
  end if;

  return encode(v_data, 'base64');
end;
$fn$;

/**
 * Writes the parse result and releases the bytes.
 *
 * One statement set, one transaction: the rows, the notes, the counts, the
 * status and the deletion of the staged file either all happen or none do. The
 * DELETE is the point — once a document has been turned into draft rows there is
 * no further use for the original, and an unreleased question paper sitting in a
 * table indefinitely is a confidentiality cost with nothing on the other side of
 * the ledger.
 */
create or replace function public.complete_import_draft(
  p_draft_id uuid,
  p_status   text,
  p_rows     jsonb default '[]'::jsonb,
  p_notes    jsonb default '{}'::jsonb,
  p_error    text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_draft   public.import_drafts%rowtype;
  v_total   integer;
  v_flagged integer;
begin
  if not app.is_system_caller() then
    raise exception 'parsing an import draft is a server-side concern' using errcode = '42501';
  end if;

  if p_status not in ('ready', 'unparseable', 'failed') then
    raise exception 'a parse may only finish as ready, unparseable or failed (got "%")', p_status
      using errcode = '22023';
  end if;

  select * into v_draft from public.import_drafts d where d.id = p_draft_id;
  if v_draft.id is null then
    raise exception 'import draft not found' using errcode = 'P0002';
  end if;

  -- A draft a reviewer has already committed or cancelled is not overwritten by
  -- a late-arriving job.
  if v_draft.status in ('committed', 'cancelled') then
    return jsonb_build_object('draftId', p_draft_id, 'applied', false, 'status', v_draft.status);
  end if;

  if jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be a JSON array' using errcode = '22023';
  end if;

  v_total := jsonb_array_length(p_rows);
  select count(*)::integer into v_flagged
  from jsonb_array_elements(p_rows) as row
  where jsonb_array_length(coalesce(row -> 'flags', '[]'::jsonb)) > 0;

  update public.import_drafts
     set status       = p_status,
         rows_jsonb   = p_rows,
         notes_jsonb  = coalesce(p_notes, '{}'::jsonb),
         total_rows   = v_total,
         flagged_rows = coalesce(v_flagged, 0),
         error        = left(p_error, 2000)
   where id = p_draft_id;

  -- The document has served its purpose.
  delete from public.import_draft_files f where f.draft_id = p_draft_id;

  return jsonb_build_object(
    'draftId', p_draft_id, 'applied', true, 'status', p_status,
    'totalRows', v_total, 'flaggedRows', coalesce(v_flagged, 0)
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 8. The reviewer's side
-- -----------------------------------------------------------------------------

/**
 * Saves the reviewer's edits.
 *
 * SECURITY INVOKER: the RLS policy and the update guard are what authorise it,
 * which is the same arrangement the commit needs and so the same arrangement
 * used here, rather than two different ones in one file.
 */
create or replace function public.save_import_draft_rows(
  p_draft_id uuid,
  p_rows     jsonb
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
declare
  v_total   integer;
  v_flagged integer;
begin
  if jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be a JSON array' using errcode = '22023';
  end if;

  if jsonb_array_length(p_rows) > 500 then
    raise exception 'an import draft may hold at most 500 questions' using errcode = '22023';
  end if;

  v_total := jsonb_array_length(p_rows);
  select count(*)::integer into v_flagged
  from jsonb_array_elements(p_rows) as row
  where jsonb_array_length(coalesce(row -> 'flags', '[]'::jsonb)) > 0;

  -- Qualified, and guarded on the status: a draft that was committed or
  -- cancelled while the reviewer had the page open is not silently edited.
  update public.import_drafts
     set rows_jsonb   = p_rows,
         total_rows   = v_total,
         flagged_rows = coalesce(v_flagged, 0)
   where id = p_draft_id
     and status = 'ready';

  if not found then
    raise exception 'this import draft is not awaiting review' using errcode = '42501';
  end if;

  return jsonb_build_object('draftId', p_draft_id, 'totalRows', v_total);
end;
$fn$;

/**
 * COMMIT — the reviewed questions become real, through the Pass 1 RPC.
 *
 * SECURITY INVOKER, and that is the whole point of the function. It calls
 * `public.import_questions_batch()`, which is itself SECURITY INVOKER so that
 * every INSERT inside it is subject to RLS and to the 0002 policies. Wrapping
 * this in a DEFINER would make those inserts run as the owner, who bypasses RLS
 * — the PDF path would quietly have different authorisation from the XLSX path
 * while appearing to share it.
 *
 * Both writes are in ONE transaction: a plpgsql body is one transaction, so if
 * `import_questions_batch` raises on the last row, the draft never flips to
 * committed; and if the draft flip fails, the questions roll back with it. The
 * audit row is written inside `import_questions_batch`, as it always has been.
 *
 * `p_rows` is in `import_questions_batch`'s own shape — already validated in
 * Node by the SAME mapRow() pipeline the XLSX commit runs. That is what makes
 * the two paths identical rather than merely similar.
 */
create or replace function public.commit_import_draft(
  p_draft_id uuid,
  p_rows     jsonb
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
declare
  v_draft  public.import_drafts%rowtype;
  v_result jsonb;
begin
  -- RLS hides a draft the caller may not reach, so absent is also forbidden.
  select * into v_draft from public.import_drafts d where d.id = p_draft_id;
  if v_draft.id is null then
    raise exception 'import draft not found' using errcode = 'P0002';
  end if;

  if v_draft.status <> 'ready' then
    raise exception 'this import draft is "%" and cannot be committed', v_draft.status
      using errcode = '42501';
  end if;

  -- The questions. Same RPC, same transaction, same audit entry as an XLSX
  -- import; the file name carries the draft so the trail says which upload it
  -- came from.
  v_result := public.import_questions_batch(
    v_draft.bank_id,
    p_rows,
    v_draft.source_filename,
    v_draft.fingerprint
  );

  -- Qualified and status-guarded, so two simultaneous confirms cannot both
  -- import: the loser finds no row, raises, and rolls its own inserts back.
  update public.import_drafts
     set status              = 'committed',
         committed_at        = now(),
         committed_questions = (v_result ->> 'questionsCreated')::integer,
         audit_event_id      = (v_result ->> 'auditEventId')::bigint
   where id = p_draft_id
     and status = 'ready';

  if not found then
    raise exception 'this import draft was committed or cancelled concurrently'
      using errcode = '40001';
  end if;

  return v_result || jsonb_build_object('draftId', p_draft_id, 'status', 'committed');
end;
$fn$;

/** Abandons a draft. The row stays: an upload that happened is a fact. */
create or replace function public.cancel_import_draft(p_draft_id uuid)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
begin
  update public.import_drafts
     set status = 'cancelled'
   where id = p_draft_id
     and status in ('queued', 'parsing', 'ready', 'unparseable', 'failed');

  if not found then
    raise exception 'this import draft cannot be cancelled' using errcode = '42501';
  end if;

  return jsonb_build_object('draftId', p_draft_id, 'status', 'cancelled');
end;
$fn$;

-- =============================================================================
-- 9. GRANTS
--
-- Two revokes per function, both load-bearing (the Pass 5 lesson):
--   * `from public`           — SQL's implicit EXECUTE grant to PUBLIC;
--   * `from anon, authenticated` — Supabase's named default-privilege grants.
-- Either alone leaves `anon` a path in, through PUBLIC or by name.
--
-- NO NEW ANONYMOUS-CALLABLE SURFACE.
-- =============================================================================

-- (a) Worker only.
revoke all on function public.pending_import_drafts(integer)                   from public, anon, authenticated;
revoke all on function public.claim_import_draft(uuid)                         from public, anon, authenticated;
revoke all on function public.read_import_draft_file(uuid)                     from public, anon, authenticated;
revoke all on function public.complete_import_draft(uuid, text, jsonb, jsonb, text) from public, anon, authenticated;
grant execute on function public.pending_import_drafts(integer)                   to service_role;
grant execute on function public.claim_import_draft(uuid)                         to service_role;
grant execute on function public.read_import_draft_file(uuid)                     to service_role;
grant execute on function public.complete_import_draft(uuid, text, jsonb, jsonb, text) to service_role;

-- (b) Session required.
revoke all on function public.create_import_draft(uuid, text, text, text, text) from public, anon;
revoke all on function public.save_import_draft_rows(uuid, jsonb)               from public, anon;
revoke all on function public.commit_import_draft(uuid, jsonb)                  from public, anon;
revoke all on function public.cancel_import_draft(uuid)                         from public, anon;
grant execute on function public.create_import_draft(uuid, text, text, text, text) to authenticated, service_role;
grant execute on function public.save_import_draft_rows(uuid, jsonb)               to authenticated, service_role;
grant execute on function public.commit_import_draft(uuid, jsonb)                  to authenticated, service_role;
grant execute on function public.cancel_import_draft(uuid)                         to authenticated, service_role;
