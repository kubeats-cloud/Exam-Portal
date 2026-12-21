-- =============================================================================
-- 0007_grading_results.sql — Pass 4 (Grading + results)
--
-- grades, results, result_deliveries, schedule_analytics.
--
-- The governing idea (docs/BUILD-SPEC.md §11): a result EXISTS from the moment
-- grading finishes, but a candidate sees NOTHING until it is RELEASED. Before
-- release they have their receipt and nothing else — not a score, not a section
-- breakdown, not a per-item mark. That is enforced here, in RLS, not in the UI:
--
--   * `results_select_own` requires `released_at is not null` on the row itself.
--   * `grades_select_own` requires the attempt's result to be released.
--   * `authenticated` has NO insert/update/delete grant on either table. Grading
--     is written by the worker as service_role; release goes through an audited
--     SECURITY DEFINER function with an explicit authorisation check.
--
-- Answer keys stay exactly as confidential as Pass 1 made them. The grading
-- worker reads them through get_attempt_grading_inputs(), which is granted to
-- service_role ONLY and refuses an attempt that is not yet finalised. The
-- candidate's own answer review goes through get_attempt_review(), which is
-- gated on ownership AND release AND the exam opting in AND no sitting on the
-- schedule still being open — releasing a score early is fine, releasing a key
-- early is a leak.
--
-- Rules honoured (§1, §5, §13):
--   * No unqualified DELETE/UPDATE anywhere.
--   * Append-only audit_log on result generation and on every release.
--   * service_role only where RLS must be bypassed deliberately.
--
-- Rollback: supabase/migrations/rollback/0007_grading_results.down.sql
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Tables
-- -----------------------------------------------------------------------------

create table public.grades (
  attempt_item_id uuid primary key references public.attempt_items (id) on delete cascade,
  -- Denormalised so RLS and the analytics queries need one lookup, not two.
  attempt_id      uuid not null references public.attempts (id) on delete cascade,
  -- May be negative: negative marking is a real scheme.
  score           numeric(8, 3) not null,
  max_marks       numeric(8, 3) not null check (max_marks >= 0),
  -- True for an engine-graded objective item. Manual grading (essays) is a later
  -- phase; the column exists now so the queue can be added without a migration.
  auto            boolean not null default true,
  grader_id       uuid references public.profiles (id) on delete set null,
  -- lib/engine's trace: engine version, type, policy applied, answered/correct.
  rubric_jsonb    jsonb,
  graded_at       timestamptz not null default now(),
  -- A human mark must name a human; an auto mark must not.
  constraint grades_grader_shape check (
    (auto and grader_id is null) or (not auto and grader_id is not null)
  )
);
comment on table public.grades is
  'One mark per attempt item. Written by the grading worker from lib/engine; never by a candidate.';

create table public.results (
  attempt_id           uuid primary key references public.attempts (id) on delete cascade,
  -- Denormalised from the attempt: every RLS predicate and every analytics
  -- query starts from one of these, and a result outlives nothing it points at.
  schedule_id          uuid not null references public.schedules (id) on delete cascade,
  exam_version_id      uuid not null references public.exam_versions (id) on delete restrict,
  org_id               uuid not null references public.orgs (id) on delete cascade,
  user_id              uuid not null references public.profiles (id) on delete cascade,
  total                numeric(10, 3) not null,
  max_total            numeric(10, 3) not null check (max_total >= 0),
  -- The engine's per-section breakdown, verbatim.
  section_scores_jsonb jsonb not null default '[]'::jsonb,
  item_count           integer not null default 0 check (item_count >= 0),
  answered             integer not null default 0 check (answered >= 0),
  correct              integer not null default 0 check (correct >= 0),
  unanswered           integer not null default 0 check (unanswered >= 0),
  engine_version       text,
  -- The policy that applied when this result was generated, for the audit trail
  -- and so the release sweeper need not re-read settings_jsonb per row.
  release_policy       text not null default 'after_close'
                         check (release_policy in ('after_close', 'immediate', 'manual')),
  graded_at            timestamptz not null default now(),
  -- NULL means HELD. This single column is what a candidate's RLS turns on.
  released_at          timestamptz,
  released_by          uuid references public.profiles (id) on delete set null,
  updated_at           timestamptz not null default now()
);
comment on column public.results.released_at is
  'NULL = held. A candidate''s SELECT policy requires this to be set; before release they see the receipt only.';

/**
 * One delivery attempt per channel per result. The primary key IS the
 * idempotency guarantee: the email worker claims a row with ON CONFLICT DO
 * NOTHING before it sends, so a replayed job, a retried queue or a second worker
 * cannot email a candidate twice about the same result.
 */
create table public.result_deliveries (
  attempt_id          uuid not null references public.results (attempt_id) on delete cascade,
  channel             text not null default 'email' check (channel in ('email')),
  recipient           text not null check (length(btrim(recipient)) > 0 and length(recipient) <= 320),
  status              text not null default 'claimed'
                        check (status in ('claimed', 'sent', 'failed', 'skipped')),
  provider            text,
  provider_message_id text,
  attempts            integer not null default 0 check (attempts >= 0),
  last_error          text,
  claimed_at          timestamptz not null default now(),
  sent_at             timestamptz,
  updated_at          timestamptz not null default now(),
  primary key (attempt_id, channel)
);
comment on table public.result_deliveries is
  'Idempotency ledger for result delivery. A claimed row means "this student has been emailed, or is being".';

/**
 * Analytics are computed asynchronously by the worker and cached here. §11 is
 * explicit that they are "generated async, cached, paginated" — nothing in this
 * table is ever computed inside a request.
 */
create table public.schedule_analytics (
  schedule_id   uuid not null references public.schedules (id) on delete cascade,
  kind          text not null check (kind in ('score_distribution', 'item_difficulty')),
  org_id        uuid not null references public.orgs (id) on delete cascade,
  status        text not null default 'pending' check (status in ('pending', 'ready', 'failed')),
  payload_jsonb jsonb,
  -- How many graded results the cached payload was computed from. A change here
  -- is what makes a cached report stale.
  sample_size   integer not null default 0 check (sample_size >= 0),
  error         text,
  requested_at  timestamptz not null default now(),
  computed_at   timestamptz,
  primary key (schedule_id, kind)
);

