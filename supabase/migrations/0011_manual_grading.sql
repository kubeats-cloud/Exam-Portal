-- =============================================================================
-- 0011_manual_grading.sql — Pass 8
--   (manual grading + written / uploaded / photographed answers)
--
-- docs/BUILD-SPEC.md §14 Pass 8 and §15.2. Five things happen here:
--
--   1. **Three new question types become storable**, all manually marked, and
--      `question_versions` gains a `rubric_jsonb` column with NO select grant —
--      the Pass 1 `answer_key_jsonb` mechanism, for the same reason.
--   2. **`attempts.status` gains NEEDS_MANUAL**, and every predicate that asked
--      "is this attempt finalised?" is re-emitted to include it. That audit is
--      the bulk of this file and §6 lists it function by function.
--   3. **Candidate answer artifacts** — files and photographs — in a private
--      bucket with no policy for any session, bound to one attempt item.
--   4. **A grading queue**: `grading_tasks` (deliberately carrying no candidate
--      id), `grader_marks` for double marking, and the RPCs a grader works
--      through.
--   5. **Capture tokens**, so §15.2's QR hand-off can bind a phone to one
--      attempt item for ten minutes and nothing else.
--
-- ## Blind marking is enforced by the SCHEMA, not by the screen
--
-- `grading_tasks` has no `user_id`. A grader cannot join their way to one
-- either: `attempts` is readable only by its owner or by `app.can_watch_attempt()`,
-- whose `app.is_delivery_staff()` deliberately excludes `grader` (Pass 5 drew
-- that line between watching a sitting and acting on one; it does the work again
-- here). So a grader holding an `attempt_item_id` can reach the answer and the
-- rubric and nothing that identifies whose it is. Switching blind marking off
-- per exam does not widen that reach — it only asks `get_grading_item()` to
-- include the name.
--
-- ## Why artifacts are reached only through a function
--
-- `answer_artifacts` has a select policy for the CANDIDATE (their own work) and
-- none at all for staff. A marker sees artifacts through `get_grading_item()`
-- and fetches bytes through a route that re-authorises per request. There is no
-- policy on the bucket, so there is no path to the bytes that does not pass
-- through code that has checked who is asking and what for — the Pass 7
-- "protect bytes with a bucket that has no policy" pattern, applied to the more
-- sensitive case.
--
-- PASS 3–7 SECURITY PATTERNS CARRIED FORWARD:
--   * no `current_user` anywhere — system guards use `app.is_system_caller()`;
--   * every new function in `public` has BOTH the SQL-standard PUBLIC grant and
--     Supabase's named anon/authenticated grants revoked, then is granted only to
--     the roles that need it (§10);
--   * NO new anonymous-callable surface. The capture page is unauthenticated by
--     design, and its RPCs are STILL not granted to `anon`: the request carries a
--     bearer token which the SERVER verifies, and the server then acts with the
--     service role. A token is a capability, not a session.
--   * no unqualified DML;
--   * append-only `audit_log` on every mark, every release and every capture.
--
-- Rollback: supabase/migrations/rollback/0011_manual_grading.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. The three new question types, and the rubric column
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering',
                  'essay', 'file_upload', 'photo_upload'));

/**
 * The marking rubric, protected exactly as the answer key is.
 *
 * A rubric enumerates what a good answer contains — "states Ohm's law (2),
 * substitutes correctly (2), gives units (1)" — which is most of the answer. It
 * therefore gets the Pass 1 treatment rather than a place in `payload_jsonb`:
 * no SELECT grant for `authenticated` (§9), so `select('*')` on this table is
 * refused by Postgres before RLS is consulted, and the only read path is
 * `public.get_question_rubric()`, which checks the caller's role.
 *
 * Nullable: most questions have no rubric, and an auto-marked one must not.
 */
alter table public.question_versions
  add column if not exists rubric_jsonb jsonb;

comment on column public.question_versions.rubric_jsonb is
  'Restricted: no SELECT grant for authenticated, like answer_key_jsonb. A rubric is most of '
  'an answer. Read via public.get_question_rubric() only.';

/**
 * A rubric belongs to a manually marked type, and nowhere else.
 *
 * Enforced as a constraint rather than left to the application because the
 * failure is silent in both directions: a rubric on an mcq is guidance nobody
 * will ever be shown, and its absence on an essay is a marker with nothing to
 * mark against.
 */
alter table public.question_versions
  drop constraint if exists question_versions_rubric_shape;
alter table public.question_versions
  add constraint question_versions_rubric_shape
  check (
    rubric_jsonb is null
    or type in ('essay', 'file_upload', 'photo_upload')
  );

-- -----------------------------------------------------------------------------
-- 2. attempts.status — NEEDS_MANUAL
-- -----------------------------------------------------------------------------
alter table public.attempts
  drop constraint if exists attempts_status_check;
alter table public.attempts
  add constraint attempts_status_check
  check (status in ('PRECREATED', 'IN_PROGRESS', 'SUBMITTED', 'AUTO_SUBMITTED',
                    'NEEDS_MANUAL', 'VOIDED'));

/**
 * NEEDS_MANUAL is a FINALISED status, so it carries the finalisation facts.
 *
 * The 0005 constraint required `submitted_at` and `submit_reason` for SUBMITTED
 * and AUTO_SUBMITTED. An attempt only reaches NEEDS_MANUAL from one of those, so
 * it already has both — and saying so here is what keeps
 * `statusForSubmitReason()` able to send it back where it came from.
 */
alter table public.attempts
  drop constraint if exists attempts_finalised_shape;
