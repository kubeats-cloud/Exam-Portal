-- =============================================================================
-- 0012_proctoring_identity.sql — Pass 9
--   (proctored exam mode: start-of-exam identity capture + live snapshots)
--
-- docs/BUILD-SPEC.md §15.1. Five things happen here:
--
--   1. **`media_assets` learns to hold a capture as well as a question figure.**
--      §15.1 names that table, so this extends it rather than adding a rival —
--      but a candidate's face and an exam figure are different enough that the
--      row carries a `kind`, a `bucket` and an `attempt_id`, and the content
--      addressing that makes two identical figures ONE row is withdrawn from
--      captures (see §2 — deduplicating across candidates would be a leak).
--   2. **A private `proctor-captures` bucket with no policy**, as Pass 7 gave
--      `question-media` and Pass 8 gave `answer-artifacts`. One way in (a
--      server-side upload), one way out (a signed URL), both authorised by our
--      own predicates.
--   3. **`attempt_identity`** — consent, the two photographs, and a human's
--      verdict on them, one row per attempt.
--   4. **The gate.** `start_attempt()` is re-emitted: on a proctored exam the
--      clock does not start until consent has been given and the photographs
--      taken, or an invigilator has waived the check. §15.1's "the timer starts
--      only after this step completes".
--   5. **An erasure path that cannot leave bytes behind.** Captures are
--      destroyed by a retention sweeper and by a deliberate purge, and BOTH go
--      through a tombstone queue — so an attempt deleted by the Pass 4 cascade
--      destroys its photographs too, rather than orphaning them in a bucket
--      forever. See §6.
--
-- ## What this migration does NOT contain
--
-- Any processing of an image. There is no face geometry, no template, no
-- comparison, no score and no third-party call anywhere in this pass — §15.1
-- rules it out and this reads that as "none at all". Verification is a human
-- looking at two photographs and pressing a button, and the row records who
-- pressed it.
--
-- ## Consent is a PRECONDITION, not a screen
--
-- Every write path to a capture checks `attempt_identity.consent = 'consented'`
-- first — the identity photographs AND the stills. A candidate who declined, or
-- who has not been asked, has no accepted capture kind at all, so there is no
-- request sequence, retry or stale tab through which an image of them reaches
-- our storage. "Never silently capture on decline" is therefore a property of
-- the schema rather than a property of the runner.
--
-- ## Reach, in one sentence per actor
--
--   candidate     their OWN captures, through attempt-scoped functions. They can
--                 enumerate nobody else's: there is no SELECT policy on a
--                 capture row at all, and every function takes an attempt id it
--                 then checks ownership of.
--   invigilator   the captures of an attempt they may invigilate, to verify or
--                 reject (`app.can_invigilate_attempt()`).
--   reviewer      the same captures, read-only — Pass 5's rule that watching a
--                 sitting and acting on one are different authorities.
--   everyone else nothing. `anon` is granted no function in this file.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight
--
--    `media_assets` is about to gain NOT NULL columns with defaults and a
--    partial unique index. Both are safe on existing rows (every one of them is
--    a question figure), but the kind/bucket shape constraint is validated
--    against them, so say so plainly if a hand-written row would violate it.
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_bad integer;
begin
  select count(*) into v_bad
  from public.media_assets m
  where m.storage_key is null or coalesce(btrim(m.alt_text), '') = '';

  if v_bad > 0 then
    raise exception
      '% existing media_assets row(s) have no storage key or no description. Pass 7 required '
      'both; describe or delete them before applying this migration.', v_bad
      using errcode = '23514';
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. media_assets holds captures as well as question figures
-- -----------------------------------------------------------------------------

/**
 * What this row is a picture of.
 *
 * `question` is every row that existed before this migration, which is why it
 * is the default — and the default is then DROPPED below, so a new row has to
 * say. A kind that is not `question` is a capture: it belongs to one attempt,
 * it lives in the proctoring bucket, and no session can select it.
 */
alter table public.media_assets
  add column if not exists kind text not null default 'question';

alter table public.media_assets
  drop constraint if exists media_assets_kind_check;
alter table public.media_assets
  add constraint media_assets_kind_check
  check (kind in ('question', 'id_card', 'face', 'proctor_snapshot'));

/**
 * Which bucket the bytes are in.
 *
 * Stored rather than derived from `kind`, because the storage key alone is not
 * enough to fetch an object and a signing function that had to re-derive the
 * bucket from the kind would be one `case` expression away from signing the
 * wrong one. The shape constraint below keeps the two in step.
 */
alter table public.media_assets
  add column if not exists bucket text not null default 'question-media';

alter table public.media_assets
  drop constraint if exists media_assets_bucket_check;
alter table public.media_assets
  add constraint media_assets_bucket_check
  check (bucket in ('question-media', 'proctor-captures'));

/**
 * The attempt a capture belongs to — NULL for a question figure.
 *
 * `on delete cascade` is load-bearing and is half of the erasure guarantee: when
 * Pass 4's deletion path removes an attempt, its photographs go with it. The
 * other half is the tombstone trigger in §6, which turns that row deletion into
 * an actual destruction of the bytes.
 */
alter table public.media_assets
  add column if not exists attempt_id uuid references public.attempts (id) on delete cascade;

/** The device's clock when the still was taken. Recorded, never trusted. */
alter table public.media_assets
  add column if not exists client_ts timestamptz;

-- A row is one thing or the other, wholly. No half-filled mixtures (the §4
-- section_rules rule, applied to a table that now has two purposes).
alter table public.media_assets
  drop constraint if exists media_assets_kind_shape;
alter table public.media_assets
  add constraint media_assets_kind_shape
  check (
    (kind = 'question' and attempt_id is null and bucket = 'question-media')
    or (kind <> 'question' and attempt_id is not null and bucket = 'proctor-captures')
  );

/**
 * A capture is never a GIF.
 *
 * Pass 7's four raster formats are right for a question figure; a photograph of
 * a person is one of three. An animated image is not a still, and §15.1 is
 * specific that this module stores stills.
 */
alter table public.media_assets
  drop constraint if exists media_assets_capture_mime;
alter table public.media_assets
  add constraint media_assets_capture_mime
  check (kind = 'question' or mime in ('image/png', 'image/jpeg', 'image/webp'));

/**
 * CONTENT ADDRESSING IS WITHDRAWN FROM CAPTURES, and this is the most important
 * line in this section.
 *
 * Pass 7's `unique (org_id, sha256)` makes the same picture one row with one
 * description, which is exactly right for a figure an examiner uploads twice.
 * Applied to candidate photographs it is a disclosure: two candidates whose
 * webcams produce identical bytes — a covered lens, a dark room, a failed
 * capture that writes a uniform frame — would COLLIDE, and the second upload
 * would either fail or silently attach the first candidate's image to the second
 * candidate's attempt. Either outcome is a privacy incident, and the second one
 * would also put the wrong person's face in front of an invigilator.
 *
 * So the uniqueness becomes a PARTIAL index over question media only. Captures
 * are per-attempt by nature; `uploadProctorCapture` gives each one a random key.
 */
do $dedupe$
declare
  v_name text;
begin
  select c.conname into v_name
  from pg_constraint c
  join pg_class t on t.oid = c.conrelid
  join pg_namespace n on n.oid = t.relnamespace
  where n.nspname = 'public'
    and t.relname = 'media_assets'
    and c.contype = 'u'
    and (
      select array_agg(a.attname::text order by a.attname)
      from unnest(c.conkey) as k(attnum)
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
    ) = array['org_id', 'sha256']
  limit 1;

  if v_name is not null then
    execute format('alter table public.media_assets drop constraint %I', v_name);
  end if;
end;
$dedupe$;

create unique index if not exists media_assets_question_sha_idx
  on public.media_assets (org_id, sha256)
  where kind = 'question';

-- The invigilator's panel and the retention sweeper both ask "which captures
-- belong to this attempt?".
create index if not exists media_assets_attempt_idx
  on public.media_assets (attempt_id, kind, created_at)
  where attempt_id is not null;

-- The retention sweeper's own query: the oldest capture first, question figures
-- excluded entirely.
create index if not exists media_assets_capture_age_idx
  on public.media_assets (created_at)
  where kind <> 'question';

/**
 * The defaults STAY, and the shape constraint is what makes them safe.
 *
 * Dropping them would read better — "a new row must say what it is" — but the
 * thing a careless insert would forget is that it is a CAPTURE, and the only two
 * paths that create one name the kind explicitly. What catches a future pass
 * that forgets is `media_assets_kind_shape`: a row with an `attempt_id` and the
 * defaulted `kind = 'question'` violates it. So the constraint does the work,
 * and Pass 7's insert path (lib/services/media) keeps working untouched.
 */

comment on table public.media_assets is
  'Images. `kind = question` is a figure on a question paper (BUILD-SPEC §4), content-addressed '
  'per org and reachable by authoring roles. Every other kind is a PROCTORING CAPTURE '
  '(§15.1) — bound to one attempt, in the policy-less proctor-captures bucket, reachable only '
  'through the attempt or invigilation path, and destroyed by the retention sweeper.';

/**
 * Re-emitted: an asset's identity is immutable, now including what it is of.
 *
 * Pass 7 pinned the bytes so a published question could not be re-pointed at
 * different content. The same argument applies with more force here: a capture
 * whose `kind`, `attempt_id` or `bucket` could be edited is a photograph that
 * could be moved onto somebody else's attempt.
 */
