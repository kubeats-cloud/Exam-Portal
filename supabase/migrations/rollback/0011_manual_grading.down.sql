-- =============================================================================
-- 0011_manual_grading.down.sql — reverses Pass 8
--
-- Restores the Pass 7 shape of `question_versions.type`, the Pass 3 shape of
-- `attempts.status`, and the 0007/0008 bodies of every function 0011 re-emitted
-- for the NEEDS_MANUAL audit.
--
-- ## The two things this rollback refuses to do
--
--   * **Narrow `question_versions.type` while an essay, file or photo question
--     exists.** The constraint is validated against existing rows and
--     `question_versions` is immutable, so there is nothing to convert them into.
--     It fails, saying which questions and where.
--   * **Narrow `attempts.status` while an attempt is NEEDS_MANUAL.** Guessing
--     whether a half-marked paper should become SUBMITTED (losing the fact that
--     it was awaiting marking) is not a decision a rollback script gets to make.
--     Finish or reopen those attempts first.
--
-- Answer artifacts in the bucket are left in place, as Pass 7 leaves question
-- media: a candidate's submitted work is evidence, and a re-applied migration
-- can still serve it.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight — refuse with an explanation rather than a constraint violation
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_questions integer;
  v_attempts  integer;
begin
  select count(*) into v_questions
  from public.question_versions qv
  where qv.type in ('essay', 'file_upload', 'photo_upload');

  if v_questions > 0 then
    raise exception
      'this rollback would orphan % manually marked question version(s). question_versions is '
      'immutable, so they cannot be converted; delete the questions that carry them first '
      '(select q.id, q.bank_id from public.questions q join public.question_versions v '
      'on v.question_id = q.id where v.type in (''essay'', ''file_upload'', ''photo_upload'')).',
      v_questions using errcode = '23514';
  end if;

  select count(*) into v_attempts
  from public.attempts a where a.status = 'NEEDS_MANUAL';

  if v_attempts > 0 then
    raise exception
      '% attempt(s) are still awaiting manual marking. Finish or reopen them before rolling '
      'back: deciding on their behalf whether a half-marked paper is "submitted" is not this '
      'script''s call. (select id, schedule_id from public.attempts where status = ''NEEDS_MANUAL'')',
      v_attempts using errcode = '23514';
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. The Pass 8 RPCs
-- -----------------------------------------------------------------------------
drop function if exists public.schedule_grading_progress(uuid);
drop function if exists public.attempts_ready_for_result(integer);
drop function if exists public.record_grader_mark(uuid, numeric, jsonb, text, boolean, numeric, text);
drop function if exists public.get_grading_item(uuid);
drop function if exists public.get_question_rubric(uuid);
drop function if exists public.consume_capture_token(text);
drop function if exists public.resolve_capture_token(text);
drop function if exists public.issue_capture_token(uuid, text, integer, integer);
drop function if exists public.record_artifact_scan(uuid, text, text);
drop function if exists public.pending_artifact_scans(integer);
drop function if exists public.artifact_storage_key(uuid);
drop function if exists public.get_item_artifacts(uuid);
drop function if exists public.detach_answer_artifact(uuid);
drop function if exists public.attach_answer_artifact(uuid, text, text, bigint, text, text, text, uuid);

-- -----------------------------------------------------------------------------
-- 3. apply_attempt_grade — back to five parameters
-- -----------------------------------------------------------------------------
drop function if exists public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean, jsonb, integer);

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
    'released', v_released is not null,
    'regraded', v_regraded,
    'serverNow', v_now
  );
end;
$fn$;

revoke all on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean)
  from public, anon, authenticated;
grant execute on function public.apply_attempt_grade(uuid, jsonb, jsonb, text, boolean)
  to service_role;

-- -----------------------------------------------------------------------------
-- 4. get_attempt_grading_inputs — back to the 0007 column list
-- -----------------------------------------------------------------------------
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
    raise exception 'grading inputs include answer keys and are read by the worker only'
      using errcode = '42501';
  end if;

  select a.status into v_status from public.attempts a where a.id = p_attempt_id;
  if v_status is null then
    raise exception 'attempt not found' using errcode = 'P0002';
  end if;

  if v_status not in ('SUBMITTED', 'AUTO_SUBMITTED') then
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
    r.value_jsonb
  from public.attempt_items ai
  join public.question_versions qv on qv.id = ai.question_version_id
  left join public.sections sec on sec.id = ai.section_id
  left join public.responses r on r.attempt_item_id = ai.id
  where ai.attempt_id = p_attempt_id
  order by ai.position;