alter table public.attempts
  add constraint attempts_finalised_shape check (
    (status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL')
      and submitted_at is not null and submit_reason is not null)
    or (status not in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL'))
  );

comment on column public.attempts.status is
  'PRECREATED → IN_PROGRESS → SUBMITTED | AUTO_SUBMITTED → (NEEDS_MANUAL while a human marks) '
  '→ back to the status the submit reason implies. VOIDED is annulment. '
  'lib/engine/attempt/state-machine.ts is the definition; this CHECK only refuses the unknown.';

-- -----------------------------------------------------------------------------
-- 3. Answer artifacts
-- -----------------------------------------------------------------------------
create table public.answer_artifacts (
  id              uuid primary key default gen_random_uuid(),
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  attempt_item_id uuid not null references public.attempt_items (id) on delete cascade,
  -- Denormalised so every policy and every cleanup is one lookup.
  org_id          uuid not null references public.orgs (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  kind            text not null check (kind in ('image', 'document')),
  -- §15.2: each capture is logged, including HOW it was captured.
  capture_method  text not null check (capture_method in ('file', 'camera', 'phone')),
  storage_key     text not null unique,
  mime            text not null check (mime in (
                    'image/png', 'image/jpeg', 'image/webp', 'image/gif',
                    'application/pdf', 'text/plain',
                    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
                    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
                  )),
  bytes           bigint not null check (bytes > 0 and bytes <= 26214400),
  sha256          text not null check (sha256 ~ '^[a-f0-9]{64}$'),
  file_name       text not null check (length(btrim(file_name)) between 1 and 300),
  /**
   * §15.2 asks for a virus scan. `pending` until the worker has looked; a marker
   * is never served the bytes of anything but `clean` or `skipped`.
   *
   * An `infected` artifact is NOT deleted. It is a candidate's submission and
   * therefore evidence: a paper whose answer was quarantined needs an
   * invigilator's judgement, not a silent disappearance.
   */
  scan_status     text not null default 'pending'
                    check (scan_status in ('pending', 'clean', 'infected', 'error', 'skipped')),
  scan_detail     text check (scan_detail is null or length(scan_detail) <= 500),
  scanned_at      timestamptz,
  ord             integer not null default 0 check (ord >= 0),
  -- Soft delete. A candidate replacing a photo is an ordinary act; the record of
  -- what they uploaded first is not ours to erase mid-exam.
  removed_at      timestamptz,
  created_at      timestamptz not null default now()
);
comment on table public.answer_artifacts is
  'Files and photographs a candidate submitted as an answer (BUILD-SPEC §15.2). Bytes live in '
  'the private answer-artifacts bucket, which carries no policy: reachable only through the '
  'attempt path (the candidate) or the grading path (a marker).';

-- -----------------------------------------------------------------------------
-- 4. The grading queue
-- -----------------------------------------------------------------------------

/**
 * One row per item a human must mark.
 *
 * **There is no `user_id` here, and that is the blind-marking guarantee.** The
 * queue can be listed, filtered and worked through without the schema being able
 * to say whose work it is. `attempt_id` is present because the completion check
 * needs it, and is itself a dead end for a grader: `attempts` admits only its
 * owner and `app.can_watch_attempt()`, which excludes the grader role.
 */
create table public.grading_tasks (
  attempt_item_id     uuid primary key references public.attempt_items (id) on delete cascade,
  attempt_id          uuid not null references public.attempts (id) on delete cascade,
  schedule_id         uuid not null references public.schedules (id) on delete cascade,
  exam_version_id     uuid not null references public.exam_versions (id) on delete restrict,
  org_id              uuid not null references public.orgs (id) on delete cascade,
  question_version_id uuid not null references public.question_versions (id) on delete restrict,
  position            integer not null check (position >= 1),
  max_marks           numeric(8, 3) not null check (max_marks > 0),
  status              text not null default 'pending'
                        check (status in ('pending', 'in_review', 'graded', 'disputed')),
  -- 1 under single marking; 2 or more when the exam enables double marking.
  required_marks      integer not null default 1 check (required_marks between 1 and 5),
  marks_recorded      integer not null default 0 check (marks_recorded >= 0),
  -- Advisory only: who has the item OPEN, so two markers do not duplicate work.
  -- Never a lock — a grader who closes their laptop must not strand an item.
  claimed_by          uuid references public.profiles (id) on delete set null,
  claimed_at          timestamptz,
  resolved_score      numeric(8, 3),
  resolved_at         timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint grading_tasks_resolved_shape check (
    (status = 'graded' and resolved_score is not null and resolved_at is not null)
    or (status <> 'graded' and resolved_score is null)
  )
);
comment on table public.grading_tasks is
  'The manual grading queue. Carries NO candidate id: blind marking is a property of this '
  'schema, not of the screen that reads it.';

/**
 * One grader's independent mark.
 *
 * Separate from `grades` because double marking means two opinions of one item,
 * and `grades` holds the one mark that counts. The unique key is
 * (item, grader): a grader may revise their own mark, and two marks from one
 * person are one opinion however often it is recorded.
 */
create table public.grader_marks (
  id                uuid primary key default gen_random_uuid(),
  attempt_item_id   uuid not null references public.attempt_items (id) on delete cascade,
  grader_id         uuid not null references public.profiles (id) on delete restrict,
  org_id            uuid not null references public.orgs (id) on delete cascade,
  score             numeric(8, 3) not null check (score >= 0),
  -- The per-criterion awards behind the score, when the grader used the rubric.
  criteria_jsonb    jsonb,
  feedback          text check (feedback is null or length(feedback) <= 4000),
  -- A third, senior marker settling a disagreement. Overrides the rest.
  is_reconciliation boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (attempt_item_id, grader_id)
);
comment on table public.grader_marks is
  'Individual human marks. `grades` holds the reconciled one; this holds the opinions it was '
  'reconciled from, so a disputed mark can be explained years later.';

-- -----------------------------------------------------------------------------
-- 5. Capture tokens (§15.2 method 3 — QR to phone)
-- -----------------------------------------------------------------------------

/**
 * A bearer capability that lets one phone upload to one attempt item.
 *
 * ## Why a table rather than a signed JWT
 *
 * A stateless signed token cannot be revoked, cannot be use-counted and leaves
 * no trail. This one can be, is, and does. The cost is a lookup per request,
 * which against a QR code a candidate scans once is not a cost.
 *
 * ## Why only the hash is stored
 *
 * The token IS the credential — anyone holding it can upload to this item. So it
 * is stored as a sha256 digest and nowhere else, for the same reason a password
 * is: a leak of this table must not be a leak of the capability. The plaintext
 * exists in the QR code on the candidate's screen and in their phone's address
 * bar, and nowhere on the server after the response is written.
 *
 * ## What it can do
 *
 *   * upload to ONE `attempt_item_id`, while that attempt is IN_PROGRESS;
 *   * nothing else. Not read the paper, not see another item, not see a name.
 *
 * `max_uses` defaults to 1, so a token cannot be replayed. A candidate taking a
 * second photograph gets a second QR code — which costs them one scan and makes
 * "the token can't be reused" a fact rather than a hope.
 */
create table public.capture_tokens (
  id              uuid primary key default gen_random_uuid(),
  -- sha256 of the base64url token. The plaintext is never stored.
  token_hash      text not null unique check (token_hash ~ '^[a-f0-9]{64}$'),
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  attempt_item_id uuid not null references public.attempt_items (id) on delete cascade,
  org_id          uuid not null references public.orgs (id) on delete cascade,
  user_id         uuid not null references public.profiles (id) on delete cascade,
  expires_at      timestamptz not null,
  max_uses        integer not null default 1 check (max_uses between 1 and 5),
  used_count      integer not null default 0 check (used_count >= 0),
  last_used_at    timestamptz,
  revoked_at      timestamptz,
  created_at      timestamptz not null default now(),
  constraint capture_tokens_uses_bounded check (used_count <= max_uses)
);
comment on table public.capture_tokens is
  'Short-lived bearer capability for the QR-to-phone capture path (BUILD-SPEC §15.2). Stored '
  'hashed; bound to one attempt_item; single-use by default; revocable and counted.';

-- -----------------------------------------------------------------------------
-- 6. Indexes
-- -----------------------------------------------------------------------------
create index answer_artifacts_item_idx     on public.answer_artifacts (attempt_item_id, ord)
  where removed_at is null;
create index answer_artifacts_attempt_idx  on public.answer_artifacts (attempt_id);
create index answer_artifacts_user_idx     on public.answer_artifacts (user_id, created_at desc);
-- The scan sweeper looks for exactly this.
create index answer_artifacts_pending_idx  on public.answer_artifacts (created_at)
  where scan_status = 'pending';

-- The grader's working view: a schedule's outstanding items, in paper order.
create index grading_tasks_queue_idx       on public.grading_tasks (schedule_id, status, position);
create index grading_tasks_attempt_idx     on public.grading_tasks (attempt_id);
-- "Is this attempt finished being marked?" — asked on every recorded mark.
create index grading_tasks_outstanding_idx on public.grading_tasks (attempt_id)
  where status <> 'graded';

create index grader_marks_item_idx         on public.grader_marks (attempt_item_id);
create index grader_marks_grader_idx       on public.grader_marks (grader_id, created_at desc);

create index capture_tokens_item_idx       on public.capture_tokens (attempt_item_id);
-- The expiry sweeper.
create index capture_tokens_expiry_idx     on public.capture_tokens (expires_at)
  where revoked_at is null;

-- -----------------------------------------------------------------------------
-- 7. Triggers
-- -----------------------------------------------------------------------------
create trigger grading_tasks_set_updated_at
  before update on public.grading_tasks
  for each row execute function app.set_updated_at();

create trigger grader_marks_set_updated_at
  before update on public.grader_marks
  for each row execute function app.set_updated_at();

/**
 * An answer artifact belongs to a live attempt, or to one being marked.
 *
 * The candidate may only ADD one while their attempt is IN_PROGRESS — that is
 * the Pass 3 finalise guarantee, and a file arriving after submission would be
 * an answer written after the bell. The scan worker must still be able to update
 * `scan_status` afterwards, so this guards the candidate-facing columns rather
 * than the row.
 */
create or replace function app.guard_answer_artifact()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_status text;
begin
  select a.status into v_status from public.attempts a where a.id = new.attempt_id;

  if v_status is null then
    raise exception 'attempt % does not exist', new.attempt_id using errcode = 'P0002';
  end if;

  if tg_op = 'INSERT' then
    if v_status <> 'IN_PROGRESS' then
      raise exception
        'answers can only be uploaded while the exam is in progress (status %)', v_status
        using errcode = '42501';
    end if;
    return new;
  end if;

  -- UPDATE: identity and content are immutable for everyone, including the
  -- worker. Re-pointing an artifact at other bytes would change a submitted
  -- answer, which is the one thing a finalised attempt forbids.
  if new.id <> old.id
     or new.attempt_id <> old.attempt_id
     or new.attempt_item_id <> old.attempt_item_id
     or new.storage_key <> old.storage_key
     or new.sha256 <> old.sha256
     or new.bytes <> old.bytes
     or new.mime <> old.mime
     or new.user_id <> old.user_id
     or new.capture_method <> old.capture_method
     or new.created_at <> old.created_at then
    raise exception 'an uploaded answer cannot be altered' using errcode = '42501';
  end if;

  return new;
end;
$fn$;

create trigger answer_artifacts_guard
  before insert or update on public.answer_artifacts
  for each row execute function app.guard_answer_artifact();

-- -----------------------------------------------------------------------------
-- 8. Authorisation predicates
--
--    Defined BEFORE the policies that call them: Postgres resolves a policy
--    expression at CREATE POLICY time, so a predicate declared afterwards is a
--    migration that fails on a clean database and succeeds on a re-run.
-- -----------------------------------------------------------------------------

/**
 * May this user SEE a schedule's marking queue?
 *
 * The grader role, plus the staff who own the exam. Scoped to the org and to the
 * exam, like every other reach predicate in this system.
 */
create or replace function app.can_grade_schedule(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.schedules s
    where s.id = p_schedule_id
      and s.org_id = app.current_org_id()
      and app.has_role(
        array['super_admin', 'org_admin', 'examiner', 'grader', 'reviewer'],
        'org', s.org_id
      )
  );
$fn$;

/**
 * May this user RECORD a mark?
 *
 * Narrower than the above by one role: a `reviewer` may read a queue — they
 * moderate questions and audit marking — and may not mark. Pass 5 drew the same
 * line for invigilation ("watching a sitting and acting on one are different
 * authorities") and it holds here: auditing marking and doing it are different
 * authorities, and an auditor who can alter the marks is not auditing.
 */
create or replace function app.can_record_mark(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.schedules s
    where s.id = p_schedule_id
      and s.org_id = app.current_org_id()
      and app.has_role(
        array['super_admin', 'org_admin', 'examiner', 'grader'],
        'org', s.org_id
      )
  );
$fn$;

/**
 * May this user settle a DISAGREEMENT between two markers?
 *
 * A senior decision, so not every grader. An exam's own examiner and an org
 * admin: the people a board would actually ask.
 */
create or replace function app.can_reconcile_mark(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.schedules s
    where s.id = p_schedule_id
      and s.org_id = app.current_org_id()
      and app.has_role(array['super_admin', 'org_admin', 'examiner'], 'org', s.org_id)
  );
$fn$;

-- -----------------------------------------------------------------------------
-- 9. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.answer_artifacts enable row level security;
alter table public.grading_tasks    enable row level security;
alter table public.grader_marks     enable row level security;
alter table public.capture_tokens   enable row level security;

/**
 * A candidate reads their own uploads, and that is the only SELECT policy on
 * this table.
 *
 * There is deliberately none for staff. A marker reaches artifacts through
 * `get_grading_item()`, which has checked that they may mark this schedule and
 * which returns no candidate identity; an invigilator or examiner reaches them
 * through the same function. Giving staff a direct table read would create a
 * second path with its own, softer, idea of who may look at a candidate's work.
 */
create policy answer_artifacts_select_own on public.answer_artifacts
  for select to authenticated
  using (user_id = (select auth.uid()) and removed_at is null);

-- Writes go through attach/detach RPCs; `authenticated` gets no grant at all.

/**
 * Who may see the queue: delivery staff, plus the GRADER role.
 *
 * `app.can_grade_schedule()` is the authority, and it is deliberately not
 * `app.is_delivery_staff()`: a grader is not delivery staff (they may not pause
 * or submit a sitting) and delivery staff are not automatically graders in the
 * narrow sense — but an examiner who set the paper must be able to see and clear
 * its marking backlog, so both sets are admitted here and separated where it
 * matters, in who may RECORD a mark.
 */
create policy grading_tasks_select on public.grading_tasks
  for select to authenticated
  using (app.can_grade_schedule(schedule_id));

create policy grading_tasks_claim on public.grading_tasks
  for update to authenticated
  using (app.can_record_mark(schedule_id))
  with check (app.can_record_mark(schedule_id));

/**
 * A grader reads their OWN marks only.
 *
 * Not their colleague's, and that is the point of double marking: two
 * independent opinions are only independent if the second marker cannot read the
 * first one's. `get_grading_item()` reports a peer mark's EXISTENCE (so the
 * screen can say "a second mark is needed") and never its value, unless the
 * caller is reconciling a disagreement — at which point seeing both is the job.
 */
create policy grader_marks_select_own on public.grader_marks
  for select to authenticated
  using (grader_id = (select auth.uid()));

-- `capture_tokens` carries NO policy at all. With RLS on and nothing permitting
-- a row, a session cannot read a token hash even if a grant appeared by mistake.
-- Every path to it is a SECURITY DEFINER function that verifies a presented
-- token against its digest.

-- -----------------------------------------------------------------------------
-- 10. Grants
-- -----------------------------------------------------------------------------
revoke all on public.answer_artifacts from anon, authenticated;
revoke all on public.grading_tasks    from anon, authenticated;
revoke all on public.grader_marks     from anon, authenticated;
revoke all on public.capture_tokens   from anon, authenticated;

-- The candidate's own files, read-only. No insert: uploads go through
-- attach_answer_artifact(), which also rewrites the response in one transaction.
grant select on public.answer_artifacts to authenticated;

-- The queue is listed directly (RLS decides reach) and claimed directly (the
-- claim is advisory and needs no transaction); marks go through an RPC.
grant select, update on public.grading_tasks to authenticated;
grant select on public.grader_marks to authenticated;

grant select, insert, update, delete on public.answer_artifacts to service_role;
grant select, insert, update, delete on public.grading_tasks    to service_role;
grant select, insert, update, delete on public.grader_marks     to service_role;
grant select, insert, update, delete on public.capture_tokens   to service_role;

/**
 * The rubric column, withheld exactly as the answer key is (0002 §5).
 *
 * `authenticated` may INSERT it (authoring) and may never SELECT it, so
 * `select('*')` on `question_versions` is refused by Postgres before RLS is
 * consulted — for an examiner too. The read path is `get_question_rubric()`.
 */
grant insert (
  id, question_id, version, type, stem_rich, payload_jsonb, answer_key_jsonb,
  rubric_jsonb, default_marks, negative_marks, created_by, created_at
) on public.question_versions to authenticated;

-- -----------------------------------------------------------------------------
-- 11. The NEEDS_MANUAL audit — every predicate that asked "is this finalised?"
--
--     Re-emitted here, each with the one line that changed. The bodies are
--     otherwise the 0007/0008 bodies verbatim, including every authorisation
--     check, because this migration is not the place to change who may do what.
-- -----------------------------------------------------------------------------

/** 0007 §6 — a grade or result requires a finalised attempt. Now includes NEEDS_MANUAL. */
create or replace function app.assert_attempt_finalised()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_status text;
begin
  select a.status into v_status
  from public.attempts a
  where a.id = new.attempt_id;

  if v_status is null then
    raise exception 'attempt % does not exist', new.attempt_id using errcode = 'P0002';
  end if;

  -- Pass 8: NEEDS_MANUAL is finalised. The auto marks of a part-manual paper are
  -- written the moment it is submitted, and they are written while it sits in
  -- exactly this status.
  if v_status not in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception
      'cannot record a grade or result for an attempt that is not submitted (status %)', v_status
      using errcode = '42501';
  end if;

  return new;
end;
$fn$;

/** 0007 §18 — responses are frozen once the attempt is. Now includes NEEDS_MANUAL. */
create or replace function app.reject_write_after_finalize()
returns trigger
language plpgsql
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_status     text;
begin
  v_attempt_id := case when tg_op = 'DELETE' then old.attempt_id else new.attempt_id end;

  select a.status into v_status
  from public.attempts a
  where a.id = v_attempt_id;

  if v_status is null then
    -- The attempt is gone: on DELETE this row is being cascaded away with its
    -- parent, which is the one legitimate way these records are removed.
    if tg_op = 'DELETE' then
      return old;
    end if;
    raise exception 'attempt % does not exist', v_attempt_id using errcode = 'P0002';
  end if;

  -- Pass 8: a paper being marked is as frozen as a marked one.
  if v_status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)', v_status
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;

/**
 * 0008 §10 — the candidate's own response write.
 *
 * Re-emitted with the 0008 body VERBATIM — same eight parameters, same SECURITY
 * INVOKER, same refusal order, same idempotency replay — plus two Pass 8
 * additions and nothing else:
 *
 *   * NEEDS_MANUAL joins the finalised branch, with its own sentence. "Already
 *     submitted" is true of it, but "being marked" is what a candidate wants to
 *     read, and the Pass 5 rule is that refusal order and wording are part of
 *     the message.
 *   * An `artifactIds` value is refused outright. A file answer's response is
 *     written by `attach_answer_artifact()` from the `answer_artifacts` table in
 *     the same transaction as the upload; accepting a list from a session would
 *     let a candidate name any artifact id as their own answer, which is exactly
 *     the forgery a server-owned list exists to prevent.
 *
 * The signature is unchanged, so `create or replace` genuinely replaces. Adding
 * or removing a parameter would create a second OVERLOAD instead — which is how
 * this pass briefly shipped an anon-callable `save_response`: the revoke named
 * the eight-argument signature while the create had made a nine-argument one.
 */
create or replace function public.save_response(
  p_attempt_item_id  uuid,
  p_value            jsonb,
  p_seq              integer,
  p_idempotency_key  text,
  p_client_ts        timestamptz default null,
  p_flagged          boolean default null,
  p_visited          boolean default true,
  p_session_id       text default null
)
returns jsonb
language plpgsql
volatile
security invoker
set search_path = ''
as $fn$
declare
  v_attempt_id uuid;
  v_attempt    public.attempts%rowtype;
  v_existing   public.responses%rowtype;
  v_accepted   boolean := false;
begin
  select ai.attempt_id into v_attempt_id
  from public.attempt_items ai
  where ai.id = p_attempt_item_id;

  if v_attempt_id is null then
    raise exception 'question not found in this attempt' using errcode = 'P0002';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_attempt_id;

  /**
   * FINALISED first, in the same order lib/engine uses.
   *
   * The finalise trigger would reject this write anyway, with this message —
   * but only after the session and pause checks below had already had their
   * say. A late write arriving after a timeout would then be told "this exam is
   * open in another window", which is true and useless. Once an attempt is
   * over, nothing else about it is the reason the write failed.
   */
  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)',
      v_attempt.status using errcode = '42501';
  end if;

  -- Pass 8: a paper being marked is as finalised as a marked one.
  if v_attempt.status = 'NEEDS_MANUAL' then
    raise exception
      'this attempt has been submitted and is being marked; no further changes can be saved'
      using errcode = '42501';
  end if;

  if v_attempt.active_session_id is not null
     and (p_session_id is null or p_session_id <> v_attempt.active_session_id) then
    raise exception
      'this exam has been opened in another window or on another device; this session is no longer active'
      using errcode = '42501';
  end if;

  if v_attempt.paused_at is not null then
    raise exception
      'an invigilator has paused this exam; answers cannot be saved until it is resumed'
      using errcode = '42501';
  end if;

  -- Pass 8: a file answer is recorded by uploading, never by naming files.
  if p_value ? 'artifactIds' then
    raise exception
      'a file answer is recorded by uploading the file, not by sending a list of files'
      using errcode = '42501';
  end if;

  -- A replay of an already-accepted write: report success without touching
  -- anything, so an outbox flushing twice is harmless.
  if exists (
    select 1 from public.response_events e where e.idempotency_key = p_idempotency_key
  ) then
    select * into v_existing from public.responses r where r.attempt_item_id = p_attempt_item_id;
    return jsonb_build_object(
      'accepted', false,
      'duplicate', true,
      'seq', coalesce(v_existing.seq, 0),
      'serverNow', now()
    );
  end if;

  select * into v_existing from public.responses r where r.attempt_item_id = p_attempt_item_id;

  if v_existing.attempt_item_id is null then
    insert into public.responses (attempt_item_id, attempt_id, value_jsonb, seq, flagged, visited)
    values (
      p_attempt_item_id, v_attempt_id, p_value, p_seq,
      coalesce(p_flagged, false), coalesce(p_visited, true)
    );
    v_accepted := true;
  elsif p_seq > v_existing.seq then
    -- Qualified UPDATE on the primary key.
    update public.responses
       set value_jsonb = p_value,
           seq         = p_seq,
           flagged     = coalesce(p_flagged, flagged),
           visited     = coalesce(p_visited, visited)
     where attempt_item_id = p_attempt_item_id;
    v_accepted := true;
  end if;

  if not v_accepted then
    return jsonb_build_object(
      'accepted', false,
      'stale', true,
      'seq', v_existing.seq,
      'serverNow', now()
    );
  end if;

  insert into public.response_events (
    attempt_item_id, attempt_id, seq, value_jsonb, idempotency_key, client_ts
  )
  values (p_attempt_item_id, v_attempt_id, p_seq, p_value, p_idempotency_key, p_client_ts);

  return jsonb_build_object('accepted', true, 'seq', p_seq, 'serverNow', now());