create or replace function app.guard_media_asset_update()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if new.id <> old.id
     or new.org_id <> old.org_id
     or new.storage_key <> old.storage_key
     or new.sha256 <> old.sha256
     or new.mime <> old.mime
     or new.bytes is distinct from old.bytes
     or new.created_at <> old.created_at
     or new.kind <> old.kind
     or new.bucket <> old.bucket
     or new.attempt_id is distinct from old.attempt_id then
    raise exception
      'a media asset''s content cannot be changed; upload a new image instead'
      using errcode = '42501';
  end if;
  return new;
end;
$fn$;

/**
 * Reach, narrowed to question media.
 *
 * Pass 7 let authoring roles and reviewers select every asset in the org, which
 * was correct when every asset was an exam figure. A capture must not be in that
 * set: an examiner has no business enumerating the faces of a cohort, and a
 * `select('*')` on this table must not become a second, softer way to them.
 *
 * Captures therefore have NO select policy. With RLS on and nothing permitting
 * the row, a session cannot read one even if a grant appeared by mistake — the
 * Pass 8 `capture_tokens` discipline, applied to the images themselves.
 */
drop policy if exists media_assets_select on public.media_assets;
create policy media_assets_select on public.media_assets
  for select to authenticated
  using (
    kind = 'question'
    and org_id = app.current_org_id()
    and (
      app.is_authoring_role()
      or app.has_role(array['reviewer'], 'org', org_id)
    )
  );

-- Deleting a CAPTURE is an erasure and goes through purge_attempt_captures(),
-- which audits it. An org admin's direct delete stays available for question
-- figures only.
drop policy if exists media_assets_delete on public.media_assets;
create policy media_assets_delete on public.media_assets
  for delete to authenticated
  using (
    kind = 'question'
    and org_id = app.current_org_id()
    and app.is_org_admin(org_id)
    and not app.media_asset_in_use(id)
  );

/**
 * 0002 let any authoring role UPDATE any asset in the org. The immutability
 * trigger leaves only `alt_text` editable, so the exposure is small — but it is
 * still a write path into a capture row, and a capture's description is written
 * by the server from a fixed sentence per kind. Narrowed to question media.
 */
drop policy if exists media_assets_update on public.media_assets;
create policy media_assets_update on public.media_assets
  for update to authenticated
  using (kind = 'question' and org_id = app.current_org_id() and app.is_authoring_role())
  with check (kind = 'question' and org_id = app.current_org_id() and app.is_authoring_role());

/**
 * An insert policy, if 0002 left one, must not be a way to fabricate a capture.
 *
 * Captures are written by SECURITY DEFINER functions that authorise explicitly;
 * `authenticated` needs no insert path to them, and a policy that allowed one
 * would let a candidate claim a photograph they never took.
 */
drop policy if exists media_assets_insert on public.media_assets;
create policy media_assets_insert on public.media_assets
  for insert to authenticated
  with check (
    kind = 'question'
    and org_id = app.current_org_id()
    and app.is_authoring_role()
  );

-- -----------------------------------------------------------------------------
-- 3. The capture bucket
--
--    Private, and capped at the bucket as well as in the contracts. Idempotent,
--    so a re-run or a project where it was created by hand is a no-op.
--
--    NO policy is created on storage.objects for it, and that is the security
--    design rather than an omission — see the header.
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'proctor-captures',
  'proctor-captures',
  false,
  4194304,
  array['image/png', 'image/jpeg', 'image/webp']
)
on conflict (id) do update
  set public             = false,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- -----------------------------------------------------------------------------
-- 4. attempt_identity
-- -----------------------------------------------------------------------------

/**
 * The start-of-exam identity check for one attempt (§15.1).
 *
 * ## Why consent is a column and not an inference
 *
 * "The candidate has no row" and "the candidate said no" are different facts
 * with different consequences, and only one of them is an absence. A `declined`
 * row is the POSITIVE record that we asked, were told no, and captured nothing —
 * which is the thing a regulator or an appeal would want to see, and which an
 * empty table could never show.
 *
 * ## Why the verdict does not gate the start
 *
 * §15.1 puts verification on the invigilator's dashboard "for manual
 * verification" — a human looking at a photograph, on their clock. Holding six
 * hundred candidates at a consent screen until somebody clicks Verify would turn
 * a safeguard into an outage. So CAPTURE gates the start and a REJECTION stops
 * the paper; `pending` lets the exam run and leaves the check to be done while
 * it does. lib/engine/proctoring/identity.ts is the definition of that rule and
 * app.identity_gate_satisfied() below is its enforcement.
 */
create table public.attempt_identity (
  attempt_id        uuid primary key references public.attempts (id) on delete cascade,
  -- Denormalised so every policy and the retention sweeper are one lookup.
  user_id           uuid not null references public.profiles (id) on delete cascade,
  schedule_id       uuid not null references public.schedules (id) on delete cascade,
  org_id            uuid not null references public.orgs (id) on delete cascade,

  -- Null until the candidate has answered. Never defaulted: see above.
  consent           text check (consent in ('consented', 'declined')),
  consent_at        timestamptz,
  /**
   * The non-camera route the candidate was shown when they declined.
   *
   * Snapshotted from the exam version's `decline_alternative` at the moment of
   * declining, rather than read back later. The version is frozen so it would
   * not change — but what matters is what this candidate was actually told, and
   * recording it makes that answerable without reasoning about settings.
   */
  alternative_route text check (alternative_route is null or length(alternative_route) <= 1000),

  -- `on delete set null`: destroying the image must not destroy the record that
  -- a check happened. `purged_at` is what says the images are gone.
  id_card_asset_id  uuid references public.media_assets (id) on delete set null,
  face_asset_id     uuid references public.media_assets (id) on delete set null,
  captured_at       timestamptz,

  verdict           text not null default 'pending'
                      check (verdict in ('pending', 'verified', 'rejected')),
  -- Bare uuid with no foreign key, for migration 0006's reason: closing an
  -- invigilator's account must not rewrite who verified an identity.
  verified_by       uuid,
  verified_at       timestamptz,
  verify_note       text check (verify_note is null or length(verify_note) <= 1000),

  -- §15.1's "or is bypassed by policy": an invigilator standing next to the
  -- candidate has better evidence than a photograph, and a broken webcam at
  -- 09:00 must not be the end of somebody's exam.
  bypassed_at       timestamptz,
  bypassed_by       uuid,
  bypass_reason     text check (bypass_reason is null or length(bypass_reason) <= 1000),

  -- Set when the retention sweeper or a deliberate erasure destroyed the images.
  purged_at         timestamptz,
  purge_reason      text check (purge_reason is null or length(purge_reason) <= 1000),

  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),

  -- An answered consent question has a timestamp, and vice versa.
  constraint attempt_identity_consent_shape check (
    (consent is null and consent_at is null)
    or (consent is not null and consent_at is not null)
  ),
  -- A decline captures nothing. Enforced here as well as in every write path,
  -- because this is the invariant the whole module rests on.
  constraint attempt_identity_decline_is_empty check (
    consent is distinct from 'declined'
    or (id_card_asset_id is null and face_asset_id is null and captured_at is null)
  ),
  -- A verdict that is not `pending` names who reached it and when.
  constraint attempt_identity_verdict_shape check (
    verdict = 'pending'
    or (verified_by is not null and verified_at is not null)
  ),
  -- A rejection says why. Refusing somebody their exam is the most consequential
  -- action on the invigilator's screen.
  constraint attempt_identity_rejection_has_note check (
    verdict <> 'rejected' or coalesce(btrim(verify_note), '') <> ''
  ),
  constraint attempt_identity_bypass_shape check (
    (bypassed_at is null and bypassed_by is null)
    or (bypassed_at is not null and bypassed_by is not null
        and coalesce(btrim(bypass_reason), '') <> '')
  )
);
comment on table public.attempt_identity is
  'The start-of-exam identity check for one attempt (BUILD-SPEC §15.1): what the candidate '
  'consented to, the two photographs, and a human invigilator''s verdict on them. No biometric '
  'processing of any kind is performed on the images.';

create index attempt_identity_schedule_idx on public.attempt_identity (schedule_id, verdict);
create index attempt_identity_user_idx     on public.attempt_identity (user_id);
-- The retention sweeper looks for exactly this.
create index attempt_identity_unpurged_idx on public.attempt_identity (captured_at)
  where purged_at is null and captured_at is not null;

create trigger attempt_identity_set_updated_at
  before update on public.attempt_identity
  for each row execute function app.set_updated_at();

/**
 * Consent, once given or refused, is not quietly rewritten.
 *
 * A candidate may of course change their mind — but that goes through
 * `record_identity_consent()`, which purges on withdrawal and audits both ways.
 * What this refuses is an UPDATE that edits the recorded answer without going
 * through it, including by `service_role`: the consent record is the evidence
 * that we asked, and evidence that the system can silently amend is not
 * evidence. A verdict, by contrast, is legitimately revised — an invigilator who
 * rejected the wrong row must be able to put it right.
 */
create or replace function app.guard_attempt_identity()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if new.attempt_id <> old.attempt_id
     or new.user_id <> old.user_id
     or new.org_id <> old.org_id then
    raise exception 'an identity check cannot be moved to another attempt'
      using errcode = '42501';
  end if;

  -- A consent timestamp may be re-stamped only when the DECISION changed, which
  -- is what a withdrawal is.
  if old.consent is not null
     and new.consent is not distinct from old.consent
     and new.consent_at is distinct from old.consent_at then
    raise exception 'when consent was given or refused is not editable'
      using errcode = '42501';
  end if;

  -- Purging is one-way, like Pass 4's release. A destroyed photograph does not
  -- come back, and a row that said it was destroyed must not stop saying so.
  if old.purged_at is not null and new.purged_at is null then
    raise exception 'captures that were destroyed cannot be un-destroyed'
      using errcode = '42501';
  end if;

  return new;