-- -----------------------------------------------------------------------------
-- 2. Indexes
-- -----------------------------------------------------------------------------
create index grades_attempt_idx         on public.grades (attempt_id);
create index results_schedule_idx       on public.results (schedule_id);
create index results_user_idx           on public.results (user_id, graded_at desc);
create index results_org_idx            on public.results (org_id, graded_at desc);
-- The release sweeper and the email fan-out both look for exactly this.
create index results_unreleased_idx     on public.results (schedule_id)
  where released_at is null;
create index results_released_idx       on public.results (schedule_id, released_at)
  where released_at is not null;
create index result_deliveries_status_idx on public.result_deliveries (status, claimed_at);

-- -----------------------------------------------------------------------------
-- 3. Predicates
-- -----------------------------------------------------------------------------

/**
 * Is the caller the SYSTEM — the worker, a migration, the seed — rather than a
 * signed-in user?
 *
 * ## Why `current_user` cannot answer this
 *
 * Every guard of this shape written in Pass 3 and in the first draft of Pass 4
 * read `current_user not in ('service_role', 'postgres', ...)`. Inside a
 * SECURITY DEFINER function `current_user` is the function's OWNER, not the
 * caller — it is `postgres` for everybody — so those checks passed for anyone
 * who could reach the function, and they were enforcing nothing at all. Found
 * when a Pass 4 test asserted that a signed-in examiner is refused the grading
 * inputs (and the answer keys in them) and the call succeeded.
 *
 * `request.jwt.claims` is the signal that survives the definer boundary:
 * PostgREST sets it per request from the caller's key, so it still says `anon`,
 * `authenticated` or `service_role` inside here. A direct superuser connection
 * (psql, a migration, the seed) has no PostgREST context at all, and is
 * identified by `session_user` — which, unlike `current_user`, is the original
 * session role even inside a definer function.
 */
create or replace function app.is_system_caller()
returns boolean
language sql
stable
set search_path = ''
as $fn$
  select
    coalesce(
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role',
      ''
    ) = 'service_role'
    or (
      nullif(current_setting('request.jwt.claims', true), '') is null
      and session_user in ('postgres', 'supabase_admin')
    );
$fn$;

revoke all on function app.is_system_caller() from public;
grant execute on function app.is_system_caller() to authenticated, service_role;

/** True once this attempt's result has been released to its candidate. */
create or replace function app.result_is_released(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.results r
    where r.attempt_id = p_attempt_id and r.released_at is not null
  );
$fn$;

/** Staff who may read results and analytics: delivery staff plus analysts and graders. */
create or replace function app.is_results_staff()
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select app.has_role(
    array['super_admin', 'org_admin', 'examiner', 'reviewer', 'invigilator', 'grader', 'analyst'],
    'org', null
  );
$fn$;

/** Staff who may RELEASE results — a publishing act, not a viewing one. */
create or replace function app.can_release_results(p_schedule_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1
    from public.schedules s
    join public.exam_versions ev on ev.id = s.exam_version_id
    where s.id = p_schedule_id
      and s.org_id = app.current_org_id()
      -- The exam's owner or an org admin. A reviewer or invigilator may watch a
      -- sitting but must not decide when a cohort learns its marks.
      and app.can_access_exam(ev.exam_id)
  );
$fn$;

/**
 * May this staff member read one attempt's per-item marks?
 *
 * Deliberately NOT `app.can_watch_attempt()`, which is Pass 3's delivery-staff
 * predicate. `grader` and `analyst` can read `results` (org-scoped, via
 * `app.is_results_staff()`) but are not delivery staff, so reusing the Pass 3
 * predicate here would have given them a total with no way to see the marks it
 * is made of — incoherent for a grader, whose whole job is the per-item mark.
 */