end;
$fn$;

/**
 * 0008 §12 — reopening a finalised attempt.
 *
 * Re-emitted with the 0008 body verbatim and two Pass 8 changes:
 *
 *   * NEEDS_MANUAL may be reopened. A marker who finds that a candidate answered
 *     the wrong question, or that a photograph never uploaded, is exactly the
 *     case an invigilator reopen exists for — and refusing because the marking
 *     queue happened to be mid-flight would be an accident of timing.
 *   * The queue and the human marks are cleared with the held result and the
 *     grades. A reopened paper is a paper not yet submitted, and leaving a
 *     marker's opinion of its previous contents attached would mean marks for
 *     answers that no longer exist.
 */
create or replace function public.reopen_attempt(
  p_attempt_id    uuid,
  p_allowance_sec integer default 900,
  p_reason        text default ''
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
  v_now      timestamptz := now();
  v_deadline timestamptz;
  v_released timestamptz;
begin
  if not (app.can_invigilate_attempt(p_attempt_id) or app.is_system_caller()) then
    raise exception 'your roles do not permit invigilating this exam' using errcode = '42501';
  end if;

  if p_allowance_sec is null or p_allowance_sec <= 0 or p_allowance_sec > 86400 then
    raise exception 'a reopened exam needs an allowance between 1 and 86400 seconds, got %',
      p_allowance_sec using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;
  -- Pass 8: NEEDS_MANUAL joins the reopenable set.
  if v_attempt.status not in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception 'only a submitted or suspended exam can be reopened (this one is %)',
      v_attempt.status using errcode = '42501';
  end if;

  select r.released_at into v_released from public.results r where r.attempt_id = p_attempt_id;
  if v_released is not null then
    raise exception
      'this result has already been released to the candidate; a released mark cannot be reopened'
      using errcode = '42501';
  end if;

  v_deadline := v_now + make_interval(secs => p_allowance_sec);

  update public.attempts
     set status            = 'IN_PROGRESS',
         submitted_at      = null,
         submit_reason     = null,
         paused_at         = null,
         deadline_at       = v_deadline,
         -- A reopen hands the paper back: the candidate's browser must claim a
         -- fresh session before it can write again.
         active_session_id = null,
         reopened_count    = reopened_count + 1
   where id = p_attempt_id
     and status in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL');

  if not found then
    raise exception 'attempt could not be reopened (it changed concurrently)'
      using errcode = '40001';
  end if;

  -- Held marks only; a released one was refused above. Pass 8 adds the marking
  -- queue and the individual human marks to what a reopen discards.
  delete from public.results r where r.attempt_id = p_attempt_id;
  delete from public.grader_marks m
   where m.attempt_item_id in (
     select ai.id from public.attempt_items ai where ai.attempt_id = p_attempt_id
   );
  delete from public.grading_tasks t where t.attempt_id = p_attempt_id;
  delete from public.grades g where g.attempt_id = p_attempt_id;

  insert into public.invigilator_actions
    (attempt_id, schedule_id, org_id, actor_id, subject_user_id, action, reason, detail_jsonb)
  values
    (p_attempt_id, v_attempt.schedule_id, v_attempt.org_id, v_actor, v_attempt.user_id,
     'reopen', coalesce(p_reason, ''),
     jsonb_build_object('previousStatus', v_attempt.status,
                        'previousSubmitReason', v_attempt.submit_reason,
                        'allowanceSec', p_allowance_sec, 'deadlineAt', v_deadline));

  insert into public.integrity_events
    (attempt_id, user_id, schedule_id, org_id, type, counted, detail_jsonb)
  values
    (p_attempt_id, v_attempt.user_id, v_attempt.schedule_id, v_attempt.org_id,
     'attempt_reopened', false,
     jsonb_build_object('actorId', v_actor, 'previousStatus', v_attempt.status,
                        'previousSubmitReason', v_attempt.submit_reason,
                        'deadlineAt', v_deadline));

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, before_jsonb, after_jsonb)
  values (v_actor, v_attempt.org_id, 'attempt.reopen', 'attempt', p_attempt_id,
          jsonb_build_object('status', v_attempt.status, 'submitReason', v_attempt.submit_reason,
                             'submittedAt', v_attempt.submitted_at),
          jsonb_build_object('status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
                             'allowanceSec', p_allowance_sec, 'reason', coalesce(p_reason, '')));

  return jsonb_build_object(
    'attemptId', p_attempt_id, 'status', 'IN_PROGRESS', 'deadlineAt', v_deadline,
    'graceSec', v_attempt.grace_sec, 'allowanceSec', p_allowance_sec, 'serverNow', v_now
  );