end;
$fn$;

create trigger attempt_identity_guard
  before update on public.attempt_identity
  for each row execute function app.guard_attempt_identity();

-- -----------------------------------------------------------------------------
-- 5. The event vocabulary grows
-- -----------------------------------------------------------------------------

/**
 * §15.1 links proctor snapshots to the attempt through
 * `integrity_events(type = 'proctor_snapshot')`, so the still and the tab-switch
 * that happened beside it are rows in ONE timeline an invigilator reads top to
 * bottom. The identity events join them for the same reason.
 *
 * All eight are SERVER-written: `record_integrity_event()` is re-emitted in §11
 * to refuse them from a session, because a client able to post
 * `identity_verified` could forge the record of a check that never happened.
 */
alter table public.integrity_events
  drop constraint if exists integrity_events_type_check;
alter table public.integrity_events
  add constraint integrity_events_type_check
  check (type in (
    -- countable: the candidate left the paper
    'visibility_hidden', 'window_blur', 'fullscreen_exit',
    -- observed: worth a timeline entry, never a warning
    'fullscreen_entered', 'copy_blocked', 'paste_blocked', 'context_menu_blocked',
    -- written by the server about its own actions
    'session_claimed', 'session_superseded', 'auto_suspended',
    'attempt_paused', 'attempt_resumed', 'attempt_extended', 'attempt_reopened',
    'login_locked', 'login_unlocked',
    -- Pass 9 (BUILD-SPEC §15.1), all server-written
    'identity_consent', 'identity_declined', 'identity_captured',
    'identity_verified', 'identity_rejected', 'identity_bypassed',
    'proctor_snapshot', 'captures_purged'
  ));

/** Verifying an identity and waiving the check are invigilator actions. */
alter table public.invigilator_actions
  drop constraint if exists invigilator_actions_action_check;
alter table public.invigilator_actions
  add constraint invigilator_actions_action_check
  check (action in (
    'pause', 'resume', 'extend', 'reopen', 'unlock',
    'identity_verify', 'identity_reject', 'identity_bypass', 'captures_purge'
  ));

-- -----------------------------------------------------------------------------
-- 6. The tombstone queue — why an erasure cannot leave bytes behind
--
--    Deleting a `media_assets` row makes a capture unreachable. It does not
--    delete the OBJECT, because Postgres cannot reach Storage — and an
--    unreachable photograph of somebody's face is still a photograph of their
--    face, sitting in a bucket, for ever.
--
--    There are two ways a capture row goes away, and only one of them is a
--    function we wrote: a deliberate purge, and the CASCADE from
--    `attempts` when Pass 4's deletion path removes an attempt (or from
--    `schedules`, or `orgs`, above it). A purge function could delete the bytes
--    itself; nothing can intercept the cascade.
--
--    So both are funnelled through a BEFORE DELETE trigger that records the
--    storage key, and the worker drains the queue and destroys the objects. The
--    trigger INSERTS — it never raises — because Pass 4 §18 and Pass 5 both
--    established that a DELETE trigger which aborts makes the whole tree
--    undeletable.
-- -----------------------------------------------------------------------------
create table public.storage_purge_queue (
  id          bigint generated always as identity primary key,
  bucket      text not null check (bucket in ('question-media', 'proctor-captures')),
  storage_key text not null,
  -- Kept for the audit trail only. The attempt itself may already be gone, so
  -- this is a bare uuid with no foreign key by necessity as well as by choice.
  attempt_id  uuid,
  kind        text not null,
  reason      text not null default 'deleted' check (length(reason) <= 200),
  queued_at   timestamptz not null default now(),
  -- Claimed by the worker, then stamped when the object is actually gone.
  claimed_at  timestamptz,
  purged_at   timestamptz,
  attempts    integer not null default 0 check (attempts >= 0),
  last_error  text check (last_error is null or length(last_error) <= 500)
);
comment on table public.storage_purge_queue is
  'Storage objects whose row is gone and whose bytes are not yet. Drained by the worker. The '
  'reason this exists: a cascade delete cannot be intercepted, so without it an erased or '
  'deleted attempt would leave a candidate''s photograph in the bucket indefinitely.';

create index storage_purge_queue_pending_idx on public.storage_purge_queue (queued_at)
  where purged_at is null;

create or replace function app.queue_storage_purge()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  /**
   * Captures only.
   *
   * A question figure's bytes are deliberately left in place when its row goes —
   * Pass 7 says so, and a re-applied migration can still serve them. A capture
   * is the opposite: the row going away is the whole point, and the bytes must
   * follow.
   */
  if old.kind <> 'question' then
    insert into public.storage_purge_queue (bucket, storage_key, attempt_id, kind, reason)
    values (old.bucket, old.storage_key, old.attempt_id, old.kind, 'row_deleted')
    on conflict do nothing;
  end if;

  return old;
end;
$fn$;

create trigger media_assets_queue_purge
  before delete on public.media_assets
  for each row execute function app.queue_storage_purge();

-- -----------------------------------------------------------------------------
-- 7. Authorisation predicates
--
--    Declared BEFORE the policies that call them: Postgres resolves a policy
--    expression at CREATE POLICY time (the Pass 8 note).
-- -----------------------------------------------------------------------------

/**
 * Who may LOOK at an attempt's captures?
 *
 * The candidate themselves — these are photographs OF them, and the DPDP Act's
 * right of access is not satisfied by "we have it and you may not see it" — and
 * the staff who may watch the sitting, which `app.can_watch_attempt()` already
 * defines as delivery staff including `reviewer`.
 *
 * Deliberately NOT the grader role: Pass 8 built blind marking by making sure a
 * marker cannot learn whose work they hold, and a face would undo that in one
 * click.
 */