create or replace function app.can_read_grades(p_attempt_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $fn$
  select exists (
    select 1 from public.attempts a
    where a.id = p_attempt_id
      and a.org_id = app.current_org_id()
      and app.is_results_staff()
  );
$fn$;

/** How many attempts on this schedule are still sitting. Gates the answer review. */
create or replace function app.live_attempts_on_schedule(p_schedule_id uuid)
returns integer
language sql
stable
security definer
set search_path = ''
as $fn$
  select count(*)::integer
  from public.attempts a
  where a.schedule_id = p_schedule_id
    and a.status in ('PRECREATED', 'IN_PROGRESS');
$fn$;

revoke all on function app.can_read_grades(uuid)          from public;
grant execute on function app.can_read_grades(uuid)       to authenticated, service_role;

revoke all on function app.result_is_released(uuid)        from public;
revoke all on function app.is_results_staff()              from public;
revoke all on function app.can_release_results(uuid)       from public;
revoke all on function app.live_attempts_on_schedule(uuid) from public;
grant execute on function app.result_is_released(uuid)        to authenticated, service_role;
grant execute on function app.is_results_staff()              to authenticated, service_role;
grant execute on function app.can_release_results(uuid)       to authenticated, service_role;
grant execute on function app.live_attempts_on_schedule(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 4. Triggers
-- -----------------------------------------------------------------------------
create trigger results_set_updated_at
  before update on public.results
  for each row execute function app.set_updated_at();

create trigger result_deliveries_set_updated_at
  before update on public.result_deliveries
  for each row execute function app.set_updated_at();

/**
 * A result is only ever written for a FINALISED attempt.
 *
 * Grading reads answers; answers are only final once the attempt is. Enforced in
 * the database as well as in the worker, and for service_role too, because a
 * result for a live attempt would be a score for an exam still in progress.
 */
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

  if v_status not in ('SUBMITTED', 'AUTO_SUBMITTED') then
    raise exception
      'cannot record a grade or result for an attempt that is not submitted (status %)', v_status
      using errcode = '42501';
  end if;

  return new;
end;
$fn$;

create trigger grades_require_finalised
  before insert or update on public.grades
  for each row execute function app.assert_attempt_finalised();

create trigger results_require_finalised
  before insert or update on public.results
  for each row execute function app.assert_attempt_finalised();

/**
 * Release is one-way.
 *
 * Un-releasing a result would mean telling a cohort their marks and then taking
 * them back, which is not a state this system models. A correction is a re-mark
 * (a new `grades` row and a recomputed `results` row), not a retraction of
 * visibility. Rejected for service_role too.
 */
create or replace function app.reject_unrelease()
returns trigger
language plpgsql
set search_path = ''
as $fn$
begin
  if old.released_at is not null and new.released_at is null then
    raise exception 'a released result cannot be un-released; issue a re-mark instead'
      using errcode = '42501';
  end if;
  return new;
end;
$fn$;

create trigger results_no_unrelease
  before update on public.results
  for each row execute function app.reject_unrelease();

-- -----------------------------------------------------------------------------
-- 5. Grants
--
--    `authenticated` READS these tables (filtered by RLS) and writes none of
--    them. Grading is the system's job; release goes through release_results().
-- -----------------------------------------------------------------------------
revoke all on public.grades             from anon, authenticated;
revoke all on public.results            from anon, authenticated;
revoke all on public.result_deliveries  from anon, authenticated;
revoke all on public.schedule_analytics from anon, authenticated;

grant select on public.grades             to authenticated;
grant select on public.results            to authenticated;
grant select on public.schedule_analytics to authenticated;
-- A delivery ledger is operational data: staff read it through the API, a
-- candidate has no business with it at all.

-- `service_role` stated explicitly rather than left to Supabase's
-- `alter default privileges … grant all on tables`, which does not apply when
-- these files are applied by hand in the hosted SQL Editor. The grading job
-- upserts `grades`/`results`, the analytics job writes `schedule_analytics`
-- (its absence is the "permission denied for table schedule_analytics" a hosted
-- worker reported), and `result_deliveries` is the email idempotency claim. See
-- migration 0021.
grant select, insert, update          on public.grades             to service_role;
grant select, insert, update          on public.results            to service_role;
grant select, insert, update, delete  on public.result_deliveries  to service_role;
grant select, insert, update, delete  on public.schedule_analytics to service_role;

-- Nobody deletes a mark. A correction is a new mark, not an erasure.
revoke delete on public.grades  from authenticated, service_role;
revoke delete on public.results from authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. Row Level Security
-- -----------------------------------------------------------------------------
alter table public.grades             enable row level security;
alter table public.results            enable row level security;
alter table public.result_deliveries  enable row level security;
alter table public.schedule_analytics enable row level security;

-- results: a candidate sees their own ONLY once released.
--
-- `released_at` is read from the row itself rather than through a function, for
-- the Pass 2 reason: a STABLE function re-querying this same table would not see
-- a row an INSERT … RETURNING had just made. Here it also keeps the whole gate
-- visible in the policy, which is the point.
create policy results_select_own on public.results
  for select to authenticated
  using (user_id = (select auth.uid()) and released_at is not null);

create policy results_select_staff on public.results
  for select to authenticated
  using (org_id = app.current_org_id() and app.is_results_staff());

-- grades: per-item marks are part of the result, so they follow its release.
create policy grades_select_own on public.grades
  for select to authenticated
  using (app.owns_attempt(attempt_id) and app.result_is_released(attempt_id));

create policy grades_select_staff on public.grades
  for select to authenticated
  using (app.can_read_grades(attempt_id));

-- result_deliveries: no policy for `authenticated` at all, so even with a grant
-- it would return nothing. service_role is the only reader and writer.

-- schedule_analytics: staff only, within their own org.
create policy schedule_analytics_select_staff on public.schedule_analytics
  for select to authenticated
  using (org_id = app.current_org_id() and app.is_results_staff());

-- -----------------------------------------------------------------------------
-- 7. get_attempt_grading_inputs — the worker's read of the answer keys
--
--    The ONLY path by which the grading worker sees a key, and it is granted to
--    service_role alone — no `authenticated` grant, so a signed-in user cannot
--    call it at all. It also refuses an attempt that is not finalised: a key for
--    a live attempt is never needed and must never be returned.
--
--    Pass 1's guarantee is untouched. The column still has no SELECT grant for
--    `authenticated`; this function is SECURITY DEFINER and narrow.
-- -----------------------------------------------------------------------------
create or replace function public.get_attempt_grading_inputs(p_attempt_id uuid)
returns table (
  attempt_item_id       uuid,
  -- `position` is reserved in a RETURNS TABLE column list.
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
  response_value        jsonb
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
    raise exception 'grading inputs are available to the grading worker only'
      using errcode = '42501';
  end if;

  select a.status into v_status from public.attempts a where a.id = p_attempt_id;

  if v_status is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_status not in ('SUBMITTED', 'AUTO_SUBMITTED') then
    raise exception 'this attempt has not been submitted, so it cannot be graded (status %)', v_status
      using errcode = '42501';
  end if;

  return query
  select
    ai.id,
    ai.position,
    ai.section_id,
    s.ord,
    s.title,
    coalesce(s.scoring_policy_jsonb, '{}'::jsonb),
    ai.question_version_id,
    qv.type,
    qv.payload_jsonb,
    qv.answer_key_jsonb,
    ai.max_marks,
    qv.negative_marks,
    r.value_jsonb
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.sections s on s.id = ai.section_id
  left join public.responses r on r.attempt_item_id = ai.id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

revoke all on function public.get_attempt_grading_inputs(uuid) from public;
grant execute on function public.get_attempt_grading_inputs(uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 8. apply_attempt_grade — grades + result in ONE transaction, idempotently
--
--    The worker computes every mark with lib/engine, then hands the whole lot
--    over here. Writing them row by row from Node would leave a half-graded
--    attempt visible if the process died mid-batch.
--
--    Idempotent by primary key: re-running the grading job recomputes the same
--    marks and overwrites them with themselves. Nothing is double-counted,
--    because nothing is accumulated — the result row is the total, not a running
--    sum.
-- -----------------------------------------------------------------------------
create or replace function public.apply_attempt_grade(
  p_attempt_id     uuid,
  p_items          jsonb,
  p_result         jsonb,
  p_release_policy text default 'after_close',
  p_release        boolean default false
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

  if v_attempt.status not in ('SUBMITTED', 'AUTO_SUBMITTED') then
    raise exception 'this attempt has not been submitted (status %)', v_attempt.status
      using errcode = '42501';
  end if;

  select r.released_at into v_was from public.results r where r.attempt_id = p_attempt_id;
  v_regraded := found;

  -- Marks. One statement for the whole paper; the conflict target is the item,
  -- so a re-grade replaces rather than appends.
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
         auto         = excluded.auto,
         rubric_jsonb = excluded.rubric_jsonb,
         graded_at    = excluded.graded_at,
         grader_id    = null;

  get diagnostics v_items = row_count;

  -- The result. `released_at` is preserved on a re-grade: a released result
  -- stays released, and the no-unrelease trigger would reject anything else.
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
         -- Keep an existing release; apply a new one if asked.
         released_at          = coalesce(public.results.released_at, excluded.released_at)
  returning released_at into v_released;

  -- Audited as the system: actor_id null, which the append-only trail allows.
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
    'total', (p_result ->> 'total')::numeric,
    'released', v_released is not null,
    'releasedAt', v_released,
    'regraded', v_regraded,
    'gradedAt', v_now
  );
end;
$fn$;

revoke all on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean) from public;
grant execute on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean) to service_role;

-- -----------------------------------------------------------------------------
-- 9. release_schedule_results — the staff action (§12) and the worker's auto-release
--
--    SECURITY DEFINER with an explicit authorisation check, like start_attempt:
--    `authenticated` has no UPDATE grant on results at all, so this is the only
--    way a release can happen. A signed-in caller must be able to change the
--    exam ('manual' trigger); the worker calls it as service_role with an
--    automatic trigger.
-- -----------------------------------------------------------------------------
create or replace function public.release_schedule_results(
  p_schedule_id uuid,
  p_trigger     text default 'manual'
)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_schedule public.schedules%rowtype;
  v_now      timestamptz := now();
  v_count    integer := 0;
  v_total    integer := 0;
begin
  if p_trigger not in ('manual', 'window_close', 'grading') then
    raise exception 'unknown release trigger "%"', p_trigger using errcode = '22023';
  end if;

  select * into v_schedule from public.schedules s where s.id = p_schedule_id;
  if v_schedule.id is null then
    raise exception 'schedule not found' using errcode = 'P0002';
  end if;

  if v_actor is not null then
    if p_trigger <> 'manual' then
      raise exception 'only the system may release for trigger "%"', p_trigger using errcode = '42501';
    end if;
    if not app.can_release_results(p_schedule_id) then
      raise exception 'your roles do not permit releasing results for this exam'
        using errcode = '42501';
    end if;
  elsif not app.is_system_caller() then
    raise exception 'release_schedule_results requires a session or the service role'
      using errcode = '42501';
  end if;

  -- An automatic release must not run before the window actually closes; the
  -- delayed job can fire a moment early. A manual release is the override and is
  -- deliberately allowed at any time.
  if p_trigger = 'window_close' and v_now < v_schedule.closes_at then
    return jsonb_build_object(
      'scheduleId', p_schedule_id,
      'released', 0,
      'skipped', 'window_not_closed_yet',
      'serverNow', v_now
    );
  end if;

  -- Qualified, and only the held rows: already-released results keep their
  -- original timestamp, so "when did this cohort learn its marks" stays true.
  update public.results r
     set released_at = v_now,
         released_by = v_actor
   where r.schedule_id = p_schedule_id
     and r.released_at is null;

  get diagnostics v_count = row_count;

  select count(*)::integer into v_total
  from public.results r where r.schedule_id = p_schedule_id;

  -- Audit the action itself, not only the rows it moved: a release that found
  -- nothing to do is still a staff decision worth recording.
  insert into public.audit_log (actor_id, org_id, action, entity, entity_id, after_jsonb)
  values (
    v_actor, v_schedule.org_id, 'result.release', 'schedule', p_schedule_id,
    jsonb_build_object(
      'trigger', p_trigger,
      'released', v_count,
      'resultsOnSchedule', v_total,
      'releasedAt', v_now
    )
  );

  return jsonb_build_object(
    'scheduleId', p_schedule_id,
    'released', v_count,
    'resultsOnSchedule', v_total,
    'releasedAt', v_now,
    'trigger', p_trigger,
    'serverNow', v_now
  );
end;
$fn$;

revoke all on function public.release_schedule_results(uuid, text) from public;
grant execute on function public.release_schedule_results(uuid, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 10. due_result_releases — the auto-release safety net
--
--     Beside the delayed BullMQ job, exactly as auto-submit has a sweeper: an
--     exam must not depend on a queue surviving. 'manual' schedules are never
--     picked up; everything else is released once its window has closed.
-- -----------------------------------------------------------------------------
create or replace function public.due_result_releases(p_limit integer default 100)
returns table (schedule_id uuid, closes_at timestamptz, held integer)
language sql
stable
security definer
set search_path = ''
as $fn$
  select
    s.id,
    s.closes_at,
    count(r.attempt_id)::integer
  from public.schedules s
  join public.exam_versions ev on ev.id = s.exam_version_id
  join public.results r on r.schedule_id = s.id and r.released_at is null
  where now() >= s.closes_at
    and coalesce(ev.settings_jsonb -> 'feedback' ->> 'releasePolicy', 'after_close')
          not in ('manual')
  group by s.id, s.closes_at
  order by s.closes_at
  limit least(greatest(p_limit, 1), 1000);
$fn$;

revoke all on function public.due_result_releases(integer) from public;
grant execute on function public.due_result_releases(integer) to service_role;

-- -----------------------------------------------------------------------------
-- 11. Email delivery — claim, then send
--
--     claim_result_email() is the idempotency gate. It INSERTs the ledger row
--     with ON CONFLICT DO NOTHING and reports whether this caller won. Only the
--     winner sends. A replayed job, a duplicated queue entry or a second worker
--     all lose the race and send nothing.
-- -----------------------------------------------------------------------------
create or replace function public.pending_result_emails(p_limit integer default 200)
returns table (
  attempt_id  uuid,
  schedule_id uuid,
  user_id     uuid,
  released_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $fn$
  select r.attempt_id, r.schedule_id, r.user_id, r.released_at
  from public.results r
  left join public.result_deliveries d
    on d.attempt_id = r.attempt_id and d.channel = 'email'
  where r.released_at is not null
    and d.attempt_id is null
  order by r.released_at
  limit least(greatest(p_limit, 1), 2000);
$fn$;

create or replace function public.claim_result_email(
  p_attempt_id uuid,
  p_recipient  text
)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_claimed boolean := false;
begin
  if not app.is_system_caller() then
    raise exception 'result delivery is handled by the worker only' using errcode = '42501';
  end if;

  if not exists (
    select 1 from public.results r
    where r.attempt_id = p_attempt_id and r.released_at is not null
  ) then
    raise exception 'that result is not released, so it cannot be emailed'
      using errcode = '42501';
  end if;

  insert into public.result_deliveries (attempt_id, channel, recipient, status, attempts)
  values (p_attempt_id, 'email', p_recipient, 'claimed', 1)
  on conflict (attempt_id, channel) do nothing;

  v_claimed := found;
  return v_claimed;
end;
$fn$;

create or replace function public.mark_result_email(
  p_attempt_id uuid,
  p_status     text,
  p_provider   text default null,
  p_message_id text default null,
  p_error      text default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
begin
  if not app.is_system_caller() then
    raise exception 'result delivery is handled by the worker only' using errcode = '42501';
  end if;

  if p_status not in ('sent', 'failed', 'skipped') then
    raise exception 'unknown delivery status "%"', p_status using errcode = '22023';
  end if;

  -- Qualified on the composite primary key.
  update public.result_deliveries d
     set status              = p_status,
         provider            = coalesce(p_provider, d.provider),
         provider_message_id = coalesce(p_message_id, d.provider_message_id),
         last_error          = p_error,
         sent_at             = case when p_status = 'sent' then now() else d.sent_at end
   where d.attempt_id = p_attempt_id
     and d.channel = 'email';
end;
$fn$;

/**
 * Releases a claim so a failed send can be retried.
 *
 * Deliberately separate and deliberately narrow: it only ever removes a row that
 * FAILED. A 'sent' claim is permanent — that is the whole guarantee — and
 * nothing here can clear one.
 */
create or replace function public.release_failed_result_email(p_attempt_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_deleted integer := 0;
begin
  if not app.is_system_caller() then
    raise exception 'result delivery is handled by the worker only' using errcode = '42501';
  end if;

  delete from public.result_deliveries d
   where d.attempt_id = p_attempt_id
     and d.channel = 'email'
     and d.status = 'failed';

  get diagnostics v_deleted = row_count;
  return v_deleted > 0;
end;
$fn$;

revoke all on function public.pending_result_emails(integer) from public;
revoke all on function public.claim_result_email(uuid, text) from public;
revoke all on function public.mark_result_email(uuid, text, text, text, text) from public;
revoke all on function public.release_failed_result_email(uuid) from public;
grant execute on function public.pending_result_emails(integer)                 to service_role;
grant execute on function public.claim_result_email(uuid, text)                 to service_role;
grant execute on function public.mark_result_email(uuid, text, text, text, text) to service_role;
grant execute on function public.release_failed_result_email(uuid)              to service_role;

-- -----------------------------------------------------------------------------
-- 12. get_my_results — the portal list
--
--     A candidate cannot read `exams` or `exam_versions` (Pass 2 restricts both
--     to staff), so RLS alone cannot produce a list that says which exam a
--     result belongs to. This is that narrow window: own results only, released
--     only, plus the exam title and the window it was sat in.
-- -----------------------------------------------------------------------------
create or replace function public.get_my_results()
returns table (
  attempt_id           uuid,
  schedule_id          uuid,
  exam_title           text,
  session_name         text,
  timezone             text,
  opens_at             timestamptz,
  closes_at            timestamptz,
  submitted_at         timestamptz,
  total                numeric,
  max_total            numeric,
  section_scores_jsonb jsonb,
  item_count           integer,
  answered             integer,
  correct              integer,
  unanswered           integer,
  released_at          timestamptz,
  show_score           boolean,
  show_breakdown       boolean,
  show_correct_answers boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
begin
  if v_actor is null then
    raise exception 'get_my_results requires an authenticated session' using errcode = '42501';
  end if;

  return query
  select
    r.attempt_id,
    r.schedule_id,
    e.title,
    s.name,
    s.timezone,
    s.opens_at,
    s.closes_at,
    a.submitted_at,
    r.total,
    r.max_total,
    r.section_scores_jsonb,
    r.item_count,
    r.answered,
    r.correct,
    r.unanswered,
    r.released_at,
    coalesce((ev.settings_jsonb -> 'feedback' ->> 'showScore')::boolean, true),
    coalesce((ev.settings_jsonb -> 'feedback' ->> 'showSectionBreakdown')::boolean, true),
    -- The answer-review gate, decided here rather than trusted from the client:
    -- the exam must opt in AND no sitting may still be open.
    (
      coalesce((ev.settings_jsonb -> 'feedback' ->> 'showCorrectAnswers')::boolean, false)
      and (now() >= s.closes_at or app.live_attempts_on_schedule(s.id) = 0)
    )
  from public.results r
  join public.attempts a      on a.id = r.attempt_id
  join public.schedules s     on s.id = r.schedule_id
  join public.exam_versions ev on ev.id = r.exam_version_id
  join public.exams e         on e.id = ev.exam_id
  where r.user_id = v_actor
    -- Held results are invisible, exactly as they are through RLS.
    and r.released_at is not null
  order by a.submitted_at desc nulls last;
end;
$fn$;

revoke all on function public.get_my_results() from public;
grant execute on function public.get_my_results() to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 13. get_attempt_review — the candidate's own paper, with the answers
--
--     The one path on which a candidate ever sees an answer key, and it is gated
--     four ways:
--       1. an authenticated session that OWNS the attempt (or delivery staff);
--       2. the result is RELEASED;
--       3. the exam opted in (`feedback.showCorrectAnswers`);
--       4. no sitting on the schedule is still open — the window has closed, or
--          every attempt on it is finalised.
--
--     (4) is the one that is easy to forget. Under an 'immediate' policy a
--     candidate who finishes early would otherwise be handed the key while the
--     rest of the lab is still working. Releasing a SCORE early is a choice;
--     releasing a KEY early is a leak.
-- -----------------------------------------------------------------------------
create or replace function public.get_attempt_review(p_attempt_id uuid)
returns table (
  attempt_item_id     uuid,
  item_position       integer,
  section_id          uuid,
  section_title       text,
  question_version_id uuid,
  type                text,
  stem_rich           text,
  payload_jsonb       jsonb,
  option_order        integer[],
  max_marks           numeric,
  score               numeric,
  response_value      jsonb,
  answer_key          jsonb,
  rubric_jsonb        jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_attempt  public.attempts%rowtype;
  v_released timestamptz;
  v_allowed  boolean;
begin
  if v_actor is null then
    raise exception 'get_attempt_review requires an authenticated session' using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_attempt.user_id <> v_actor and not app.can_watch_attempt(p_attempt_id) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  select r.released_at into v_released
  from public.results r where r.attempt_id = p_attempt_id;

  if v_released is null then
    raise exception 'this result has not been released yet' using errcode = '42501';
  end if;

  select
    coalesce((ev.settings_jsonb -> 'feedback' ->> 'showCorrectAnswers')::boolean, false)
    and (now() >= s.closes_at or app.live_attempts_on_schedule(s.id) = 0)
  into v_allowed
  from public.exam_versions ev
  join public.schedules s on s.id = v_attempt.schedule_id
  where ev.id = v_attempt.exam_version_id;

  -- Staff with delivery reach see the review regardless of the candidate toggle;
  -- that toggle is about what the CANDIDATE may see, not about hiding a paper
  -- from the people running the exam.
  if not coalesce(v_allowed, false) and v_attempt.user_id = v_actor then
    raise exception 'answer review is not available for this exam'
      using errcode = '42501';
  end if;

  return query
  select
    ai.id,
    ai.position,
    ai.section_id,
    sec.title,
    ai.question_version_id,
    qv.type,
    qv.stem_rich,
    qv.payload_jsonb,
    ai.option_order,
    ai.max_marks,
    g.score,
    r.value_jsonb,
    qv.answer_key_jsonb,
    g.rubric_jsonb
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.sections sec on sec.id = ai.section_id
  left join public.responses r on r.attempt_item_id = ai.id
  left join public.grades g on g.attempt_item_id = ai.id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

revoke all on function public.get_attempt_review(uuid) from public;
grant execute on function public.get_attempt_review(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 14. Analytics cache plumbing — written by the worker, read by staff via RLS
-- -----------------------------------------------------------------------------
create or replace function public.upsert_schedule_analytics(
  p_schedule_id uuid,
  p_kind        text,
  p_status      text,
  p_payload     jsonb default null,
  p_sample_size integer default 0,
  p_error       text default null
)
returns void
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_org uuid;
begin
  if not app.is_system_caller() then
    raise exception 'analytics are computed by the worker only' using errcode = '42501';
  end if;

  if p_kind not in ('score_distribution', 'item_difficulty') then
    raise exception 'unknown analytics kind "%"', p_kind using errcode = '22023';
  end if;
  if p_status not in ('pending', 'ready', 'failed') then
    raise exception 'unknown analytics status "%"', p_status using errcode = '22023';
  end if;

  select s.org_id into v_org from public.schedules s where s.id = p_schedule_id;
  if v_org is null then
    raise exception 'schedule not found' using errcode = 'P0002';
  end if;

  insert into public.schedule_analytics (
    schedule_id, kind, org_id, status, payload_jsonb, sample_size, error, requested_at, computed_at
  )
  values (
    p_schedule_id, p_kind, v_org, p_status, p_payload, coalesce(p_sample_size, 0), p_error,
    now(), case when p_status = 'ready' then now() else null end
  )
  on conflict (schedule_id, kind) do update
     set status        = excluded.status,
         payload_jsonb = coalesce(excluded.payload_jsonb, public.schedule_analytics.payload_jsonb),
         sample_size   = excluded.sample_size,
         error         = excluded.error,
         computed_at   = case when excluded.status = 'ready'
                              then excluded.computed_at
                              else public.schedule_analytics.computed_at end;
end;
$fn$;

revoke all on function public.upsert_schedule_analytics(uuid, text, text, jsonb, integer, text) from public;
grant execute on function public.upsert_schedule_analytics(uuid, text, text, jsonb, integer, text)
  to service_role;

/**
 * Marks a staff request for analytics as pending, so the UI can say "computing"
 * rather than "none". SECURITY INVOKER would need an INSERT grant on the cache;
 * DEFINER with an explicit reach check keeps the table read-only to staff.
 */
create or replace function public.request_schedule_analytics(p_schedule_id uuid)
returns jsonb
language plpgsql
volatile
security definer
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
  v_org   uuid;
  v_kind  text;
begin
  if v_actor is null then
    raise exception 'request_schedule_analytics requires an authenticated session'
      using errcode = '42501';
  end if;

  select s.org_id into v_org from public.schedules s where s.id = p_schedule_id;
  if v_org is null then
    raise exception 'schedule not found' using errcode = 'P0002';
  end if;

  if v_org <> app.current_org_id() or not app.is_results_staff() then
    raise exception 'your roles do not permit analytics for this exam' using errcode = '42501';
  end if;

  foreach v_kind in array array['score_distribution', 'item_difficulty'] loop
    insert into public.schedule_analytics (schedule_id, kind, org_id, status, requested_at)
    values (p_schedule_id, v_kind, v_org, 'pending', now())
    on conflict (schedule_id, kind) do update
       set requested_at = now(),
           status = case when public.schedule_analytics.status = 'ready' then 'ready' else 'pending' end;
  end loop;

  return jsonb_build_object('scheduleId', p_schedule_id, 'requested', true, 'serverNow', now());
end;
$fn$;

revoke all on function public.request_schedule_analytics(uuid) from public;
grant execute on function public.request_schedule_analytics(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 15. get_attempt_result_summary — what the receipt asks
--
--     The receipt needs one answer: "is my result out, and if so what is it?"
--     A candidate can read their own attempt through RLS but NOT the exam
--     version, so "when should I expect it?" is not derivable client-side. This
--     returns both, in one round trip, and returns no score whatsoever while the
--     result is held — the held shape has no score field at all, rather than a
--     score the client is trusted to hide.
-- -----------------------------------------------------------------------------
create or replace function public.get_attempt_result_summary(p_attempt_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor    uuid := (select auth.uid());
  v_attempt  public.attempts%rowtype;
  v_result   public.results%rowtype;
  v_schedule public.schedules%rowtype;
  v_settings jsonb;
  v_policy   text;
  v_expected timestamptz;
  v_title    text;
  v_review   boolean;
begin
  if v_actor is null then
    raise exception 'get_attempt_result_summary requires an authenticated session'
      using errcode = '42501';
  end if;

  select * into v_attempt from public.attempts a where a.id = p_attempt_id;
  if v_attempt.id is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_attempt.user_id <> v_actor and not app.can_watch_attempt(p_attempt_id) then
    raise exception 'this attempt belongs to another candidate' using errcode = '42501';
  end if;

  select * into v_schedule from public.schedules s where s.id = v_attempt.schedule_id;

  select ev.settings_jsonb, e.title
    into v_settings, v_title
  from public.exam_versions ev
  join public.exams e on e.id = ev.exam_id
  where ev.id = v_attempt.exam_version_id;

  v_policy := coalesce(v_settings -> 'feedback' ->> 'releasePolicy', 'after_close');
  -- Accept the spec's alternative spellings here too, so a settings blob written
  -- with either vocabulary behaves identically.
  v_policy := case v_policy
                when 'hold_until_close' then 'after_close'
                when 'on_close' then 'after_close'
                when 'instant' then 'immediate'
                else v_policy
              end;

  select * into v_result from public.results r where r.attempt_id = p_attempt_id;

  if v_result.attempt_id is null or v_result.released_at is null then
    -- HELD. No score, no breakdown, no counts — not even a hidden one.
    v_expected := case when v_policy = 'after_close' then v_schedule.closes_at else null end;

    return jsonb_build_object(
      'attemptId', p_attempt_id,
      'scheduleId', v_attempt.schedule_id,
      'released', false,
      'status', v_attempt.status,
      'submittedAt', v_attempt.submitted_at,
      'examTitle', v_title,
      'sessionName', v_schedule.name,
      'timezone', v_schedule.timezone,
      'releasePolicy', v_policy,
      'expectedAt', v_expected,
      'serverNow', now()
    );
  end if;

  v_review :=
    coalesce((v_settings -> 'feedback' ->> 'showCorrectAnswers')::boolean, false)
    and (now() >= v_schedule.closes_at or app.live_attempts_on_schedule(v_schedule.id) = 0);

  return jsonb_build_object(
    'attemptId', p_attempt_id,
    'scheduleId', v_attempt.schedule_id,
    'released', true,
    'status', v_attempt.status,
    'submittedAt', v_attempt.submitted_at,
    'examTitle', v_title,
    'sessionName', v_schedule.name,
    'timezone', v_schedule.timezone,
    'releasePolicy', v_policy,
    'releasedAt', v_result.released_at,
    'showScore', coalesce((v_settings -> 'feedback' ->> 'showScore')::boolean, true),
    'showSectionBreakdown',
      coalesce((v_settings -> 'feedback' ->> 'showSectionBreakdown')::boolean, true),
    'canReviewAnswers', v_review,
    'total', v_result.total,
    'maxTotal', v_result.max_total,
    'sections', v_result.section_scores_jsonb,
    'itemCount', v_result.item_count,
    'answered', v_result.answered,
    'correct', v_result.correct,
    'unanswered', v_result.unanswered,
    'serverNow', now()
  );
end;
$fn$;

revoke all on function public.get_attempt_result_summary(uuid) from public;
grant execute on function public.get_attempt_result_summary(uuid) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 16. schedule_delivery_stats — how the result emails went
--
--     `result_deliveries` has no policy for `authenticated` at all: a delivery
--     ledger names every candidate on a schedule and must not be readable row by
--     row by anyone but the worker. Staff get the AGGREGATE, through here.
-- -----------------------------------------------------------------------------
create or replace function public.schedule_delivery_stats(p_schedule_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $fn$
declare
  v_actor uuid := (select auth.uid());
  v_org   uuid;
  v_stats jsonb;
begin
  if v_actor is null then
    raise exception 'schedule_delivery_stats requires an authenticated session'
      using errcode = '42501';
  end if;

  select s.org_id into v_org from public.schedules s where s.id = p_schedule_id;
  if v_org is null then
    raise exception 'schedule not found' using errcode = 'P0002';
  end if;

  if v_org <> app.current_org_id() or not app.is_results_staff() then
    raise exception 'your roles do not permit reading delivery status for this exam'
      using errcode = '42501';
  end if;

  select jsonb_build_object(
    'sent',    count(*) filter (where d.status = 'sent'),
    'failed',  count(*) filter (where d.status = 'failed'),
    'claimed', count(*) filter (where d.status = 'claimed'),
    'skipped', count(*) filter (where d.status = 'skipped'),
    'total',   count(*)
  )
  into v_stats
  from public.result_deliveries d
  join public.results r on r.attempt_id = d.attempt_id
  where r.schedule_id = p_schedule_id;

  return coalesce(
    v_stats,
    jsonb_build_object('sent', 0, 'failed', 0, 'claimed', 0, 'skipped', 0, 'total', 0)
  );
end;
$fn$;

revoke all on function public.schedule_delivery_stats(uuid) from public;
grant execute on function public.schedule_delivery_stats(uuid) to authenticated, service_role;

-- =============================================================================
-- 17. GRANT HARDENING — and a Pass 3 carry-over fix
--
-- `revoke all on function … from public` does NOT make a function worker-only
-- on Supabase. The stack ships
--
--   alter default privileges in schema public
--     grant all on functions to postgres, anon, authenticated, service_role;
--
-- so every function created in `public` is granted to anon and authenticated
-- the moment it exists, by name. Revoking from the PUBLIC pseudo-role leaves
-- those named grants untouched, and `grant execute … to service_role` adds
-- nothing because the role already had it.
--
-- Every "service_role only" grant written in Pass 3 and in the first draft of
-- this migration was therefore decorative. Combined with the `current_user`
-- problem described at app.is_system_caller(), that left two real holes:
--
--   * `public.get_attempt_grading_inputs()` — and the ANSWER KEYS it returns —
--     was callable by any signed-in user. Found by the Pass 4 test that asserts
--     an examiner is refused it.
--   * `public.finalize_attempt()` and `public.due_attempts()` (Pass 3) were
--     callable by ANON. With no `auth.uid()` the ownership branch is skipped and
--     the inert `current_user` check passed, so an unauthenticated caller could
--     submit somebody else's exam.
--
-- The fix is the grants themselves. Nothing in `public` should be reachable by
-- `anon`: every RPC in this system requires either a session or the service
-- role, and anonymous callers have no business with any of them.
-- =============================================================================

-- --- (a) Worker-only: neither anon nor authenticated may call these at all. ---
revoke all on function public.get_attempt_grading_inputs(uuid)                  from anon, authenticated;
revoke all on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean) from anon, authenticated;
revoke all on function public.due_result_releases(integer)                      from anon, authenticated;
revoke all on function public.pending_result_emails(integer)                    from anon, authenticated;
revoke all on function public.claim_result_email(uuid, text)                    from anon, authenticated;
revoke all on function public.mark_result_email(uuid, text, text, text, text)   from anon, authenticated;
revoke all on function public.release_failed_result_email(uuid)                 from anon, authenticated;
revoke all on function public.upsert_schedule_analytics(uuid, text, text, jsonb, integer, text)
  from anon, authenticated;

-- Pass 3 carry-over: the auto-submit sweeper's view of every overdue attempt
-- across every org was readable by any signed-in candidate.
revoke all on function public.due_attempts(integer) from anon, authenticated;

-- --- (b) Session-only: anon may not call any RPC in this system. -------------
revoke all on function public.release_schedule_results(uuid, text)   from anon;
revoke all on function public.get_my_results()                       from anon;
revoke all on function public.get_attempt_review(uuid)               from anon;
revoke all on function public.get_attempt_result_summary(uuid)       from anon;
revoke all on function public.request_schedule_analytics(uuid)       from anon;
revoke all on function public.schedule_delivery_stats(uuid)          from anon;

-- Pass 3 carry-over. finalize_attempt is the serious one: without a session its
-- ownership check is skipped by design (that is how the worker auto-submits),
-- so anon's named grant meant anyone on the internet could submit a candidate's
-- exam mid-sitting. The revoke is the whole fix — with anon gone, the only
-- callers left without an `auth.uid()` are the service role and a superuser,
-- which is exactly who that branch is for.
revoke all on function public.finalize_attempt(uuid, text)           from anon;
revoke all on function public.start_attempt(uuid, integer)           from anon;
revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean)
  from anon;
revoke all on function public.get_attempt_questions(uuid)            from anon;

-- Pass 1 / Pass 2 carry-overs. These all require an `auth.uid()` and so already
-- failed closed for anon, but a function that can never succeed should not be
-- callable either — an anonymous caller should get "permission denied", not an
-- application error that confirms the function exists.
revoke all on function public.get_answer_key(uuid)                   from anon;
revoke all on function public.record_audit_event(text, text, uuid, jsonb, jsonb, inet, text) from anon;
revoke all on function public.import_questions_batch(uuid, jsonb, text, text) from anon;
revoke all on function public.publish_exam_version(uuid, jsonb)      from anon;
revoke all on function public.publish_question_version(uuid, uuid)   from anon;

-- =============================================================================
-- 18. Pass 3 carry-over: an attempt with answers could never be deleted
--
-- `app.reject_write_after_finalize()` (migration 0005) fires on DELETE as well
-- as INSERT/UPDATE, and raises P0002 when it cannot find the attempt. During a
-- CASCADE that is exactly what happens: deleting an attempt removes the attempt
-- row first and then its responses, so by the time the trigger looks the parent
-- up it is already gone and the whole statement aborts with
--
--   ERROR: attempt … does not exist
--
-- The effect was that any attempt with a single saved answer was undeletable by
-- anyone, service_role included — and with it the schedule, the exam version,
-- the exam and ultimately the org. Removing a cancelled sitting, retiring an old
-- exam, or erasing a candidate's data on request were all impossible, and the
-- error pointed at a row that plainly did exist a moment earlier. Found while
-- tearing down the Pass 4 test fixtures.
--
-- The fix is narrow. A DELETE whose parent attempt is already gone is a cascade
-- from that attempt's own removal, which is governed by the DELETE grant on
-- `attempts` (staff and the system only — a candidate has no delete grant on
-- attempts at all). Deleting an attempt wholesale and editing a submitted
-- paper's answers are different acts, and only the second is what this guard
-- exists to stop:
--
--   * DELETE with the attempt already gone  → allow (the cascade)
--   * DELETE with a finalised attempt still present → still rejected
--   * INSERT / UPDATE on a finalised attempt       → still rejected
--
-- So "a submitted paper is evidence" is unchanged for every write that could
-- alter a mark.
-- =============================================================================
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
    -- The attempt is gone. On DELETE that means this row is being cascaded away
    -- with its parent, which is the one legitimate way these records are
    -- removed; let it through. On INSERT or UPDATE it is a genuinely orphaned
    -- write and stays an error.
    if tg_op = 'DELETE' then
      return old;
    end if;
    raise exception 'attempt % does not exist', v_attempt_id using errcode = 'P0002';
  end if;

  if v_status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)', v_status
      using errcode = '42501';
  end if;

  return case when tg_op = 'DELETE' then old else new end;
end;
$fn$;