end;
$fn$;


/**
 * 0007 §11 — the grading worker's inputs. Now carries the human marks too.
 *
 * DROP and CREATE, because a `RETURNS TABLE` column list cannot be changed by
 * `create or replace` (the Pass 7 lesson, which also means the Pass 4 revokes no
 * longer cover the new function — §17 re-applies them).
 */
drop function if exists public.get_attempt_grading_inputs(uuid);

create or replace function public.get_attempt_grading_inputs(p_attempt_id uuid)
returns table (
  attempt_item_id       uuid,
  item_position         integer,
  section_id            uuid,
  section_ord           integer,
  section_title         text,
  section_scoring_jsonb jsonb,
  question_version_id   uuid,
  type                  text,
  payload_jsonb         jsonb,
  answer_key            jsonb,
  max_marks             numeric,
  negative_marks        numeric,
  response_value        jsonb,
  -- Pass 8: the reconciled human mark, or null while the item is in the queue.
  manual_score          numeric,
  manual_criteria       jsonb,
  manual_feedback       text
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_status text;
begin
  if not app.is_system_caller() then
    raise exception 'grading inputs include answer keys and are read by the worker only'
      using errcode = '42501';
  end if;

  select a.status into v_status from public.attempts a where a.id = p_attempt_id;
  if v_status is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_status not in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception 'this attempt has not been submitted (status %)', v_status
      using errcode = '42501';
  end if;

  return query
  select
    ai.id,
    ai.position,
    ai.section_id,
    sec.ord,
    sec.title,
    sec.scoring_policy_jsonb,
    ai.question_version_id,
    qv.type,
    qv.payload_jsonb,
    qv.answer_key_jsonb,
    ai.max_marks,
    qv.negative_marks,
    r.value_jsonb,
    t.resolved_score,
    -- The criteria and comment of the mark that was RESOLVED, which under single
    -- marking is the only one and under double marking is the one that counts.
    (
      select m.criteria_jsonb from public.grader_marks m
      where m.attempt_item_id = ai.id
      order by m.is_reconciliation desc, m.updated_at desc
      limit 1
    ),
    (
      select m.feedback from public.grader_marks m
      where m.attempt_item_id = ai.id
      order by m.is_reconciliation desc, m.updated_at desc
      limit 1
    )
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.sections sec on sec.id = ai.section_id
  left join public.responses r on r.attempt_item_id = ai.id
  left join public.grading_tasks t
    on t.attempt_item_id = ai.id and t.status = 'graded'
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 12. apply_attempt_grade — now the writer of the queue as well
-- -----------------------------------------------------------------------------

/**
 * Writes the auto marks, queues what a human must mark, and writes a result only
 * when nothing is pending.
 *
 * Three changes from 0007, all of them the point of this pass:
 *
 *   1. `p_pending` lists the items no machine may mark. They become
 *      `grading_tasks` rows and the attempt moves to NEEDS_MANUAL.
 *   2. **No `results` row is written while anything is pending.** A total that
 *      counts a pending item as zero is not a provisional result, it is a wrong
 *      one, and `results` is the table a candidate's RLS reads.
 *   3. The auto upsert no longer clobbers a human's mark. 0007 set
 *      `grader_id = null, auto = excluded.auto` on conflict, which was right when
 *      every mark was the engine's; now a re-grade of a part-manual paper would
 *      erase the marking. Manual rows are left exactly as the grader left them.
 */
drop function if exists public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean);

create or replace function public.apply_attempt_grade(
  p_attempt_id     uuid,
  p_items          jsonb,
  p_result         jsonb,
  p_release_policy text default 'after_close',
  p_release        boolean default false,
  p_pending        jsonb default '[]'::jsonb,
  p_required_marks integer default 1
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_attempt    public.attempts%rowtype;
  v_now        timestamptz := now();
  v_items      integer := 0;
  v_was        timestamptz;
  v_released   timestamptz;
  v_regraded   boolean := false;
  v_pending    integer := 0;
  v_status     text;
begin
  if not app.is_system_caller() then
    raise exception 'grading is written by the grading worker only' using errcode = '42501';
  end if;

  if p_release_policy not in ('after_close', 'immediate', 'manual') then
    raise exception 'unknown release policy "%"', p_release_policy using errcode = '22023';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_attempt.status not in ('SUBMITTED', 'AUTO_SUBMITTED', 'NEEDS_MANUAL') then
    raise exception 'this attempt has not been submitted (status %)', v_attempt.status
      using errcode = '42501';
  end if;

  v_pending := jsonb_array_length(coalesce(p_pending, '[]'::jsonb));

  select r.released_at into v_was from public.results r where r.attempt_id = p_attempt_id;
  v_regraded := found;

  /**
   * The marks THE ENGINE decided. One statement for the whole paper.
   *
   * `p_items` carries auto marks only. A human-marked item's `grades` row is
   * written by `record_grader_mark()`, which names the grader that `grades`'
   * CHECK requires — this function has no grader to name, so it does not touch
   * those rows at all. Their scores still reach the total, through `p_result`.
   *
   * The `where` clause is the belt to that brace: even if an auto mark were ever
   * computed for an item a human had already marked, it would not overwrite it.
   */
  insert into public.grades (
    attempt_item_id, attempt_id, score, max_marks, auto, rubric_jsonb, graded_at
  )
  select
    (item ->> 'attemptItemId')::uuid,
    p_attempt_id,
    (item ->> 'score')::numeric,
    (item ->> 'maxMarks')::numeric,
    true,
    item -> 'rubric',
    v_now
  from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) as item
  on conflict (attempt_item_id) do update
     set score        = excluded.score,
         max_marks    = excluded.max_marks,
         rubric_jsonb = excluded.rubric_jsonb,
         graded_at    = excluded.graded_at
     where public.grades.auto = true;

  get diagnostics v_items = row_count;

  /**
   * The queue. One row per item a human must mark, and `on conflict do nothing`
   * so a re-grade does not reset a task a marker is already working on.
   */
  if v_pending > 0 then
    insert into public.grading_tasks (
      attempt_item_id, attempt_id, schedule_id, exam_version_id, org_id,
      question_version_id, position, max_marks, status, required_marks
    )
    select
      (item ->> 'attemptItemId')::uuid,
      p_attempt_id,
      v_attempt.schedule_id,
      v_attempt.exam_version_id,
      v_attempt.org_id,
      (item ->> 'questionVersionId')::uuid,
      (item ->> 'position')::integer,
      (item ->> 'maxMarks')::numeric,
      'pending',
      greatest(coalesce(p_required_marks, 1), 1)
    from jsonb_array_elements(coalesce(p_pending, '[]'::jsonb)) as item
    on conflict (attempt_item_id) do nothing;
  end if;

  /**
   * NEEDS_MANUAL, or back where it came from.
   *
   * Qualified on the primary key, and the target of the completion edge is
   * derived from `submit_reason` — the exact inverse of the mapping
   * `finalize_attempt()` applied, which is why `statusForSubmitReason()` exists
   * in lib/engine and is tested there.
   */
  if v_pending > 0 then
    if v_attempt.status <> 'NEEDS_MANUAL' then
      update public.attempts set status = 'NEEDS_MANUAL' where id = p_attempt_id;
    end if;
    v_status := 'NEEDS_MANUAL';
  else
    v_status := case when v_attempt.submit_reason = 'user' then 'SUBMITTED' else 'AUTO_SUBMITTED' end;
    if v_attempt.status <> v_status then
      update public.attempts set status = v_status where id = p_attempt_id;
    end if;
  end if;

  -- A paper still being marked gets NO result row. See the header.
  if v_pending > 0 then
    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    values (
      null, v_attempt.org_id, 'grading.queued', 'attempt', p_attempt_id,
      jsonb_build_object(
        'pending', v_pending,
        'autoItems', v_items,
        'requiredMarks', greatest(coalesce(p_required_marks, 1), 1)
      )
    );

    return jsonb_build_object(
      'attemptId', p_attempt_id,
      'items', v_items,
      'pending', v_pending,
      'status', v_status,
      'released', false,
      'regraded', v_regraded,
      'complete', false,
      'serverNow', v_now
    );
  end if;

  insert into public.results (
    attempt_id, schedule_id, exam_version_id, org_id, user_id,
    total, max_total, section_scores_jsonb,
    item_count, answered, correct, unanswered,
    engine_version, release_policy, graded_at, released_at
  )
  values (
    p_attempt_id,
    v_attempt.schedule_id,
    v_attempt.exam_version_id,
    v_attempt.org_id,
    v_attempt.user_id,
    (p_result ->> 'total')::numeric,
    (p_result ->> 'maxTotal')::numeric,
    coalesce(p_result -> 'sections', '[]'::jsonb),
    coalesce((p_result ->> 'itemCount')::integer, 0),
    coalesce((p_result ->> 'answered')::integer, 0),
    coalesce((p_result ->> 'correct')::integer, 0),
    coalesce((p_result ->> 'unanswered')::integer, 0),
    p_result ->> 'engineVersion',
    p_release_policy,
    v_now,
    case when p_release then v_now else null end
  )
  on conflict (attempt_id) do update
     set total                = excluded.total,
         max_total            = excluded.max_total,
         section_scores_jsonb = excluded.section_scores_jsonb,
         item_count           = excluded.item_count,
         answered             = excluded.answered,
         correct              = excluded.correct,
         unanswered           = excluded.unanswered,
         engine_version       = excluded.engine_version,
         release_policy       = excluded.release_policy,
         graded_at            = excluded.graded_at,
         released_at          = coalesce(public.results.released_at, excluded.released_at)
  returning released_at into v_released;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    null, v_attempt.org_id,
    case when v_regraded then 'result.regrade' else 'result.generate' end,
    'result', p_attempt_id,
    jsonb_build_object(
      'total', (p_result ->> 'total')::numeric,
      'maxTotal', (p_result ->> 'maxTotal')::numeric,
      'items', v_items,
      'releasePolicy', p_release_policy,
      'released', v_released is not null,
      'manualItems', coalesce((p_result ->> 'manuallyGraded')::integer, 0),
      'engineVersion', p_result ->> 'engineVersion'
    )
  );

  if p_release and v_was is null and v_released is not null then
    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    values (
      null, v_attempt.org_id, 'result.release', 'result', p_attempt_id,
      jsonb_build_object('trigger', 'grading', 'policy', p_release_policy, 'attempts', 1)
    );
  end if;

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'items', v_items,
    'pending', 0,
    'status', v_status,
    'released', v_released is not null,
    'regraded', v_regraded,
    'complete', true,
    'serverNow', v_now
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 13. The candidate's artifact path
-- -----------------------------------------------------------------------------