end;
$fn$;

revoke all on function public.get_attempt_grading_inputs(uuid) from public, anon, authenticated;
grant execute on function public.get_attempt_grading_inputs(uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 5. save_response and reopen_attempt — back to the 0008 bodies
-- -----------------------------------------------------------------------------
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

  if v_attempt.status in ('SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED') then
    raise exception
      'this attempt was already submitted; no further changes can be saved (status %)',
      v_attempt.status using errcode = '42501';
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

revoke all on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  from public, anon;
grant execute on function public.save_response(uuid, jsonb, integer, text, timestamptz, boolean, boolean, text)
  to authenticated, service_role;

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
  if v_attempt.status not in ('SUBMITTED', 'AUTO_SUBMITTED') then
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
         active_session_id = null,
         reopened_count    = reopened_count + 1
   where id = p_attempt_id
     and status in ('SUBMITTED', 'AUTO_SUBMITTED');

  if not found then
    raise exception 'attempt could not be reopened (it changed concurrently)'
      using errcode = '40001';
  end if;

  delete from public.results r where r.attempt_id = p_attempt_id;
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

revoke all on function public.reopen_attempt(uuid, integer, text) from public, anon;
grant execute on function public.reopen_attempt(uuid, integer, text) to authenticated, service_role;

-- -----------------------------------------------------------------------------
-- 6. The two app guards — back to the 0007 bodies
-- -----------------------------------------------------------------------------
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

-- -----------------------------------------------------------------------------
-- 7. Predicates, tables, bucket
-- -----------------------------------------------------------------------------
drop trigger if exists answer_artifacts_guard on public.answer_artifacts;
drop function if exists app.guard_answer_artifact();

drop table if exists public.capture_tokens cascade;
drop table if exists public.grader_marks cascade;
drop table if exists public.grading_tasks cascade;
drop table if exists public.answer_artifacts cascade;

drop function if exists app.can_reconcile_mark(uuid);
drop function if exists app.can_record_mark(uuid);
drop function if exists app.can_grade_schedule(uuid);

/**
 * The bucket is deliberately left in place, as Pass 7 leaves `question-media`.
 *
 * Two reasons, and the second is not optional: a candidate's submitted work is
 * evidence and a re-applied migration should still be able to serve it — and
 * Supabase's storage schema carries a `protect_delete()` trigger that refuses to
 * drop a bucket at all, "to prevent accidental data loss from orphaned objects".
 * Attempting it turns the whole rollback into a failure for no gain.
 */

-- -----------------------------------------------------------------------------
-- 8. Columns and constraints
-- -----------------------------------------------------------------------------
alter table public.question_versions
  drop constraint if exists question_versions_rubric_shape;

-- The INSERT grant must stop naming a column that is about to disappear.
grant insert (
  id, question_id, version, type, stem_rich, payload_jsonb, answer_key_jsonb,
  default_marks, negative_marks, created_by, created_at
) on public.question_versions to authenticated;

alter table public.question_versions drop column if exists rubric_jsonb;

alter table public.question_versions
  drop constraint if exists question_versions_type_check;
alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering'));

alter table public.attempts
  drop constraint if exists attempts_finalised_shape;
alter table public.attempts
  add constraint attempts_finalised_shape check (
    (status in ('SUBMITTED', 'AUTO_SUBMITTED')
      and submitted_at is not null and submit_reason is not null)
    or (status not in ('SUBMITTED', 'AUTO_SUBMITTED'))
  );

alter table public.attempts
  drop constraint if exists attempts_status_check;
alter table public.attempts
  add constraint attempts_status_check
  check (status in ('PRECREATED', 'IN_PROGRESS', 'SUBMITTED', 'AUTO_SUBMITTED', 'VOIDED'));

comment on column public.attempts.status is null;
