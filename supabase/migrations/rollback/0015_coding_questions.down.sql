-- =============================================================================
-- 0015_coding_questions.down.sql — reverses Pass 12
--
-- Drops the two tables, the three new functions and the two `app` predicates,
-- and restores the 0013 body of `save_response()` (the one function this pass
-- re-emitted).
--
-- ## What rolling back MEANS
--
--   * **Coding items stop being gradable.** The `coding` handler goes with the
--     application code, not with this migration, so a database rolled back under
--     an application that still knows the type would accept a coding response and
--     have nowhere to record its execution. The pre-flight below therefore
--     REFUSES while any published exam version contains a coding question, rather
--     than leaving a paper that cannot be marked.
--   * **The execution history is destroyed.** `code_submissions` holds the source
--     each candidate actually ran, which is what an appeal about a coding mark
--     argues over. That is a real loss and the pre-flight reports it.
--
-- The audit trail survives: `audit_log` is append-only and keeps every `code.run`
-- and `code.grade` row, each carrying the submission id, the language and the
-- source digest.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Pre-flight — never leave a live paper ungradable
-- -----------------------------------------------------------------------------
do $pre$
declare
  v_published integer;
  v_submissions integer;
begin
  select count(*) into v_published
  from public.question_versions qv
  where qv.type = 'coding'
    and exists (
      select 1
      from public.section_rules sr
      join public.sections s on s.id = sr.section_id
      join public.exam_versions ev on ev.id = s.exam_version_id
      where sr.question_version_id = qv.id
        and ev.published_at is not null
    );

  if v_published > 0 then
    raise exception
      '% published exam version(s) contain a coding question. Rolling back would leave them '
      'unmarkable: the execution tables and their functions would be gone while the papers '
      'still ask for code. Retire those exams first.', v_published
      using errcode = '55006';
  end if;

  select count(*) into v_submissions from public.code_submissions;
  if v_submissions > 0 then
    raise notice
      'dropping % code submission(s): the source each candidate ran is destroyed with them, '
      'though audit_log keeps the language and the digest of each', v_submissions;
  end if;
end;
$pre$;

-- -----------------------------------------------------------------------------
-- 2. Functions and tables
-- -----------------------------------------------------------------------------
drop function if exists public.get_code_run_results(uuid);
drop function if exists public.complete_code_submission(uuid, text, jsonb, text);
drop function if exists public.open_code_submission(uuid, text, text, text, text, jsonb, integer, integer, integer, text);

-- `code_test_results` goes with the cascade, but naming it is clearer.
drop table if exists public.code_test_results;
drop table if exists public.code_submissions;

drop function if exists app.last_code_run_at(uuid);
drop function if exists app.code_runs_in_window(uuid, integer);

/**
 * The type constraint, narrowed back to the Pass 8 list.
 *
 * Safe only because the pre-flight above refused while a published exam contains
 * a coding question — an unpublished draft holding one would make this fail, with
 * the constraint naming the row, which is the right way round: a draft can be
 * deleted and a sat paper cannot.
 */
alter table public.question_versions
  drop constraint if exists question_versions_type_check;

alter table public.question_versions
  add constraint question_versions_type_check
  check (type in ('mcq_single', 'mcq_multi', 'true_false', 'numeric', 'matching', 'ordering',
                  'essay', 'file_upload', 'photo_upload'));

-- -----------------------------------------------------------------------------
-- 3. save_response — the 0013 body, restored
--
--    Identical to the Pass 12 version with the `testResults` refusal removed. It
--    has to be re-emitted: a body that still refuses a key is harmless, but one
--    that referenced a dropped function would not be, and keeping the restored
--    bodies exact is what makes a rollback a rollback.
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
  v_section_id uuid;
  v_position   integer;
  v_attempt    public.attempts%rowtype;
  v_existing   public.responses%rowtype;
  v_accepted   boolean := false;
  v_mode       jsonb;
  v_title      text;
  v_reason     text;
begin
  select ai.attempt_id, ai.section_id, ai.position
    into v_attempt_id, v_section_id, v_position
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

  if v_section_id is not null then
    if not app.attempt_section_writable(v_attempt_id, v_section_id) then
      select s.title, s.lock_reason into v_title, v_reason
      from public.attempt_sections s
      where s.attempt_id = v_attempt_id and s.section_id = v_section_id;

      if coalesce(v_reason, 'expired') = 'expired' then
        raise exception
          'the time for "%" has ended; answers in it can no longer be saved',
          coalesce(nullif(v_title, ''), 'this section')
          using errcode = '42501';
      else
        raise exception
          '"%" has been completed and can no longer be changed',
          coalesce(nullif(v_title, ''), 'this section')
          using errcode = '42501';
      end if;
    end if;
  end if;

  v_mode := app.attempt_mode(v_attempt_id);

  if coalesce(v_mode ->> 'navigation', 'free') = 'linear' then
    if app.response_is_answered(
         (select r.value_jsonb from public.responses r where r.attempt_item_id = p_attempt_item_id)
       )
       and exists (
         select 1
         from public.responses r2
         join public.attempt_items ai2 on ai2.id = r2.attempt_item_id
         where r2.attempt_id = v_attempt_id
           and ai2.position > v_position
           and app.response_is_answered(r2.value_jsonb)
       ) then
      raise exception
        'this paper is answered in order; an answer cannot be changed once a later question has been answered'
        using errcode = '42501';
    end if;
  end if;

  if p_value ? 'artifactIds' then
    raise exception
      'a file answer is recorded by uploading the file, not by sending a list of files'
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