/**
 * Records an uploaded answer file and rewrites the item's response from the
 * table, in one transaction.
 *
 * SECURITY DEFINER because `answer_artifacts` has no INSERT grant for
 * `authenticated` and `responses` is written through `save_response()` — so this
 * authorises explicitly: the attempt is the caller's (or the SERVER is acting for
 * a verified capture token), it is IN_PROGRESS, the item is on this paper and is
 * an artifact-answer type.
 *
 * `p_on_behalf_of` is how the QR path reaches here. It is accepted ONLY from the
 * service role, which has already verified a capture token bound to this very
 * `attempt_item_id` — a session can never pass it, so a candidate cannot upload
 * as somebody else by sending one.
 */
create or replace function public.attach_answer_artifact(
  p_attempt_item_id uuid,
  p_storage_key     text,
  p_mime            text,
  p_bytes           bigint,
  p_sha256          text,
  p_file_name       text,
  p_capture_method  text default 'file',
  p_on_behalf_of    uuid default null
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
  v_item     public.attempt_items%rowtype;
  v_attempt  public.attempts%rowtype;
  v_type     text;
  v_id       uuid;
  v_ord      integer;
  v_ids      uuid[];
  v_seq      integer;
begin
  if p_capture_method not in ('file', 'camera', 'phone') then
    raise exception 'unknown capture method "%"', p_capture_method using errcode = '22023';
  end if;

  if p_on_behalf_of is not null and not v_system then
    raise exception 'only the server may upload on behalf of a candidate' using errcode = '42501';
  end if;

  if v_actor is null and p_on_behalf_of is null then
    raise exception 'attach_answer_artifact requires a session or a verified capture token'
      using errcode = '42501';
  end if;

  select * into v_item from public.attempt_items ai where ai.id = p_attempt_item_id;
  if v_item.id is null then
    raise exception 'that question is not on this paper' using errcode = 'P0002';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_item.attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  -- Ownership. The token path has already proved which attempt item it is bound
  -- to; this confirms the candidate it names is the one who owns it.
  if coalesce(p_on_behalf_of, v_actor) <> v_attempt.user_id then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception 'answers can only be uploaded while the exam is in progress (status %)',
      v_attempt.status using errcode = '42501';
  end if;

  if v_attempt.paused_at is not null then
    raise exception 'an invigilator has paused this exam; answers cannot be saved until it is resumed'
      using errcode = '42501';
  end if;

  select qv.type into v_type
  from public.question_versions qv where qv.id = v_item.question_version_id;

  if v_type not in ('file_upload', 'photo_upload') then
    raise exception 'question % does not take a file answer', v_item.position
      using errcode = '42501';
  end if;

  select coalesce(max(a.ord), -1) + 1 into v_ord
  from public.answer_artifacts a
  where a.attempt_item_id = p_attempt_item_id and a.removed_at is null;

  insert into public.answer_artifacts (
    attempt_id, attempt_item_id, org_id, user_id, kind, capture_method,
    storage_key, mime, bytes, sha256, file_name, ord
  )
  values (
    v_item.attempt_id, p_attempt_item_id, v_attempt.org_id, v_attempt.user_id,
    case when p_mime like 'image/%' then 'image' else 'document' end,
    p_capture_method, p_storage_key, p_mime, p_bytes, p_sha256, btrim(p_file_name), v_ord
  )
  returning id into v_id;

  -- The response is REBUILT from the table, never merged from a request.
  select array_agg(a.id order by a.ord, a.created_at) into v_ids
  from public.answer_artifacts a
  where a.attempt_item_id = p_attempt_item_id and a.removed_at is null;

  select coalesce(r.seq, 0) + 1 into v_seq
  from public.responses r where r.attempt_item_id = p_attempt_item_id;
  v_seq := coalesce(v_seq, 1);

  /**
   * The idempotency key belongs on `response_events`, not on `responses`
   * (Pass 3): the response row is the current answer and the event row is the
   * append-only ledger that makes an outbox replay safe. An upload gets an event
   * too, keyed by the artifact — so a retried upload of the same file is visible
   * in the trail as one act rather than two.
   */
  insert into public.responses (
    attempt_id, attempt_item_id, value_jsonb, seq, visited, updated_at
  )
  values (
    v_item.attempt_id, p_attempt_item_id,
    jsonb_build_object('artifactIds', to_jsonb(coalesce(v_ids, '{}'::uuid[]))),
    v_seq, true, now()
  )
  on conflict (attempt_item_id) do update
     set value_jsonb = excluded.value_jsonb,
         seq         = excluded.seq,
         visited     = true,
         updated_at  = excluded.updated_at;

  insert into public.response_events (
    attempt_item_id, attempt_id, seq, value_jsonb, idempotency_key
  )
  values (
    p_attempt_item_id, v_item.attempt_id, v_seq,
    jsonb_build_object('artifactIds', to_jsonb(coalesce(v_ids, '{}'::uuid[]))),
    'artifact-' || v_id::text
  )
  on conflict (idempotency_key) do nothing;

  -- §15.2: each capture is logged.
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    coalesce(v_actor, p_on_behalf_of), v_attempt.org_id, 'answer.artifact_upload',
    'answer_artifact', v_id,
    jsonb_build_object(
      'attemptItemId', p_attempt_item_id,
      'captureMethod', p_capture_method,
      'mime', p_mime,
      'bytes', p_bytes,
      'sha256', p_sha256,
      'position', v_item.position
    )
  );

  return jsonb_build_object(
    'artifactId', v_id,
    'attemptItemId', p_attempt_item_id,
    'count', coalesce(array_length(v_ids, 1), 0),
    'seq', v_seq,
    'serverNow', now()
  );
end;
$fn$;

/** Removes one of the candidate's own files and rewrites the response. */
create or replace function public.detach_answer_artifact(p_artifact_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_artifact public.answer_artifacts%rowtype;
  v_attempt  public.attempts%rowtype;
  v_ids      uuid[];
  v_seq      integer;
begin
  if v_actor is null then
    raise exception 'detach_answer_artifact requires an authenticated session'
      using errcode = '42501';
  end if;

  select * into v_artifact from public.answer_artifacts a where a.id = p_artifact_id;
  if v_artifact.id is null or v_artifact.removed_at is not null then
    raise exception 'file not found' using errcode = 'P0002';
  end if;

  if v_artifact.user_id <> v_actor then
    raise exception 'this file belongs to another candidate' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_artifact.attempt_id;
  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception 'this attempt was already submitted; no further changes can be saved'
      using errcode = '42501';
  end if;

  -- Qualified on the primary key. Soft: the row stays, so the trail of what was
  -- uploaded during the sitting survives.
  update public.answer_artifacts set removed_at = now() where id = p_artifact_id;

  select array_agg(a.id order by a.ord, a.created_at) into v_ids
  from public.answer_artifacts a
  where a.attempt_item_id = v_artifact.attempt_item_id and a.removed_at is null;

  select coalesce(r.seq, 0) + 1 into v_seq
  from public.responses r where r.attempt_item_id = v_artifact.attempt_item_id;
  v_seq := coalesce(v_seq, 1);

  update public.responses
     set value_jsonb = case
                         when v_ids is null then null
                         else jsonb_build_object('artifactIds', to_jsonb(v_ids))
                       end,
         seq = v_seq,
         updated_at = now()
   where attempt_item_id = v_artifact.attempt_item_id;

  insert into public.response_events (
    attempt_item_id, attempt_id, seq, value_jsonb, idempotency_key
  )
  values (
    v_artifact.attempt_item_id, v_artifact.attempt_id, v_seq,
    case when v_ids is null then null else jsonb_build_object('artifactIds', to_jsonb(v_ids)) end,
    'detach-' || p_artifact_id::text
  )
  on conflict (idempotency_key) do nothing;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_artifact.org_id, 'answer.artifact_remove', 'answer_artifact', p_artifact_id,
    jsonb_build_object('attemptItemId', v_artifact.attempt_item_id,
                       'remaining', coalesce(array_length(v_ids, 1), 0))
  );

  return jsonb_build_object(
    'artifactId', p_artifact_id,
    'count', coalesce(array_length(v_ids, 1), 0),
    'serverNow', now()
  );
end;
$fn$;