create or replace function app.can_view_captures(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.owns_attempt(p_attempt_id) or app.can_watch_attempt(p_attempt_id);
$fn$;

/**
 * The exam version's frozen proctoring block, for one attempt.
 *
 * A candidate cannot read `exam_versions`, so every function that needs to know
 * whether this exam proctors goes through here. Returns `{}` rather than null
 * when the version predates this pass, so a caller's `->>` never has to
 * distinguish "absent" from "absent".
 */
create or replace function app.attempt_proctoring(p_attempt_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(ev.settings_jsonb -> 'proctoring', '{}'::jsonb)
  from public.attempts a
  join public.exam_versions ev on ev.id = a.exam_version_id
  where a.id = p_attempt_id;
$fn$;

/** Does this exam ask for an identity check? Reads the frozen settings only. */
create or replace function app.attempt_identity_required(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select coalesce(
    (app.attempt_proctoring(p_attempt_id) ->> 'identity_check')::boolean,
    (app.attempt_proctoring(p_attempt_id) ->> 'identityCheck')::boolean,
    false
  );
$fn$;

/**
 * THE GATE, in SQL.
 *
 * `lib/engine/proctoring/identity.ts::identityGate()` is the definition of this
 * rule; this restates it because §5 requires a boundary to exist in more than
 * one layer, and because `start_attempt()` must not depend on a caller having
 * asked the engine first. The two are kept in step by
 * tests/integration/proctoring.test.ts, which drives a real attempt through
 * every branch, and by the unit tests over the engine.
 *
 * The order matters and matches the engine's: a waiver beats everything, a
 * decline is reported before the missing photographs (re-prompting somebody who
 * declined is how a "working alternative" becomes a loop), and a rejection is
 * only reachable once there is something to reject.
 */
create or replace function app.identity_gate_satisfied(p_attempt_id uuid)
returns boolean
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_settings jsonb;
  v_row      public.attempt_identity%rowtype;
  v_need_id  boolean;
  v_need_face boolean;
begin
  if not app.attempt_identity_required(p_attempt_id) then
    return true;
  end if;

  select * into v_row from public.attempt_identity i where i.attempt_id = p_attempt_id;

  if v_row.bypassed_at is not null then
    return true;
  end if;

  if v_row.attempt_id is null or v_row.consent is null or v_row.consent = 'declined' then
    return false;
  end if;

  v_settings := app.attempt_proctoring(p_attempt_id);
  -- Absent means required: an exam that switched the check on and said nothing
  -- about the two photographs wants both (the engine's defaults).
  v_need_id := coalesce(
    (v_settings ->> 'require_id_card')::boolean,
    (v_settings ->> 'requireIdCard')::boolean,
    true
  );
  v_need_face := coalesce(
    (v_settings ->> 'require_face')::boolean,
    (v_settings ->> 'requireFace')::boolean,
    true
  );

  if v_need_id and v_row.id_card_asset_id is null then return false; end if;
  if v_need_face and v_row.face_asset_id is null then return false; end if;

  return v_row.verdict <> 'rejected';
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 8. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.attempt_identity    enable row level security;
alter table public.storage_purge_queue enable row level security;

/**
 * A candidate reads their own identity record.
 *
 * They may see that they consented, that two photographs exist, and what an
 * invigilator decided — all facts about them. They may not WRITE any of it:
 * consent goes through `record_identity_consent()`, captures through
 * `attach_identity_capture()`, and the verdict is not theirs at all.
 */
create policy attempt_identity_select_own on public.attempt_identity
  for select to authenticated
  using (user_id = (select auth.uid()));

/** Delivery staff read the records of sittings they may watch. */
create policy attempt_identity_select_staff on public.attempt_identity
  for select to authenticated
  using (app.can_watch_attempt(attempt_id));

-- No INSERT, UPDATE or DELETE policy for anyone. Every write is a SECURITY
-- DEFINER function that authorises explicitly, and `authenticated` holds no
-- write grant on the table either (§9) — two independent reasons a session
-- cannot fabricate a consent record.

-- `storage_purge_queue` carries NO policy at all. It is the worker's work list
-- and a session has no business reading storage keys.

-- -----------------------------------------------------------------------------
-- 9. Grants
-- -----------------------------------------------------------------------------
revoke all on public.attempt_identity    from anon, authenticated;
revoke all on public.storage_purge_queue from anon, authenticated;

grant select on public.attempt_identity to authenticated;
grant select, insert, update, delete on public.attempt_identity    to service_role;
grant select, insert, update, delete on public.storage_purge_queue to service_role;
grant usage, select on sequence public.storage_purge_queue_id_seq  to service_role;

-- -----------------------------------------------------------------------------
-- 10. The RPCs
-- -----------------------------------------------------------------------------

/**
 * Records the candidate's answer to the consent question.
 *
 * ## Only while the attempt has not started
 *
 * §15.1 places the consent screen before the timer, and that is also the only
 * place a clean answer can be given: withdrawing consent halfway through a paper
 * raises questions about the sitting that a function cannot settle (does the
 * exam continue? does the invigilator need to know? what happens to the stills
 * already taken?). Those are an invigilator's call, and they have
 * `purge_attempt_captures()` for the part that is mechanical.
 *
 * ## Withdrawal destroys what was captured
 *
 * A candidate who consented, was photographed, and then declines has their
 * photographs DELETED in this transaction — the row goes, the tombstone trigger
 * queues the bytes, and the worker destroys them. The DPDP Act's right to
 * withdraw consent is not met by a flag that stops future captures while the
 * earlier ones stay.
 */
create or replace function public.record_identity_consent(
  p_attempt_id  uuid,
  p_decision    text,
  p_alternative text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_system   boolean := app.is_system_caller();
  v_attempt  public.attempts%rowtype;
  v_existing public.attempt_identity%rowtype;
  v_purged   integer := 0;
begin
  if p_decision not in ('consented', 'declined') then
    raise exception 'consent must be "consented" or "declined", got "%"', p_decision
      using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (v_system or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if not app.attempt_identity_required(p_attempt_id) then
    raise exception 'this exam does not ask for an identity check' using errcode = '42501';
  end if;

  if v_attempt.status <> 'PRECREATED' then
    raise exception
      'the consent question is answered before the exam starts (status %). Speak to the '
      'invigilator if you want to change your answer now.', v_attempt.status
      using errcode = '42501';
  end if;

  select * into v_existing from public.attempt_identity i where i.attempt_id = p_attempt_id;

  if v_existing.attempt_id is null then
    insert into public.attempt_identity (
      attempt_id, user_id, schedule_id, org_id, consent, consent_at, alternative_route
    )
    values (
      p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
      p_decision, now(),
      case when p_decision = 'declined' then left(coalesce(p_alternative, ''), 1000) end
    );
  else
    -- Withdrawal: destroy the photographs in the same transaction as the answer.
    if p_decision = 'declined'
       and (v_existing.id_card_asset_id is not null or v_existing.face_asset_id is not null) then
      update public.attempt_identity
         set id_card_asset_id = null,
             face_asset_id    = null,
             captured_at      = null
       where attempt_id = p_attempt_id;

      delete from public.media_assets m
       where m.id in (v_existing.id_card_asset_id, v_existing.face_asset_id)
         and m.kind <> 'question';
      get diagnostics v_purged = row_count;
    end if;

    update public.attempt_identity
       set consent    = p_decision,
           consent_at = now(),
           alternative_route = case
             when p_decision = 'declined' then left(coalesce(p_alternative, v_existing.alternative_route, ''), 1000)
             else v_existing.alternative_route
           end
     where attempt_id = p_attempt_id;
  end if;

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    case when p_decision = 'consented' then 'identity_consent' else 'identity_declined' end,
    jsonb_build_object('decision', p_decision, 'capturesDestroyed', v_purged)
  );

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    coalesce(v_actor, v_attempt.user_id), v_attempt.org_id,
    case when p_decision = 'consented' then 'proctoring.consent' else 'proctoring.decline' end,
    'attempt', p_attempt_id,
    jsonb_build_object(
      'decision', p_decision,
      'capturesDestroyed', v_purged,
      'alternativeRoute', p_alternative
    )
  );

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'consent', p_decision,
    'capturesDestroyed', v_purged,
    'gateSatisfied', app.identity_gate_satisfied(p_attempt_id),
    'serverNow', now()
  );
end;
$fn$;

/**
 * Stores one identity photograph against the attempt.
 *
 * The BYTES are already in the bucket when this runs (the service-role client
 * put them there, because no session can reach that bucket); this is the row,
 * the authorisation and the audit. A refusal leaves the caller to remove the
 * object, exactly as `attach_answer_artifact()` does.
 *
 * Re-uploading a kind REPLACES it: a candidate whose first photograph was blurred
 * takes another, and holding both would mean keeping an image we have no use for
 * — the opposite of minimisation. The old row is deleted here, which tombstones
 * its bytes.
 */
create or replace function public.attach_identity_capture(
  p_attempt_id  uuid,
  p_kind        text,
  p_storage_key text,
  p_mime        text,
  p_bytes       bigint,
  p_sha256      text,
  p_alt_text    text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_system   boolean := app.is_system_caller();
  v_attempt  public.attempts%rowtype;
  v_identity public.attempt_identity%rowtype;
  v_settings jsonb;
  v_wanted   boolean;
  v_previous uuid;
  v_asset_id uuid;
begin
  if p_kind not in ('id_card', 'face') then
    raise exception 'an identity capture is an ID card or a face photograph, not "%"', p_kind
      using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (v_system or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if not app.attempt_identity_required(p_attempt_id) then
    raise exception 'this exam does not ask for an identity check' using errcode = '42501';
  end if;

  /**
   * PRECREATED or IN_PROGRESS.
   *
   * The ordinary case is the first: the check happens before the clock starts.
   * IN_PROGRESS is admitted because Pass 5's reopen puts a finalised attempt
   * back in progress, and a candidate whose identity was rejected in error and
   * then reopened must be able to supply a better photograph.
   */
  if v_attempt.status not in ('PRECREATED', 'IN_PROGRESS') then
    raise exception 'this attempt is finished (status %)', v_attempt.status
      using errcode = '42501';
  end if;

  select * into v_identity from public.attempt_identity i where i.attempt_id = p_attempt_id;

  -- CONSENT FIRST. The invariant the whole module rests on.
  if v_identity.attempt_id is null or v_identity.consent is null then
    raise exception 'consent has not been recorded for this attempt' using errcode = '42501';
  end if;
  if v_identity.consent = 'declined' then
    raise exception 'you declined the camera check for this exam, so nothing is captured'
      using errcode = '42501';
  end if;

  v_settings := app.attempt_proctoring(p_attempt_id);
  v_wanted := case p_kind
    when 'id_card' then coalesce(
      (v_settings ->> 'require_id_card')::boolean, (v_settings ->> 'requireIdCard')::boolean, true)
    else coalesce(
      (v_settings ->> 'require_face')::boolean, (v_settings ->> 'requireFace')::boolean, true)
  end;

  if not v_wanted then
    raise exception 'this exam does not ask for a % photograph', replace(p_kind, '_', ' ')
      using errcode = '42501';
  end if;

  v_previous := case p_kind
    when 'id_card' then v_identity.id_card_asset_id
    else v_identity.face_asset_id
  end;

  insert into public.media_assets (
    org_id, storage_key, mime, bytes, sha256, alt_text, created_by,
    kind, bucket, attempt_id
  )
  values (
    v_attempt.org_id, p_storage_key, p_mime, p_bytes, p_sha256,
    left(btrim(p_alt_text), 500), v_attempt.user_id,
    p_kind, 'proctor-captures', p_attempt_id
  )
  returning id into v_asset_id;

  if p_kind = 'id_card' then
    update public.attempt_identity
       set id_card_asset_id = v_asset_id,
           captured_at      = now()
     where attempt_id = p_attempt_id;
  else
    update public.attempt_identity
       set face_asset_id = v_asset_id,
           captured_at   = now()
     where attempt_id = p_attempt_id;
  end if;

  -- Replacing: the previous image is destroyed, not kept "just in case".
  if v_previous is not null then
    delete from public.media_assets m where m.id = v_previous and m.kind <> 'question';
  end if;

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    'identity_captured',
    jsonb_build_object('kind', p_kind, 'replaced', v_previous is not null, 'bytes', p_bytes)
  );

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    coalesce(v_actor, v_attempt.user_id), v_attempt.org_id, 'proctoring.identity_capture',
    'media_asset', v_asset_id,
    jsonb_build_object(
      'attemptId', p_attempt_id,
      'kind', p_kind,
      'mime', p_mime,
      'bytes', p_bytes,
      'sha256', p_sha256,
      'replacedAssetId', v_previous
    )
  );

  return jsonb_build_object(
    'captureId', v_asset_id,
    'kind', p_kind,
    'replaced', v_previous is not null,
    'gateSatisfied', app.identity_gate_satisfied(p_attempt_id),
    'serverNow', now()
  );
end;
$fn$;

/**
 * Stores one periodic still.
 *
 * ## The interval is applied HERE, against the last stored row
 *
 * Pass 5's shape: the ENGINE owns the policy number (`snapshotMinGapSec`,
 * derived from the exam's interval) and Postgres applies it atomically. A
 * check in Node cannot stop two tabs uploading simultaneously; a check against
 * `max(created_at)` in the inserting transaction can. Same for the CAP — a
 * `count(*)` taken here is the only one a tampered client cannot talk its way
 * past, and it is what makes "we hold at most N images of you" true rather than
 * aspirational.
 *
 * ## Why a candidate's own session may call this
 *
 * Because the candidate's browser is the only thing with a camera. What their
 * session cannot do is decide WHETHER the still counts, WHEN the next one is
 * allowed, or what the timeline says — all three are computed in this function,
 * and the `integrity_events` row is written by it rather than reported by them.
 */
create or replace function public.record_proctor_snapshot(
  p_attempt_id  uuid,
  p_storage_key text,
  p_mime        text,
  p_bytes       bigint,
  p_sha256      text,
  p_alt_text    text,
  p_min_gap_sec integer,
  p_cap         integer,
  p_client_ts   timestamptz default null,
  p_flags       jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor     uuid := (select auth.uid());
  v_system    boolean := app.is_system_caller();
  v_attempt   public.attempts%rowtype;
  v_identity  public.attempt_identity%rowtype;
  v_settings  jsonb;
  v_enabled   boolean;
  v_count     integer;
  v_last      timestamptz;
  v_asset_id  uuid;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (v_system or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception 'snapshots are only taken while the exam is in progress (status %)',
      v_attempt.status using errcode = '42501';
  end if;

  -- A paused candidate has stepped away with permission. Photographing them
  -- while an invigilator deals with a fire alarm is not proctoring.
  if v_attempt.paused_at is not null then
    raise exception 'this exam is paused; no snapshot is taken' using errcode = '42501';
  end if;

  v_settings := app.attempt_proctoring(p_attempt_id);
  v_enabled := coalesce(
    (v_settings ->> 'live_snapshots')::boolean, (v_settings ->> 'liveSnapshots')::boolean, false
  );

  -- Fail closed, exactly as resolveProctoring() does: snapshots cannot outlive
  -- the consent step even if a stored version says otherwise.
  if not (v_enabled and app.attempt_identity_required(p_attempt_id)) then
    raise exception 'this exam does not take snapshots' using errcode = '42501';
  end if;

  select * into v_identity from public.attempt_identity i where i.attempt_id = p_attempt_id;
  if v_identity.attempt_id is null or v_identity.consent is distinct from 'consented' then
    raise exception 'consent for camera capture has not been recorded for this attempt'
      using errcode = '42501';
  end if;

  select count(*)::integer, max(m.created_at)
    into v_count, v_last
  from public.media_assets m
  where m.attempt_id = p_attempt_id and m.kind = 'proctor_snapshot';

  if p_cap is not null and v_count >= greatest(p_cap, 0) then
    raise exception 'this attempt already holds the maximum of % snapshots', p_cap
      using errcode = '42501';
  end if;

  if v_last is not null
     and v_last > now() - make_interval(secs => greatest(coalesce(p_min_gap_sec, 0), 0)) then
    -- 55000 object_not_in_prerequisite_state: the attempt is fine, the CLOCK is
    -- not. The service maps it to 429 so a runner backs off rather than retrying.
    raise exception 'the next snapshot is not due yet' using errcode = '55000';
  end if;

  insert into public.media_assets (
    org_id, storage_key, mime, bytes, sha256, alt_text, created_by,
    kind, bucket, attempt_id, client_ts
  )
  values (
    v_attempt.org_id, p_storage_key, p_mime, p_bytes, p_sha256,
    left(btrim(p_alt_text), 500), v_attempt.user_id,
    'proctor_snapshot', 'proctor-captures', p_attempt_id, p_client_ts
  )
  returning id into v_asset_id;

  /**
   * §15.1's link: the still joins the integrity timeline rather than living in a
   * table of its own. An invigilator reading a sitting sees the snapshot beside
   * the tab-switch it coincided with, which is the only form in which either
   * fact is much use.
   */
  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, session_id, detail_jsonb, client_ts
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    'proctor_snapshot', null,
    jsonb_build_object('captureId', v_asset_id, 'bytes', p_bytes, 'sequence', v_count + 1)
      || coalesce(p_flags, '{}'::jsonb),
    p_client_ts
  );

  return jsonb_build_object(
    'captureId', v_asset_id,
    'sequence', v_count + 1,
    'remaining', greatest(coalesce(p_cap, 0) - (v_count + 1), 0),
    'serverNow', now()
  );
end;
$fn$;

/**
 * The identity record and the snapshot timeline for one attempt.
 *
 * One function for the candidate's own view and the invigilator's panel, because
 * two would be two places for the reach rule to drift. `app.can_view_captures()`
 * is the authority; what differs between the callers is only what the SCREEN
 * does with it.
 *
 * Returns jsonb rather than a table: Pass 5's "cast every text column in a
 * RETURNS TABLE" is a trap worth avoiding entirely where the shape is a
 * document.
 */
create or replace function public.get_attempt_captures(
  p_attempt_id             uuid,
  p_limit                  integer default 200,
  p_default_retention_days integer default 30
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_attempt   public.attempts%rowtype;
  v_identity  public.attempt_identity%rowtype;
  v_settings  jsonb;
  v_snapshots jsonb;
  v_retention integer;
  v_count     integer;
  v_last      timestamptz;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (app.is_system_caller() or app.can_view_captures(p_attempt_id)) then
    raise exception 'you may not view this attempt''s captures' using errcode = '42501';
  end if;

  v_settings := app.attempt_proctoring(p_attempt_id);
  /**
   * The retention number comes from the CALLER's engine, not from a literal here.
   *
   * SQL needs it to compute each capture's `expires_at`, so it cannot avoid
   * holding the number — but it can avoid inventing the DEFAULT. Same shape as
   * `start_attempt(p_allowance_sec)`: the engine owns the policy, the database
   * does the arithmetic.
   */
  v_retention := coalesce(
    (v_settings ->> 'retention_days')::integer,
    (v_settings ->> 'retentionDays')::integer,
    greatest(coalesce(p_default_retention_days, 30), 0)
  );

  select * into v_identity from public.attempt_identity i where i.attempt_id = p_attempt_id;

  /**
   * The count AND the latest instant, in one pass.
   *
   * `lastSnapshotAt` is returned separately from the `snapshots` array because
   * the runner asks for this document with `p_limit: 1` — it needs the policy and
   * the gate, not a gallery — and the array is ordered oldest-first so that an
   * invigilator reads a sitting forwards. Deriving "the last one" from a
   * one-element ascending page would yield the FIRST still, and a runner that
   * believed that would think a snapshot was overdue on every tick for the rest
   * of the paper.
   */
  select count(*)::integer, max(m.created_at)
    into v_count, v_last
  from public.media_assets m
  where m.attempt_id = p_attempt_id and m.kind = 'proctor_snapshot';

  select coalesce(jsonb_agg(row_to_json(s)::jsonb order by s.created_at), '[]'::jsonb)
    into v_snapshots
  from (
    select
      m.id,
      m.kind,
      m.mime,
      m.bytes,
      m.created_at,
      m.client_ts,
      m.created_at + make_interval(days => v_retention) as expires_at,
      /**
       * The flags standing beside this still.
       *
       * Integrity events recorded within a minute of it, excluding the snapshot
       * rows themselves. §15.1 asks for the snapshots to be surfaced "with any
       * flags", and what makes a still worth a second look is almost always
       * something else that happened at the same moment.
       */
      coalesce((
        select array_agg(distinct e.type order by e.type)
        from public.integrity_events e
        where e.attempt_id = p_attempt_id
          and e.type <> 'proctor_snapshot'
          and e.counted
          and e.server_ts between m.created_at - interval '60 seconds'
                             and m.created_at + interval '60 seconds'
      ), '{}'::text[]) as flags
    from public.media_assets m
    where m.attempt_id = p_attempt_id and m.kind = 'proctor_snapshot'
    order by m.created_at
    limit greatest(least(coalesce(p_limit, 200), 500), 1)
  ) s;

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    /**
     * The exam version's frozen proctoring block, RAW.
     *
     * Not a resolved view of it: `resolveProctoring()` in lib/engine is the one
     * definition of what these settings mean, and a second, SQL-flavoured
     * interpretation returned alongside it would be a thing to keep in step.
     * The service hands this straight to the engine.
     */
    'settings', v_settings,
    'identity', case
      when v_identity.attempt_id is null then null
      else jsonb_build_object(
        'attemptId', v_identity.attempt_id,
        'consent', v_identity.consent,
        'consentAt', v_identity.consent_at,
        'alternativeRoute', v_identity.alternative_route,
        'idCardAssetId', v_identity.id_card_asset_id,
        'faceAssetId', v_identity.face_asset_id,
        'capturedAt', v_identity.captured_at,
        'verdict', v_identity.verdict,
        'verifiedBy', v_identity.verified_by,
        'verifiedAt', v_identity.verified_at,
        'verifyNote', v_identity.verify_note,
        'bypassedAt', v_identity.bypassed_at,
        'bypassReason', v_identity.bypass_reason,
        'purgedAt', v_identity.purged_at,
        'expiresAt', case
          when v_identity.captured_at is null then null
          else v_identity.captured_at + make_interval(days => v_retention)
        end
      )
    end,
    'snapshots', v_snapshots,
    'snapshotCount', v_count,
    'lastSnapshotAt', v_last,
    'gateSatisfied', app.identity_gate_satisfied(p_attempt_id),
    'serverNow', now()
  );
end;
$fn$;

/**
 * The delivery policy for one sitting, for the invigilator's board.
 *
 * ## A Pass 5 carry-over this pass found
 *
 * `loadLiveBoard()` read `exam_versions.settings_jsonb` directly to render
 * "Integrity tier T1 · 3 warnings allowed". But `exam_versions_select` is
 * `app.can_read_exam()`, which admits the exam's owner, org admins and
 * reviewers — and NOT invigilators. So that read returned nothing for the very
 * role the board is for, the service fell back to `resolveIntegrity(undefined,
 * undefined)`, and every invigilator has been shown "T0 · 3 warnings" whatever
 * the exam actually said. The same went for the exam TITLE, which came back
 * blank.
 *
 * It went unnoticed because the defaults happen to look plausible and because
 * the Pass 5 fixtures run at T0. Pass 9 surfaced it immediately: an identity
 * check that is on reads as off, which is not a plausible-looking default.
 *
 * ## Why a function rather than a wider policy
 *
 * Widening `app.can_read_exam()` to include invigilators would hand them the
 * draft exams, the section structure and the pool filters as well — the whole
 * paper's construction, to somebody whose job is to watch a room. This returns
 * the four things a board needs and nothing else, authorised by the predicate
 * that already decides who may watch a sitting.
 */
create or replace function public.schedule_delivery_policy(p_schedule_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_schedule public.schedules%rowtype;
  v_settings jsonb;
  v_title    text;
begin
  select * into v_schedule from public.schedules s where s.id = p_schedule_id;
  if v_schedule.id is null then
    raise exception 'exam session not found' using errcode = 'P0002';
  end if;

  if not (
    app.is_system_caller()
    or (
      v_schedule.org_id = app.current_org_id()
      and (app.is_delivery_staff() or app.can_read_exam_version(v_schedule.exam_version_id))
    )
  ) then
    raise exception 'you may not watch this exam session' using errcode = '42501';
  end if;

  select ev.settings_jsonb, e.title
    into v_settings, v_title
  from public.exam_versions ev
  join public.exams e on e.id = ev.exam_id
  where ev.id = v_schedule.exam_version_id;

  return jsonb_build_object(
    'examTitle', coalesce(v_title, ''),
    'integrityTier', coalesce(v_settings ->> 'integrityTier', 'T0'),
    'integrity', v_settings -> 'integrity',
    'proctoring', v_settings -> 'proctoring'
  );
end;
$fn$;

/**
 * The storage key behind one capture, for signing.
 *
 * The only way bytes are ever served. Returns the bucket as well as the key,
 * because the two must not be re-derived apart (see §2), and refuses a capture
 * whose row says it was purged — belt and braces, since the row would normally
 * be gone with it.
 */
create or replace function public.capture_storage_key(p_capture_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_asset public.media_assets%rowtype;
begin
  select * into v_asset from public.media_assets m
  where m.id = p_capture_id and m.kind <> 'question';

  if v_asset.id is null then
    raise exception 'capture not found' using errcode = 'P0002';
  end if;

  if not (app.is_system_caller() or app.can_view_captures(v_asset.attempt_id)) then
    raise exception 'you may not view this capture' using errcode = '42501';
  end if;

  return jsonb_build_object(
    'storageKey', v_asset.storage_key,
    'bucket', v_asset.bucket,
    'mime', v_asset.mime,
    'kind', v_asset.kind,
    'attemptId', v_asset.attempt_id,
    'altText', v_asset.alt_text
  );
end;
$fn$;

/**
 * An invigilator's verdict on the identity photographs (§15.1: "shown on the
 * invigilator dashboard for manual verification").
 *
 * `app.can_invigilate_attempt()` is the authority, and it deliberately excludes
 * `reviewer` — Pass 5's rule that watching a sitting and acting on one are
 * different authorities. A reviewer can see the photographs and cannot decide
 * about them, which is what auditing means.
 *
 * Three rows in one transaction, as every Pass 5 action does:
 * `invigilator_actions`, `audit_log` and an `integrity_events` entry, so the
 * timeline an appeal reads is complete.
 */
create or replace function public.verify_attempt_identity(
  p_attempt_id uuid,
  p_verdict    text,
  p_note       text default ''
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_attempt  public.attempts%rowtype;
  v_identity public.attempt_identity%rowtype;
begin
  if p_verdict not in ('verified', 'rejected') then
    raise exception 'a verdict is "verified" or "rejected", not "%"', p_verdict
      using errcode = '22023';
  end if;

  if p_verdict = 'rejected' and coalesce(btrim(p_note), '') = '' then
    raise exception 'a rejection must say why' using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not app.can_invigilate_attempt(p_attempt_id) then
    raise exception 'you may not act on this attempt' using errcode = '42501';
  end if;

  select * into v_identity from public.attempt_identity i where i.attempt_id = p_attempt_id;
  if v_identity.attempt_id is null then
    raise exception 'this candidate has not reached the identity check yet'
      using errcode = 'P0002';
  end if;

  if v_identity.purged_at is not null then
    raise exception 'these captures have been destroyed and cannot be judged now'
      using errcode = '42501';
  end if;

  if v_identity.id_card_asset_id is null and v_identity.face_asset_id is null then
    raise exception 'there is nothing to verify: no photograph has been captured'
      using errcode = '42501';
  end if;

  update public.attempt_identity
     set verdict     = p_verdict,
         verified_by = v_actor,
         verified_at = now(),
         verify_note = nullif(btrim(coalesce(p_note, '')), '')
   where attempt_id = p_attempt_id;

  insert into public.invigilator_actions (
    attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
    case when p_verdict = 'verified' then 'identity_verify' else 'identity_reject' end,
    left(coalesce(p_note, ''), 1000),
    jsonb_build_object('verdict', p_verdict, 'previousVerdict', v_identity.verdict)
  );

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    case when p_verdict = 'verified' then 'identity_verified' else 'identity_rejected' end,
    jsonb_build_object('verdict', p_verdict, 'actorId', v_actor)
  );

  insert into public.audit_log (
    actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb
  )
  values (
    v_actor, v_attempt.org_id, 'proctoring.identity_verify', 'attempt', p_attempt_id,
    jsonb_build_object('verdict', v_identity.verdict),
    jsonb_build_object('verdict', p_verdict, 'note', p_note)
  );

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'verdict', p_verdict,
    'verifiedAt', now(),
    'gateSatisfied', app.identity_gate_satisfied(p_attempt_id),
    'serverNow', now()
  );
end;
$fn$;

/**
 * Waives the identity check for one candidate — §15.1's "or is bypassed by
 * policy", at the level where policy actually meets a person.
 *
 * The per-exam switch is the blunt instrument; this is the one an invigilator
 * reaches for at 09:05 when a webcam will not open, a candidate has no phone,
 * or somebody declined and is sitting in the lab as the alternative told them
 * to. It requires a reason, and it is recorded in all three places — a waiver
 * nobody can account for afterwards would be worse than no waiver at all.
 */
create or replace function public.bypass_identity_check(
  p_attempt_id uuid,
  p_reason     text
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor   uuid := (select auth.uid());
  v_attempt public.attempts%rowtype;
begin
  if coalesce(btrim(p_reason), '') = '' then
    raise exception 'waiving the identity check requires a reason' using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not app.can_invigilate_attempt(p_attempt_id) then
    raise exception 'you may not act on this attempt' using errcode = '42501';
  end if;

  insert into public.attempt_identity (
    attempt_id, user_id, schedule_id, org_id, bypassed_at, bypassed_by, bypass_reason
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    now(), v_actor, left(btrim(p_reason), 1000)
  )
  on conflict (attempt_id) do update
     set bypassed_at   = now(),
         bypassed_by   = v_actor,
         bypass_reason = left(btrim(p_reason), 1000);

  insert into public.invigilator_actions (
    attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason
  )
  values (
    p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
    'identity_bypass', left(btrim(p_reason), 1000)
  );

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, detail_jsonb
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    'identity_bypassed', jsonb_build_object('actorId', v_actor, 'reason', left(btrim(p_reason), 1000))
  );

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_attempt.org_id, 'proctoring.identity_bypass', 'attempt', p_attempt_id,
    jsonb_build_object('reason', left(btrim(p_reason), 1000))
  );

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'bypassedAt', now(),
    'gateSatisfied', true,
    'serverNow', now()
  );
end;
$fn$;

/**
 * Destroys every capture for one attempt — the erasure path.
 *
 * Deleting the rows is what this does; the tombstone trigger (§6) queues the
 * objects and the worker destroys the bytes. Returning the count rather than the
 * keys is deliberate: a caller has no use for a storage key, and handing one out
 * would make this function a way to learn them.
 *
 * Callable by an org admin (a deliberate erasure, e.g. a candidate exercising
 * their right under the DPDP Act) and by the system (the retention sweeper).
 * `p_actor` lets the sweeper attribute the audit row to nobody rather than to a
 * borrowed identity.
 */
create or replace function public.purge_attempt_captures(
  p_attempt_id uuid,
  p_reason     text default 'retention'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_system   boolean := app.is_system_caller();
  v_attempt  public.attempts%rowtype;
  v_identity public.attempt_identity%rowtype;
  v_purged   integer := 0;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (v_system or app.is_org_admin(v_attempt.org_id)) then
    raise exception 'only an administrator or the system may destroy captures'
      using errcode = '42501';
  end if;

  select * into v_identity from public.attempt_identity i where i.attempt_id = p_attempt_id;

  -- Detach BEFORE deleting: `on delete set null` would do it anyway, but doing
  -- it explicitly means the identity row is already consistent when the trigger
  -- fires, and a reader mid-transaction never sees a dangling id.
  if v_identity.attempt_id is not null then
    update public.attempt_identity
       set id_card_asset_id = null,
           face_asset_id    = null,
           purged_at        = coalesce(v_identity.purged_at, now()),
           purge_reason     = left(coalesce(p_reason, 'retention'), 1000)
     where attempt_id = p_attempt_id;
  end if;

  delete from public.media_assets m
   where m.attempt_id = p_attempt_id and m.kind <> 'question';
  get diagnostics v_purged = row_count;

  if v_purged > 0 or v_identity.attempt_id is not null then
    insert into public.integrity_events (
      attempt_id, user_id, schedule_id, org_id, type, detail_jsonb
    )
    values (
      p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
      'captures_purged',
      jsonb_build_object('destroyed', v_purged, 'reason', left(coalesce(p_reason, ''), 200))
    );

    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    values (
      v_actor, v_attempt.org_id, 'proctoring.captures_purge', 'attempt', p_attempt_id,
      jsonb_build_object('destroyed', v_purged, 'reason', p_reason, 'system', v_system)
    );
  end if;

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'destroyed', v_purged,
    'serverNow', now()
  );
end;
$fn$;

/**
 * Destroys every capture whose own retention window has passed.
 *
 * ## Why per CAPTURE and not per attempt
 *
 * The first draft selected attempts whose captures were all expired and purged
 * the lot. That looks tidier and over-retains: a reopened sitting (Pass 5) takes
 * fresh stills days after the original ones, which would hold the first
 * photograph back until the last one aged out. Retention is a promise about an
 * IMAGE — `captureExpiresAtMs()` measures from when it was taken, for exactly
 * this reason — so the sweeper honours it image by image.
 *
 * ## Where the number comes from
 *
 * The exam version's frozen `retention_days`, falling back to
 * `p_default_retention_days`, which lib/engine supplies. The Pass 3 shape: the
 * engine owns the policy number, the database applies it. An SQL default nobody
 * chose is how "short retention" quietly becomes "forever".
 *
 * Deleting the rows is the whole of the database's part; the tombstone trigger
 * (§6) queues the objects and the worker destroys the bytes.
 */
create or replace function public.purge_expired_captures(
  p_limit                  integer default 200,
  p_default_retention_days integer default 30
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_destroyed integer := 0;
  v_attempts  uuid[] := '{}'::uuid[];
  v_attempt   uuid;
begin
  if not app.is_system_caller() then
    raise exception 'the retention sweeper is the worker''s' using errcode = '42501';
  end if;

  with expired as (
    select m.id, m.attempt_id
    from public.media_assets m
    join public.attempts a       on a.id = m.attempt_id
    join public.exam_versions ev on ev.id = a.exam_version_id
    where m.kind <> 'question'
      and m.created_at < now() - make_interval(days => coalesce(
        (ev.settings_jsonb -> 'proctoring' ->> 'retention_days')::integer,
        (ev.settings_jsonb -> 'proctoring' ->> 'retentionDays')::integer,
        greatest(coalesce(p_default_retention_days, 30), 0)
      ))
    order by m.created_at
    limit greatest(least(coalesce(p_limit, 200), 1000), 1)
  ),
  /**
   * Detach the identity row FIRST.
   *
   * `on delete set null` would do it anyway, but doing it here means the
   * identity row is already consistent when the tombstone trigger fires, and no
   * concurrent reader sees a dangling asset id. `purged_at` is stamped only when
   * the identity photographs themselves are among the expired — a swept
   * snapshot is not an erased identity check.
   */
  detached as (
    update public.attempt_identity i
       set id_card_asset_id = case when i.id_card_asset_id in (select x.id from expired x) then null
                                   else i.id_card_asset_id end,
           face_asset_id    = case when i.face_asset_id in (select x.id from expired x) then null
                                   else i.face_asset_id end,
           purged_at        = case
             when i.id_card_asset_id in (select x.id from expired x)
               or i.face_asset_id in (select x.id from expired x)
             then coalesce(i.purged_at, now())
             else i.purged_at
           end,
           purge_reason     = case
             when i.id_card_asset_id in (select x.id from expired x)
               or i.face_asset_id in (select x.id from expired x)
             then coalesce(i.purge_reason, 'retention')
             else i.purge_reason
           end
     where i.attempt_id in (select distinct x.attempt_id from expired x)
    returning i.attempt_id
  ),
  removed as (
    delete from public.media_assets m
     where m.id in (select x.id from expired x)
    returning m.attempt_id
  )
  select count(*)::integer, coalesce(array_agg(distinct r.attempt_id), '{}'::uuid[])
    into v_destroyed, v_attempts
  from removed r;

  -- One audited row per affected attempt. §15.1 asks for the retention path to
  -- be audited, and "we destroyed 200 things" is not an audit trail.
  foreach v_attempt in array v_attempts loop
    insert into public.integrity_events (
      attempt_id, user_id, schedule_id, org_id, type, detail_jsonb
    )
    select
      a.id, a.user_id, a.schedule_id, a.org_id, 'captures_purged',
      jsonb_build_object('reason', 'retention')
    from public.attempts a where a.id = v_attempt;

    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    select
      null, a.org_id, 'proctoring.captures_purge', 'attempt', a.id,
      jsonb_build_object('reason', 'retention', 'system', true)
    from public.attempts a where a.id = v_attempt;
  end loop;

  return jsonb_build_object(
    'destroyed', v_destroyed,
    'attempts', coalesce(array_length(v_attempts, 1), 0),
    'serverNow', now()
  );
end;
$fn$;

/** The worker's slice of the tombstone queue. */
create or replace function public.claim_storage_purge(p_limit integer default 100)
returns table (
  id          bigint,
  bucket      text,
  storage_key text,
  kind        text
)
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'the storage purge queue is the worker''s' using errcode = '42501';
  end if;

  return query
  with claimed as (
    update public.storage_purge_queue q
       set claimed_at = now(),
           attempts   = q.attempts + 1
     where q.id in (
       select c.id from public.storage_purge_queue c
        where c.purged_at is null
          and (c.claimed_at is null or c.claimed_at < now() - interval '5 minutes')
        order by c.queued_at
        limit greatest(least(coalesce(p_limit, 100), 500), 1)
        for update skip locked
     )
    returning q.id, q.bucket, q.storage_key, q.kind
  )
  -- The column list is cast because `bucket`, `storage_key` and `kind` are text
  -- and a RETURNS TABLE is matched by type (the Pass 5 lesson).
  select c.id, c.bucket::text, c.storage_key::text, c.kind::text from claimed c;
end;
$fn$;

/** Marks tombstones whose objects are actually gone. */
create or replace function public.complete_storage_purge(
  p_ids   bigint[],
  p_error text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_done integer := 0;
begin
  if not app.is_system_caller() then
    raise exception 'the storage purge queue is the worker''s' using errcode = '42501';
  end if;

  if p_ids is null or array_length(p_ids, 1) is null then
    return jsonb_build_object('completed', 0);
  end if;

  if p_error is null then
    delete from public.storage_purge_queue q where q.id = any (p_ids);
    get diagnostics v_done = row_count;
  else
    -- A failed destruction stays in the queue with its reason, so a bucket that
    -- is briefly unreachable does not quietly become a bucket of kept faces.
    update public.storage_purge_queue q
       set claimed_at = null,
           last_error = left(p_error, 500)
     where q.id = any (p_ids);
    get diagnostics v_done = row_count;
  end if;

  return jsonb_build_object('completed', v_done, 'failed', p_error is not null);
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 11. start_attempt — the gate (§15.1: "the timer starts only after this step
--     completes or is bypassed by policy")
--
--     The 0005 body verbatim, plus one check. It is placed AFTER the window
--     checks and BEFORE the allowance, so a candidate who is too late to start
--     is told that rather than being sent to a consent screen they can no longer
--     use — Pass 5's rule that refusal order is part of the message.
-- -----------------------------------------------------------------------------
create or replace function public.start_attempt(
  p_attempt_id    uuid,
  p_allowance_sec integer
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor     uuid := (select auth.uid());
  v_attempt   public.attempts%rowtype;
  v_closes_at timestamptz;
  v_opens_at  timestamptz;
  v_late      integer;
  v_deadline  timestamptz;
  v_now       timestamptz := now();
begin
  if v_actor is null then
    raise exception 'start_attempt requires an authenticated session' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;

  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_attempt.user_id <> v_actor then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  -- Idempotent: a reload, a retry or a double-tap returns the live state.
  if v_attempt.status = 'IN_PROGRESS' then
    return jsonb_build_object(
      'attemptId', v_attempt.id,
      'status', v_attempt.status,
      'startedAt', v_attempt.started_at,
      'deadlineAt', v_attempt.deadline_at,
      'serverNow', v_now,
      'resumed', true
    );
  end if;

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception 'this attempt was already submitted' using errcode = '42501';
  end if;

  if v_attempt.status = 'VOIDED' then
    raise exception 'this attempt has been voided' using errcode = '42501';
  end if;

  select s.opens_at, s.closes_at, s.late_start_limit_sec
    into v_opens_at, v_closes_at, v_late
  from public.schedules s
  where s.id = v_attempt.schedule_id;

  if v_now < v_opens_at then
    raise exception 'this exam has not opened yet' using errcode = '42501';
  end if;

  if v_now >= v_closes_at then
    raise exception 'this exam has closed' using errcode = '42501';
  end if;

  if v_late > 0 and v_now > v_opens_at + make_interval(secs => v_late) then
    raise exception 'the late-start window for this exam has passed' using errcode = '42501';
  end if;

  /**
   * Pass 9. The identity gate.
   *
   * `app.identity_gate_satisfied()` restates lib/engine's `identityGate()`. The
   * message is deliberately the generic one: the runner has the detailed state
   * from `get_attempt_captures()` and shows the right screen, and this path is
   * reached only by a client that skipped it — which does not need a tailored
   * explanation so much as a closed door.
   */
  if not app.identity_gate_satisfied(p_attempt_id) then
    raise exception
      'this exam requires an identity check before the timer starts'
      using errcode = '42501';
  end if;

  if p_allowance_sec is null or p_allowance_sec <= 0 or p_allowance_sec > 86400 then
    raise exception 'allowance must be between 1 and 86400 seconds, got %', p_allowance_sec
      using errcode = '22023';
  end if;

  -- Both instants from ONE clock reading, then clamped to the window. The clamp
  -- is the guard; the allowance is lib/engine's policy.
  v_deadline := least(v_now + make_interval(secs => p_allowance_sec), v_closes_at);

  if v_deadline <= v_now then
    raise exception 'the exam window closes before any time could be allowed'
      using errcode = '22023';
  end if;

  update public.attempts
     set status      = 'IN_PROGRESS',
         started_at  = v_now,
         deadline_at = v_deadline
   where id = p_attempt_id
     and status = 'PRECREATED';

  if not found then
    raise exception 'attempt could not be started (it changed concurrently)'
      using errcode = '40001';
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_attempt.org_id, 'attempt.start', 'attempt', p_attempt_id,
    jsonb_build_object('startedAt', v_now, 'deadlineAt', v_deadline)
  );

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'status', 'IN_PROGRESS',
    'startedAt', v_now,
    'deadlineAt', v_deadline,
    'serverNow', v_now,
    'resumed', false
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 12. record_integrity_event — the new server-written types are refused from a
--     session
--
--     The 0008 body verbatim, with eight types added to the refusal list. A
--     client able to post `identity_verified` could forge the record of a check
--     that never happened, and one able to post `proctor_snapshot` could forge
--     the series an invigilator reads for gaps. The list is repeated from
--     lib/contracts on purpose: a boundary that exists in one layer is not one.
-- -----------------------------------------------------------------------------
create or replace function public.record_integrity_event(
  p_attempt_id   uuid,
  p_type         text,
  p_countable    boolean default false,
  p_coalesce_sec integer default 0,
  p_session_id   text default null,
  p_detail       jsonb default '{}'::jsonb,
  p_client_ts    timestamptz default null,
  p_ip           inet default null,
  p_user_agent   text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor     uuid := (select auth.uid());
  v_attempt   public.attempts%rowtype;
  v_system    boolean := app.is_system_caller();
  v_counted   boolean := false;
  v_total     integer;
  v_event_id  bigint;
begin
  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if not (v_system or (v_actor is not null and v_attempt.user_id = v_actor)) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if not v_system and p_type in (
    'session_claimed', 'session_superseded', 'auto_suspended',
    'attempt_paused', 'attempt_resumed', 'attempt_extended', 'attempt_reopened',
    'login_locked', 'login_unlocked',
    -- Pass 9
    'identity_consent', 'identity_declined', 'identity_captured',
    'identity_verified', 'identity_rejected', 'identity_bypassed',
    'proctor_snapshot', 'captures_purged'
  ) then
    raise exception 'integrity event type "%" is written by the server only', p_type
      using errcode = '42501';
  end if;

  if p_countable then
    -- Coalesce against the last counted row, atomically.
    v_counted := not exists (
      select 1 from public.integrity_events e
      where e.attempt_id = p_attempt_id
        and e.counted
        and e.server_ts > now() - make_interval(secs => greatest(coalesce(p_coalesce_sec, 0), 0))
    );
  end if;

  select count(*)::integer into v_total
  from public.integrity_events e
  where e.attempt_id = p_attempt_id and e.counted;

  if v_counted then
    v_total := v_total + 1;
  end if;

  insert into public.integrity_events (
    attempt_id, user_id, schedule_id, org_id, type, counted, warning_number,
    session_id, detail_jsonb, client_ts, ip, user_agent
  )
  values (
    p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
    p_type, v_counted, case when v_counted then v_total else null end,
    p_session_id, coalesce(p_detail, '{}'::jsonb), p_client_ts, p_ip, p_user_agent
  )
  returning id into v_event_id;

  return jsonb_build_object(
    'eventId',       v_event_id,
    'type',          p_type,
    'counted',       v_counted,
    'countedEvents', v_total,
    'status',        v_attempt.status,
    'paused',        v_attempt.paused_at is not null,
    'serverNow',     now(),
    'sessionValid',  (
      v_attempt.active_session_id is null
      or p_session_id is null
      or p_session_id = v_attempt.active_session_id
    )
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 13. Function grants
--
--     BOTH revokes on every function, every time (Pass 5): `from public`
--     removes SQL's implicit grant to the PUBLIC pseudo-role, `from anon`
--     removes Supabase's named default-privilege grant. Either alone leaves
--     `anon` a path in, and the live probe in
--     tests/integration/proctoring.test.ts is what proves it closed.
-- -----------------------------------------------------------------------------
revoke all on function app.can_view_captures(uuid)           from public, anon;
revoke all on function app.attempt_proctoring(uuid)          from public, anon;
revoke all on function app.attempt_identity_required(uuid)   from public, anon;
revoke all on function app.identity_gate_satisfied(uuid)     from public, anon;
revoke all on function app.queue_storage_purge()             from public, anon, authenticated;
revoke all on function app.guard_attempt_identity()          from public, anon, authenticated;
grant execute on function app.can_view_captures(uuid)         to authenticated, service_role;
grant execute on function app.attempt_proctoring(uuid)        to authenticated, service_role;
grant execute on function app.attempt_identity_required(uuid) to authenticated, service_role;
grant execute on function app.identity_gate_satisfied(uuid)   to authenticated, service_role;

-- Worker-only: a session has no business in the retention machinery.
revoke all on function public.purge_expired_captures(integer, integer) from public, anon, authenticated;
revoke all on function public.claim_storage_purge(integer)            from public, anon, authenticated;
revoke all on function public.complete_storage_purge(bigint[], text)  from public, anon, authenticated;
grant execute on function public.purge_expired_captures(integer, integer) to service_role;
grant execute on function public.claim_storage_purge(integer)           to service_role;
grant execute on function public.complete_storage_purge(bigint[], text) to service_role;

-- Session-reachable, each with its own authorisation inside.
revoke all on function public.record_identity_consent(uuid, text, text) from public, anon;
revoke all on function public.attach_identity_capture(uuid, text, text, text, bigint, text, text)
  from public, anon;
revoke all on function public.record_proctor_snapshot(uuid, text, text, bigint, text, text, integer, integer, timestamptz, jsonb)
  from public, anon;
revoke all on function public.get_attempt_captures(uuid, integer, integer) from public, anon;
revoke all on function public.capture_storage_key(uuid)                 from public, anon;
revoke all on function public.schedule_delivery_policy(uuid)            from public, anon;
revoke all on function public.verify_attempt_identity(uuid, text, text) from public, anon;
revoke all on function public.bypass_identity_check(uuid, text)         from public, anon;
revoke all on function public.purge_attempt_captures(uuid, text)        from public, anon;

grant execute on function public.record_identity_consent(uuid, text, text) to authenticated, service_role;
grant execute on function public.attach_identity_capture(uuid, text, text, text, bigint, text, text)
  to authenticated, service_role;
grant execute on function public.record_proctor_snapshot(uuid, text, text, bigint, text, text, integer, integer, timestamptz, jsonb)
  to authenticated, service_role;
grant execute on function public.get_attempt_captures(uuid, integer, integer) to authenticated, service_role;
grant execute on function public.capture_storage_key(uuid)                 to authenticated, service_role;
grant execute on function public.schedule_delivery_policy(uuid)            to authenticated, service_role;
grant execute on function public.verify_attempt_identity(uuid, text, text) to authenticated, service_role;
grant execute on function public.bypass_identity_check(uuid, text)         to authenticated, service_role;
grant execute on function public.purge_attempt_captures(uuid, text)        to authenticated, service_role;

-- Re-emitted above; their 0005/0008 grants survive `create or replace` (only a
-- DROP re-applies Supabase's defaults — the Pass 7 trap), but stating them again
-- costs nothing and keeps the mechanical guard reading in one direction.
revoke all on function public.start_attempt(uuid, integer) from public, anon;
grant execute on function public.start_attempt(uuid, integer) to authenticated, service_role;
revoke all on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text)
  from public, anon;
grant execute on function public.record_integrity_event(uuid, text, boolean, integer, text, jsonb, timestamptz, inet, text)
  to authenticated, service_role;