/** The candidate's own files for one item, for the runner to render. */
create or replace function public.get_item_artifacts(p_attempt_item_id uuid)
returns table (
  id             uuid,
  kind           text,
  mime           text,
  bytes          bigint,
  capture_method text,
  scan_status    text,
  scan_detail    text,
  file_name      text,
  created_at     timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
  v_owner uuid;
begin
  if v_actor is null then
    raise exception 'get_item_artifacts requires an authenticated session' using errcode = '42501';
  end if;

  select a.user_id into v_owner
  from public.attempt_items ai
  join public.attempts a on a.id = ai.attempt_id
  where ai.id = p_attempt_item_id;

  if v_owner is null then
    raise exception 'that question is not on this paper' using errcode = 'P0002';
  end if;

  if v_owner <> v_actor then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  return query
  select f.id, f.kind, f.mime, f.bytes, f.capture_method, f.scan_status, f.scan_detail,
         f.file_name, f.created_at
  from public.answer_artifacts f
  where f.attempt_item_id = p_attempt_item_id and f.removed_at is null
  order by f.ord, f.created_at;
end;
$fn$;

/**
 * The storage key of one artifact, for the server to sign a URL from.
 *
 * Answers exactly one question — "is this file yours, or yours to mark?" — and
 * returns the key and nothing else. Two callers, two authorities: the candidate
 * who owns it, and a marker with `app.can_grade_schedule()` on its schedule. A
 * marker's reach is the schedule, never the candidate.
 */
create or replace function public.artifact_storage_key(p_artifact_id uuid)
returns table (storage_key text, mime text, scan_status text, file_name text)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_artifact public.answer_artifacts%rowtype;
  v_schedule uuid;
begin
  if v_actor is null then
    raise exception 'artifact_storage_key requires an authenticated session' using errcode = '42501';
  end if;

  select * into v_artifact from public.answer_artifacts a where a.id = p_artifact_id;
  if v_artifact.id is null or v_artifact.removed_at is not null then
    raise exception 'file not found' using errcode = 'P0002';
  end if;

  if v_artifact.user_id <> v_actor then
    select a.schedule_id into v_schedule from public.attempts a where a.id = v_artifact.attempt_id;
    if not app.can_grade_schedule(v_schedule) then
      raise exception 'this file is not yours to read' using errcode = '42501';
    end if;
  end if;

  return query
  select v_artifact.storage_key, v_artifact.mime, v_artifact.scan_status, v_artifact.file_name;
end;
$fn$;

/** Artifacts waiting for a scan. The sweeper beside the queue, as everywhere. */
create or replace function public.pending_artifact_scans(p_limit integer default 50)
returns table (artifact_id uuid, storage_key text, mime text, bytes bigint)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'scanning is a server-side concern' using errcode = '42501';
  end if;

  return query
  select a.id, a.storage_key, a.mime, a.bytes
  from public.answer_artifacts a
  where a.scan_status = 'pending'
  order by a.created_at
  limit least(greatest(p_limit, 1), 500);
end;
$fn$;

/** Records a scan verdict. Worker only. */
create or replace function public.record_artifact_scan(
  p_artifact_id uuid,
  p_status      text,
  p_detail      text default null
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_org uuid;
begin
  if not app.is_system_caller() then
    raise exception 'scanning is a server-side concern' using errcode = '42501';
  end if;

  if p_status not in ('clean', 'infected', 'error', 'skipped') then
    raise exception 'unknown scan status "%"', p_status using errcode = '22023';
  end if;

  update public.answer_artifacts
     set scan_status = p_status,
         scan_detail = left(p_detail, 500),
         scanned_at  = now()
   where id = p_artifact_id
   returning org_id into v_org;

  if v_org is null then
    raise exception 'file not found' using errcode = 'P0002';
  end if;

  if p_status = 'infected' then
    insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
    values (
      null, v_org, 'answer.artifact_quarantined', 'answer_artifact', p_artifact_id,
      jsonb_build_object('detail', left(p_detail, 500))
    );
  end if;

  return jsonb_build_object('artifactId', p_artifact_id, 'scanStatus', p_status);
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 14. Capture tokens (§15.2 method 3)
-- -----------------------------------------------------------------------------

/**
 * Issues a capture token for one of the candidate's own items.
 *
 * The caller supplies the DIGEST, not the token: the plaintext is generated in
 * Node with `randomBytes`, returned to the browser once, and never sent to the
 * database at all. That is the password-hash discipline, and it means a dump of
 * this table yields nothing usable.
 *
 * Issuing revokes any previous live token for the same item. A candidate who
 * re-displays the QR gets a new capability and the old one stops working, which
 * is what "short-lived" has to mean in practice — otherwise a sitting
 * accumulates a drawer of valid tokens.
 */
create or replace function public.issue_capture_token(
  p_attempt_item_id uuid,
  p_token_hash      text,
  p_ttl_sec         integer default 600,
  p_max_uses        integer default 1
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor   uuid := (select auth.uid());
  v_item    public.attempt_items%rowtype;
  v_attempt public.attempts%rowtype;
  v_type    text;
  v_id      uuid;
  v_expires timestamptz;
begin
  if v_actor is null then
    raise exception 'issue_capture_token requires an authenticated session' using errcode = '42501';
  end if;

  if p_token_hash !~ '^[a-f0-9]{64}$' then
    raise exception 'a capture token digest must be a sha256 hex digest' using errcode = '22023';
  end if;

  select * into v_item from public.attempt_items ai where ai.id = p_attempt_item_id;
  if v_item.id is null then
    raise exception 'that question is not on this paper' using errcode = 'P0002';
  end if;

  select * into v_attempt from public.attempts a where a.id = v_item.attempt_id;
  if v_attempt.user_id <> v_actor then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  if v_attempt.status <> 'IN_PROGRESS' then
    raise exception 'this exam is not in progress' using errcode = '42501';
  end if;

  select qv.type into v_type
  from public.question_versions qv where qv.id = v_item.question_version_id;

  if v_type not in ('file_upload', 'photo_upload') then
    raise exception 'question % does not take a file answer', v_item.position
      using errcode = '42501';
  end if;

  -- Qualified: this item's own live tokens, and only those.
  update public.capture_tokens
     set revoked_at = now()
   where attempt_item_id = p_attempt_item_id
     and revoked_at is null
     and expires_at > now();

  v_expires := now() + make_interval(secs => least(greatest(p_ttl_sec, 60), 1800));

  insert into public.capture_tokens (
    token_hash, attempt_id, attempt_item_id, org_id, user_id, expires_at, max_uses
  )
  values (
    p_token_hash, v_item.attempt_id, p_attempt_item_id, v_attempt.org_id, v_actor,
    v_expires, least(greatest(p_max_uses, 1), 5)
  )
  returning id into v_id;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_attempt.org_id, 'answer.capture_token_issued', 'answer_artifact', v_id,
    jsonb_build_object('attemptItemId', p_attempt_item_id, 'expiresAt', v_expires,
                       'maxUses', least(greatest(p_max_uses, 1), 5))
  );

  return jsonb_build_object(
    'tokenId', v_id,
    'expiresAt', v_expires,
    'maxUses', least(greatest(p_max_uses, 1), 5),
    'serverNow', now()
  );
end;
$fn$;

/**
 * Resolves a presented token digest to what the capture page may know.
 *
 * Worker/server only: the capture page is unauthenticated, so the SERVER
 * verifies the token and acts with the service role. The token is not a session
 * and `anon` is granted nothing — the request is a bearer capability presented
 * to our code, which is a different thing from a database role.
 *
 * Returns a question POSITION and a count, and nothing else. A leaked token
 * reveals that question 7 of some exam wants photographs.
 */
create or replace function public.resolve_capture_token(p_token_hash text)
returns table (
  attempt_item_id   uuid,
  attempt_id        uuid,
  user_id           uuid,
  question_position integer,
  question_type     text,
  attached          integer,
  expires_at        timestamptz,
  remaining_uses    integer
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_token public.capture_tokens%rowtype;
begin
  if not app.is_system_caller() then
    raise exception 'a capture token is verified by the server' using errcode = '42501';
  end if;

  select * into v_token from public.capture_tokens t where t.token_hash = p_token_hash;

  if v_token.id is null then
    raise exception 'this capture link is not valid' using errcode = 'P0002';
  end if;
  if v_token.revoked_at is not null then
    raise exception 'this capture link has been replaced by a newer one' using errcode = '42501';
  end if;
  if v_token.expires_at <= now() then
    raise exception 'this capture link has expired' using errcode = '42501';
  end if;
  if v_token.used_count >= v_token.max_uses then
    raise exception 'this capture link has already been used' using errcode = '42501';
  end if;

  return query
  select
    v_token.attempt_item_id,
    v_token.attempt_id,
    v_token.user_id,
    ai.position,
    qv.type,
    (
      select count(*)::integer from public.answer_artifacts f
      where f.attempt_item_id = v_token.attempt_item_id and f.removed_at is null
    ),
    v_token.expires_at,
    v_token.max_uses - v_token.used_count
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  where ai.id = v_token.attempt_item_id;
end;
$fn$;

/**
 * Spends one use of a token. Called in the SAME transaction as the upload it
 * authorises, so a failed upload does not burn the capability — a phone whose
 * connection drops mid-send can try again, which is the whole reason the count
 * is on success rather than on presentation.
 */
create or replace function public.consume_capture_token(p_token_hash text)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_token public.capture_tokens%rowtype;
begin
  if not app.is_system_caller() then
    raise exception 'a capture token is verified by the server' using errcode = '42501';
  end if;

  -- Qualified, and the predicate IS the policy: a token that is revoked,
  -- expired or spent matches nothing and the update reports it.
  update public.capture_tokens
     set used_count   = used_count + 1,
         last_used_at = now()
   where token_hash = p_token_hash
     and revoked_at is null
     and expires_at > now()
     and used_count < max_uses
   returning * into v_token;

  if v_token.id is null then
    raise exception 'this capture link is no longer valid' using errcode = '42501';
  end if;

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_token.user_id, v_token.org_id, 'answer.capture_token_used', 'answer_artifact', v_token.id,
    jsonb_build_object('attemptItemId', v_token.attempt_item_id,
                       'usedCount', v_token.used_count, 'maxUses', v_token.max_uses)
  );

  return jsonb_build_object(
    'tokenId', v_token.id,
    'attemptItemId', v_token.attempt_item_id,
    'userId', v_token.user_id,
    'remainingUses', v_token.max_uses - v_token.used_count
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 15. The grader's path
-- -----------------------------------------------------------------------------

/** The rubric for one question version. Authoring, review and marking roles. */
create or replace function public.get_question_rubric(p_question_version_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_rubric jsonb;
  v_bank   uuid;
begin
  if (select auth.uid()) is null and not app.is_system_caller() then
    raise exception 'get_question_rubric requires an authenticated session' using errcode = '42501';
  end if;

  select qv.rubric_jsonb, q.bank_id into v_rubric, v_bank
  from public.question_versions qv
  join public.questions q on q.id = qv.question_id
  where qv.id = p_question_version_id;

  if v_bank is null then
    raise exception 'question version not found' using errcode = 'P0002';
  end if;

  /**
   * Reach: whoever may read the BANK, plus the marking roles.
   *
   * A grader has no bank access at all — they never see a question bank — so the
   * role check is what lets them read the rubric of a question they are marking.
   * The narrowing that matters is elsewhere: `get_grading_item()` hands over a
   * rubric only for an item that is actually in their queue.
   */
  if not app.is_system_caller()
     and not app.can_read_bank(v_bank)
     and not app.has_role(array['super_admin', 'org_admin', 'examiner', 'grader'], 'org', null) then
    raise exception 'your roles do not permit reading this rubric' using errcode = '42501';
  end if;

  return v_rubric;
end;
$fn$;

/**
 * One item, as a marker sees it.
 *
 * What it returns, and what it deliberately does not:
 *
 *   * the question, the candidate's answer, the rubric, and the marker's own
 *     previous mark;
 *   * the EXISTENCE of a peer's mark, never its value — two independent marks
 *     are only independent if the second marker cannot read the first;
 *   * a candidate's name only when the exam has switched blind marking off, and
 *     even then nothing else about them.
 *
 * A reconciler (`app.can_reconcile_mark()`) is the exception on peer marks: they
 * are resolving a disagreement, and seeing both numbers is the job.
 */
create or replace function public.get_grading_item(p_attempt_item_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor      uuid := (select auth.uid());
  v_task       public.grading_tasks%rowtype;
  v_blind      boolean;
  v_grading    jsonb;
  v_reconciler boolean;
  v_name       text;
  v_result     jsonb;
begin
  if v_actor is null then
    raise exception 'get_grading_item requires an authenticated session' using errcode = '42501';
  end if;

  select * into v_task from public.grading_tasks t where t.attempt_item_id = p_attempt_item_id;
  if v_task.attempt_item_id is null then
    raise exception 'that item is not in the grading queue' using errcode = 'P0002';
  end if;

  if not app.can_grade_schedule(v_task.schedule_id) then
    raise exception 'your roles do not permit marking this exam' using errcode = '42501';
  end if;

  select ev.settings_jsonb -> 'grading' into v_grading
  from public.exam_versions ev where ev.id = v_task.exam_version_id;

  -- Blind unless the exam says otherwise. Absent settings mean blind, which is
  -- the safe default for every paper frozen before this pass.
  v_blind := coalesce((v_grading ->> 'blindMarking')::boolean, true);
  v_reconciler := app.can_reconcile_mark(v_task.schedule_id);

  if not v_blind then
    select p.full_name into v_name
    from public.attempts a
    join public.profiles p on p.id = a.user_id
    where a.id = v_task.attempt_id;
  end if;

  select jsonb_build_object(
    'attemptItemId', v_task.attempt_item_id,
    'scheduleId', v_task.schedule_id,
    'scheduleName', s.name,
    'examTitle', e.title,
    'questionType', qv.type,
    'position', v_task.position,
    'maxMarks', v_task.max_marks,
    'status', v_task.status,
    'requiredMarks', v_task.required_marks,
    'stemRich', qv.stem_rich,
    'payload', qv.payload_jsonb,
    'rubric', qv.rubric_jsonb,
    'responseValue', r.value_jsonb,
    'candidateName', v_name,
    'doubleMarking', coalesce(v_grading -> 'doubleMarking', 'null'::jsonb),
    'artifacts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', f.id, 'kind', f.kind, 'mime', f.mime, 'bytes', f.bytes,
        'captureMethod', f.capture_method, 'scanStatus', f.scan_status,
        'createdAt', f.created_at
      ) order by f.ord, f.created_at)
      from public.answer_artifacts f
      where f.attempt_item_id = v_task.attempt_item_id and f.removed_at is null
    ), '[]'::jsonb),
    'marks', coalesce((
      select jsonb_agg(jsonb_build_object(
        'byMe', m.grader_id = v_actor,
        -- A peer's NUMBER is withheld unless this caller is reconciling.
        'score', case when m.grader_id = v_actor or v_reconciler then m.score else null end,
        'criteria', case when m.grader_id = v_actor or v_reconciler then m.criteria_jsonb else null end,
        'feedback', case when m.grader_id = v_actor or v_reconciler then m.feedback else null end,
        'isReconciliation', m.is_reconciliation,
        'createdAt', m.created_at
      ) order by m.created_at)
      from public.grader_marks m
      where m.attempt_item_id = v_task.attempt_item_id
    ), '[]'::jsonb)
  )
  into v_result
  from public.grading_tasks t
  join public.question_versions qv on qv.id = t.question_version_id
  join public.schedules s on s.id = t.schedule_id
  join public.exam_versions ev on ev.id = t.exam_version_id
  join public.exams e on e.id = ev.exam_id
  left join public.responses r on r.attempt_item_id = t.attempt_item_id
  where t.attempt_item_id = p_attempt_item_id;

  return v_result;
end;
$fn$;

/**
 * Records one grader's mark and reports where the item now stands.
 *
 * The RECONCILIATION decision itself — agreed, disputed, how a disagreement
 * resolves — is `lib/engine`'s (`reconcileMarks()`), because it is policy and
 * must be testable without a database. This function records the mark, applies
 * the outcome the caller computed from it, and refuses anything inconsistent:
 * a reconciliation on a task that is not disputed, a mark above the item's
 * total, a mark on a task already resolved by someone senior.
 */
create or replace function public.record_grader_mark(
  p_attempt_item_id  uuid,
  p_score            numeric,
  p_criteria         jsonb default null,
  p_feedback         text default null,
  p_is_reconciliation boolean default false,
  p_resolved_score   numeric default null,
  p_task_status      text default 'graded'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor   uuid := (select auth.uid());
  v_task    public.grading_tasks%rowtype;
  v_count   integer;
  v_now     timestamptz := now();
  v_pending integer;
begin
  if v_actor is null then
    raise exception 'record_grader_mark requires an authenticated session' using errcode = '42501';
  end if;

  if p_task_status not in ('pending', 'in_review', 'graded', 'disputed') then
    raise exception 'unknown task status "%"', p_task_status using errcode = '22023';
  end if;

  select * into v_task from public.grading_tasks t where t.attempt_item_id = p_attempt_item_id;
  if v_task.attempt_item_id is null then
    raise exception 'that item is not in the grading queue' using errcode = 'P0002';
  end if;

  if not app.can_record_mark(v_task.schedule_id) then
    raise exception 'your roles do not permit marking this exam' using errcode = '42501';
  end if;

  if p_is_reconciliation then
    if not app.can_reconcile_mark(v_task.schedule_id) then
      raise exception 'only a senior marker may settle a disagreement' using errcode = '42501';
    end if;
    if v_task.status <> 'disputed' then
      raise exception 'this item is not disputed, so there is nothing to settle'
        using errcode = '42501';
    end if;
  end if;

  if p_score < 0 or p_score > v_task.max_marks then
    raise exception 'a mark for this item must be between 0 and %', v_task.max_marks
      using errcode = '22023';
  end if;

  insert into public.grader_marks (
    attempt_item_id, grader_id, org_id, score, criteria_jsonb, feedback, is_reconciliation
  )
  values (
    p_attempt_item_id, v_actor, v_task.org_id, p_score, p_criteria, p_feedback,
    coalesce(p_is_reconciliation, false)
  )
  on conflict (attempt_item_id, grader_id) do update
     set score             = excluded.score,
         criteria_jsonb    = excluded.criteria_jsonb,
         feedback          = excluded.feedback,
         is_reconciliation = excluded.is_reconciliation,
         updated_at        = now();

  select count(*)::integer into v_count
  from public.grader_marks m where m.attempt_item_id = p_attempt_item_id;

  -- Qualified on the primary key.
  update public.grading_tasks
     set status         = p_task_status,
         marks_recorded = v_count,
         resolved_score = case when p_task_status = 'graded' then p_resolved_score else null end,
         resolved_at    = case when p_task_status = 'graded' then v_now else null end,
         claimed_by     = null,
         claimed_at     = null
   where attempt_item_id = p_attempt_item_id;

  -- The mark that counts, written to `grades` as a HUMAN mark.
  if p_task_status = 'graded' and p_resolved_score is not null then
    insert into public.grades (
      attempt_item_id, attempt_id, score, max_marks, auto, grader_id, rubric_jsonb, graded_at
    )
    values (
      p_attempt_item_id, v_task.attempt_id, p_resolved_score, v_task.max_marks,
      false, v_actor,
      jsonb_build_object('manual', true, 'criteria', p_criteria, 'feedback', p_feedback,
                         'marks', v_count),
      v_now
    )
    on conflict (attempt_item_id) do update
       set score        = excluded.score,
           max_marks    = excluded.max_marks,
           auto         = false,
           grader_id    = excluded.grader_id,
           rubric_jsonb = excluded.rubric_jsonb,
           graded_at    = excluded.graded_at;
  end if;

  select count(*)::integer into v_pending
  from public.grading_tasks t
  where t.attempt_id = v_task.attempt_id and t.status <> 'graded';

  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_task.org_id,
    case when p_is_reconciliation then 'grading.reconcile' else 'grading.mark' end,
    'attempt', v_task.attempt_id,
    jsonb_build_object(
      'attemptItemId', p_attempt_item_id,
      'score', p_score,
      'resolvedScore', p_resolved_score,
      'status', p_task_status,
      'marksRecorded', v_count,
      'itemsOutstanding', v_pending
    )
  );

  return jsonb_build_object(
    'attemptItemId', p_attempt_item_id,
    'attemptId', v_task.attempt_id,
    'status', p_task_status,
    'marksRecorded', v_count,
    'itemsOutstanding', v_pending,
    'serverNow', v_now
  );
end;
$fn$;

/** Attempts whose marking is finished but whose result has not been computed. */
create or replace function public.attempts_ready_for_result(p_limit integer default 50)
returns table (attempt_id uuid, schedule_id uuid)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'this is a server-side sweep' using errcode = '42501';
  end if;

  return query
  select a.id, a.schedule_id
  from public.attempts a
  where a.status = 'NEEDS_MANUAL'
    and not exists (
      select 1 from public.grading_tasks t
      where t.attempt_id = a.id and t.status <> 'graded'
    )
  order by a.submitted_at
  limit least(greatest(p_limit, 1), 500);
end;
$fn$;

/**
 * How much marking a schedule still has outstanding.
 *
 * Read by the examiner's results console before it offers a release, so "you
 * cannot release yet, 12 papers are still being marked" is a sentence rather
 * than a silently smaller number of released results.
 */
create or replace function public.schedule_grading_progress(p_schedule_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_result jsonb;
begin
  if (select auth.uid()) is not null and not app.can_grade_schedule(p_schedule_id) then
    raise exception 'your roles do not permit reading this marking queue' using errcode = '42501';
  end if;
  if (select auth.uid()) is null and not app.is_system_caller() then
    raise exception 'schedule_grading_progress requires a session or the service role'
      using errcode = '42501';
  end if;

  select jsonb_build_object(
    'scheduleId', p_schedule_id,
    'pending', count(*) filter (where t.status = 'pending'),
    'inReview', count(*) filter (where t.status = 'in_review'),
    'disputed', count(*) filter (where t.status = 'disputed'),
    'graded', count(*) filter (where t.status = 'graded'),
    'attemptsAwaitingMarking', (
      select count(*) from public.attempts a
      where a.schedule_id = p_schedule_id and a.status = 'NEEDS_MANUAL'
    )
  )
  into v_result
  from public.grading_tasks t
  where t.schedule_id = p_schedule_id;

  return v_result;
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 16. import_questions_batch — one more column, same single writer
--
--     Pass 7 made this the one writer of questions for all three sources (XLSX,
--     PDF draft, authoring form). Pass 8 gives it the rubric, and nothing else:
--     the signature is unchanged because the rubric rides inside `p_rows`, so
--     `create or replace` genuinely replaces rather than making an overload.
--
--     A rubric on an auto-marked type is refused by the `question_versions`
--     CHECK rather than by a branch here — the constraint is the rule, and
--     restating it in plpgsql would be a second copy to keep in step.
-- -----------------------------------------------------------------------------
create or replace function public.import_questions_batch(
  p_bank_id     uuid,
  p_rows        jsonb,
  p_file_name   text default null,
  p_fingerprint text default null,
  p_source      text default 'import'
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $fn$
declare
  v_actor       uuid := (select auth.uid());
  v_row         jsonb;
  v_index       integer := 0;
  v_question_id uuid;
  v_version_id  uuid;
  v_questions   integer := 0;
  v_versions    integer := 0;
  v_audit_id    bigint;
  v_tags        text[];
  v_action      text;
begin
  if v_actor is null then
    raise exception 'import_questions_batch requires an authenticated session'
      using errcode = '42501';
  end if;

  if p_source not in ('import', 'author') then
    raise exception 'unknown question source "%"', p_source using errcode = '22023';
  end if;

  v_action := case when p_source = 'author' then 'question.author' else 'import.commit' end;

  if p_rows is null or jsonb_typeof(p_rows) <> 'array' then
    raise exception 'p_rows must be a JSON array' using errcode = '22023';
  end if;

  if jsonb_array_length(p_rows) = 0 then
    raise exception 'p_rows is empty; nothing to import' using errcode = '22023';
  end if;

  if jsonb_array_length(p_rows) > 2000 then
    raise exception 'p_rows has % entries; the limit for one import is 2000',
      jsonb_array_length(p_rows) using errcode = '22023';
  end if;

  -- RLS hides a bank the caller cannot reach, so this doubles as an access check.
  if not exists (
    select 1 from public.question_banks b
    where b.id = p_bank_id and b.status = 'active'
  ) then
    raise exception 'question bank not found or not active' using errcode = 'P0002';
  end if;

  for v_row in select value from jsonb_array_elements(p_rows)
  loop
    v_index := v_index + 1;

    if coalesce(v_row ->> 'type', '') = ''
       or coalesce(v_row ->> 'stem_rich', '') = '' then
      raise exception 'row %: type and stem_rich are required', v_index
        using errcode = '22023';
    end if;

    if v_row -> 'answer_key' is null or jsonb_typeof(v_row -> 'answer_key') = 'null' then
      raise exception 'row %: answer_key is required', v_index using errcode = '22023';
    end if;

    /**
     * Pass 7: every image a question references must be an asset of an org this
     * caller can reach. SECURITY INVOKER, so the `exists` runs under the
     * caller's own policies — an asset id from another org is simply invisible.
     */
    if array_length(app.payload_media_asset_ids(coalesce(v_row -> 'payload', '{}'::jsonb)), 1) > 0 then
      if exists (
        select 1
        from unnest(app.payload_media_asset_ids(coalesce(v_row -> 'payload', '{}'::jsonb))) as ref(id)
        where not exists (
          select 1 from public.media_assets m where m.id::text = ref.id
        )
      ) then
        raise exception
          'row %: the question references an image that does not exist in this organisation',
          v_index using errcode = '22023';
      end if;
    end if;

    v_tags := coalesce(
      (select array_agg(t) from jsonb_array_elements_text(coalesce(v_row -> 'tags', '[]'::jsonb)) as t),
      '{}'::text[]
    );

    insert into public.questions (
      bank_id, tags, difficulty, external_ref, status, created_by
    )
    values (
      p_bank_id,
      v_tags,
      nullif(v_row ->> 'difficulty', '')::integer,
      nullif(v_row ->> 'external_ref', ''),
      'draft',
      v_actor
    )
    returning id into v_question_id;

    v_questions := v_questions + 1;

    insert into public.question_versions (
      question_id, version, type, stem_rich, payload_jsonb, answer_key_jsonb,
      rubric_jsonb, default_marks, negative_marks, created_by
    )
    values (
      v_question_id,
      1,
      v_row ->> 'type',
      v_row ->> 'stem_rich',
      coalesce(v_row -> 'payload', '{}'::jsonb),
      v_row -> 'answer_key',
      -- Pass 8. Absent or JSON null both mean "no rubric"; the CHECK refuses one
      -- on a type nobody marks by hand.
      case
        when v_row -> 'rubric' is null or jsonb_typeof(v_row -> 'rubric') = 'null'
          then null
        else v_row -> 'rubric'
      end,
      (v_row ->> 'default_marks')::numeric,
      coalesce((v_row ->> 'negative_marks')::numeric, 0),
      v_actor
    )
    returning id into v_version_id;

    v_versions := v_versions + 1;

    -- Qualified UPDATE: filtered on the primary key, never an unfiltered write.
    update public.questions
       set current_version_id = v_version_id,
           status = 'published'
     where id = v_question_id;
  end loop;

  -- Audited inside the transaction: the trail cannot survive a rolled-back import,
  -- and an import cannot land without a trail.
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor,
    app.current_org_id(),
    v_action,
    'import',
    p_bank_id,
    jsonb_build_object(
      'fileName', p_file_name,
      'fingerprint', p_fingerprint,
      'source', p_source,
      'questionsCreated', v_questions,
      'versionsCreated', v_versions
    )
  )
  returning id into v_audit_id;

  return jsonb_build_object(
    'questionsCreated', v_questions,
    'versionsCreated', v_versions,
    'auditEventId', v_audit_id
  );
end;
$fn$;

-- -----------------------------------------------------------------------------
-- 17. The Storage bucket
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'answer-artifacts',
  'answer-artifacts',
  false,
  26214400,
  array['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf', 'text/plain',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet']
)
on conflict (id) do update
  set public             = false,
      file_size_limit    = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

-- NO policy on storage.objects for this bucket. With RLS on and nothing
-- permitting a row, a session cannot list, read or write it even knowing every
-- key — the Pass 7 pattern, applied to a candidate's own work.

-- =============================================================================
-- 18. GRANTS
--
-- Two revokes per function, both load-bearing (the Pass 5 lesson):
--   * `from public`              — SQL's implicit EXECUTE grant to PUBLIC;
--   * `from anon, authenticated` — Supabase's named default-privilege grants.
--
-- NO NEW ANONYMOUS-CALLABLE SURFACE. The capture page is unauthenticated, and
-- its two RPCs are STILL service-role only: the page presents a bearer token to
-- OUR server, which verifies it and then acts. A capability is not a session.
-- =============================================================================

-- app.* predicates: infrastructure for policies, not an API.
revoke all on function app.can_grade_schedule(uuid)    from public, anon;
revoke all on function app.can_record_mark(uuid)       from public, anon;
revoke all on function app.can_reconcile_mark(uuid)    from public, anon;
revoke all on function app.guard_answer_artifact()     from public, anon, authenticated;
grant execute on function app.can_grade_schedule(uuid) to authenticated, service_role;
grant execute on function app.can_record_mark(uuid)    to authenticated, service_role;
grant execute on function app.can_reconcile_mark(uuid) to authenticated, service_role;

-- (a) Worker / server only.
revoke all on function public.pending_artifact_scans(integer)              from public, anon, authenticated;
revoke all on function public.record_artifact_scan(uuid, text, text)       from public, anon, authenticated;
revoke all on function public.resolve_capture_token(text)                  from public, anon, authenticated;
revoke all on function public.consume_capture_token(text)                  from public, anon, authenticated;
revoke all on function public.attempts_ready_for_result(integer)           from public, anon, authenticated;
revoke all on function public.get_attempt_grading_inputs(uuid)             from public, anon, authenticated;
revoke all on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean, jsonb, integer)
  from public, anon, authenticated;
grant execute on function public.pending_artifact_scans(integer)        to service_role;
grant execute on function public.record_artifact_scan(uuid, text, text) to service_role;
grant execute on function public.resolve_capture_token(text)            to service_role;
grant execute on function public.consume_capture_token(text)            to service_role;
grant execute on function public.attempts_ready_for_result(integer)     to service_role;
grant execute on function public.get_attempt_grading_inputs(uuid)       to service_role;
grant execute on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean, jsonb, integer)
  to service_role;

-- (b) Session required.
revoke all on function public.attach_answer_artifact(uuid, text, text, bigint, text, text, text, uuid)
  from public, anon;
revoke all on function public.detach_answer_artifact(uuid)       from public, anon;
revoke all on function public.get_item_artifacts(uuid)           from public, anon;
revoke all on function public.artifact_storage_key(uuid)         from public, anon;
revoke all on function public.issue_capture_token(uuid, text, integer, integer) from public, anon;
revoke all on function public.get_question_rubric(uuid)          from public, anon;
revoke all on function public.get_grading_item(uuid)             from public, anon;
revoke all on function public.record_grader_mark(uuid, numeric, jsonb, text, boolean, numeric, text)
  from public, anon;
revoke all on function public.schedule_grading_progress(uuid)    from public, anon;
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  from public, anon;
revoke all on function public.reopen_attempt(uuid, integer, text) from public, anon;
revoke all on function public.import_questions_batch(uuid, jsonb, text, text, text)
  from public, anon;

grant execute on function public.attach_answer_artifact(uuid, text, text, bigint, text, text, text, uuid)
  to authenticated, service_role;
grant execute on function public.detach_answer_artifact(uuid)       to authenticated, service_role;
grant execute on function public.get_item_artifacts(uuid)           to authenticated, service_role;
grant execute on function public.artifact_storage_key(uuid)         to authenticated, service_role;
grant execute on function public.issue_capture_token(uuid, text, integer, integer)
  to authenticated, service_role;
grant execute on function public.get_question_rubric(uuid)          to authenticated, service_role;
grant execute on function public.get_grading_item(uuid)             to authenticated, service_role;
grant execute on function public.record_grader_mark(uuid, numeric, jsonb, text, boolean, numeric, text)
  to authenticated, service_role;
grant execute on function public.schedule_grading_progress(uuid)    to authenticated, service_role;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  to authenticated, service_role;
grant execute on function public.reopen_attempt(uuid, integer, text) to authenticated, service_role;
grant execute on function public.import_questions_batch(uuid, jsonb, text, text, text)
  to authenticated, service_role;
